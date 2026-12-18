/**
 * Request context middleware and role_grant checking helpers.
 *
 * Two-phase identity resolution:
 *
 * 1. **Authentication (middleware)** — `create_request_context_middleware`,
 *    `bearer_auth`, and `daemon_token_middleware` validate the credential
 *    (daemon token, session cookie, bearer token — the first that
 *    authenticates wins) and set one `ResolvedAuth` on the Hono context
 *    (`get_resolved_auth`). They do not resolve
 *    an acting actor or load role_grants; `REQUEST_CONTEXT_KEY` stays null at
 *    this stage, so account-grain identity is the only thing known.
 * 2. **Authorization (route-spec wrapper / RPC dispatcher)** — after input
 *    validation, the per-route layer inspects the route. If the input
 *    schema declared `acting?: ActingActor` (reference equality with the
 *    canonical `ActingActor` schema) or the auth requires role_grants
 *    (`role` / `keeper`), `apply_authorization_phase` resolves the actor
 *    against the resolved account plus the validated `acting` value via
 *    `resolve_acting_actor`, builds the `{account, actor, role_grants}`
 *    context via `build_request_context`, and sets it on
 *    `REQUEST_CONTEXT_KEY` before auth guards fire. Authenticated routes
 *    that don't need an actor still get an account-only context, so handler
 *    signatures stay uniform. The account is the row the credential leg
 *    read (`ResolvedAuth.account`) — the phase does not read it again.
 *
 * Account-grain operations (logout, password_change, account_verify,
 * etc.) declare neither `acting` nor role_grant-requiring auth, so no actor
 * is resolved and their handlers see a `RequestContext` with
 * `actor: null` + empty `role_grants`. They never trigger `actor_required`,
 * which is what makes multi-actor logout work without first picking a
 * persona.
 *
 * `build_request_context` loads the acting actor's role_grants onto the
 * account and the actor `resolve_acting_actor` read off that account.
 * `refresh_role_grants` reloads role_grants on an existing context.
 *
 * @module
 */

import type { Context, MiddlewareHandler } from 'hono';
import type { Logger } from '@fuzdev/fuz_util/log.ts';

import type { AccountRow, Actor, RoleGrant } from './account_schema.ts';
import { hash_session_token, query_session_get_valid } from './session_queries.ts';
import { query_account_by_id, query_active_actors_by_account } from './account_queries.ts';
import {
	query_role_grant_find_active_for_actor,
	query_role_grant_lock_active
} from './role_grant_queries.ts';
import type { QueryDeps } from '../db/query_deps.ts';
import type { Uuid } from '../primitive_schemas.ts';
import {
	has_test_context_preset,
	RESOLVED_AUTH_KEY,
	SESSION_COOKIE_EXPIRES_AT_KEY,
	SESSION_TOKEN_KEY
} from '../hono_context.ts';
import { credential_deadline_after } from './credential_deadline.ts';
import { NAME_LENGTH_MAX } from './name_schema.ts';
import { get_resolved_auth, resolved_auth_scope, type ResolvedAuth } from './resolved_auth.ts';
import {
	is_route_scope_capability,
	token_scope_admits_non_rpc,
	token_scope_denied_body
} from './token_scope.ts';
import type { RouteSpec } from '../http/route_spec.ts';
import { is_public_auth, needs_actor, parse_acting, type RouteAuth } from '../http/auth_shape.ts';
import { is_null_schema } from '../http/schema_helpers.ts';
import {
	ERROR_AUTHENTICATION_REQUIRED,
	ERROR_INSUFFICIENT_PERMISSIONS,
	ERROR_CREDENTIAL_TYPE_REQUIRED,
	ERROR_ACTOR_REQUIRED,
	ERROR_ACTOR_NOT_ON_ACCOUNT,
	ERROR_NO_ACTORS_ON_ACCOUNT,
	ERROR_ROLE_REVOKED,
	ERROR_SERVICE_UNAVAILABLE
} from '../http/error_schemas.ts';
import { jsonrpc_errors, type ThrownJsonrpcError } from '../http/jsonrpc_errors.ts';
import { mark_role_snapshot_refusal } from '../http/role_snapshot_refusal.ts';
import { read_json_body } from '../http/json_text.ts';

/**
 * The resolved identity context for an authenticated request — account-only
 * (`RequestAccountContext`) or actor-bound (`RequestActorContext`), told
 * apart by `actor`.
 *
 * Role grants need an acting actor: only the actor arm carries any, so an
 * account-grain context holding a role grant is a type error rather than a
 * state every builder must remember to avoid. Role grant checks
 * (`has_scoped_role`, `has_any_scoped_role`) are null-tolerant on
 * `RequestContext | null` and read `role_grants` alone; an account-grain
 * context answers no because its type admits none.
 *
 * Multi-actor invariant: when populated, `actor.account_id === account.id`.
 * `resolve_acting_actor` picks the actor from the account's own active
 * actors, and the dispatcher's authorization phase rejects with
 * `actor_not_on_account` before reaching the handler.
 */
export type RequestContext = RequestAccountContext | RequestActorContext;

/**
 * The account-only arm of `RequestContext`: an account-grain route (no
 * `acting` field on input, no `role` / `keeper` auth), whose handler doesn't
 * trigger actor resolution, so a multi-actor account can use it without
 * picking a persona. It holds no role grants.
 */
export interface RequestAccountContext {
	/**
	 * The account the credential resolved, as its identity pair — never the
	 * password hash or the audit columns, on every transport. A handler that
	 * answers more of the account reads it (`query_account_summary`).
	 */
	readonly account: AccountRow;
	readonly actor: null;
	/** Always empty: role grants need an acting actor. */
	readonly role_grants: readonly [];
}

/** Hono context variable name for the request context. */
export const REQUEST_CONTEXT_KEY = 'request_context';

/**
 * Get the request context from a Hono context, or `null` if unauthenticated.
 *
 * @param c - the Hono context
 * @returns the request context, or `null`
 */
export const get_request_context = (c: Context): RequestContext | null => {
	return c.get(REQUEST_CONTEXT_KEY) ?? null;
};

/**
 * Get the request context, throwing if unauthenticated.
 *
 * Use in route handlers where the dispatcher's authorization phase guarantees
 * a context exists (i.e., routes with `auth: {type: 'authenticated'}` or
 * stricter). Prefer this over `get_request_context(c)!` for explicit error
 * handling.
 *
 * @param c - the Hono context
 * @returns the request context (never null)
 * @throws Error if no request context is set (dispatcher misconfiguration)
 */
export const require_request_context = (c: Context): RequestContext => {
	const ctx = get_request_context(c);
	if (!ctx) {
		throw new Error(
			'require_request_context: no request context — is the dispatcher authorization phase wired?'
		);
	}
	return ctx;
};

/**
 * The actor-bound arm of `RequestContext`: the acting actor and its active
 * role grants, the snapshot the authorization phase loaded
 * (`build_request_context`).
 *
 * Handlers bound through `rpc_action` against an actor-implying spec
 * (`auth.actor === 'required'`) see this arm alone — the binder's
 * conditional return type tightens `ctx.auth` to it because the dispatcher's
 * authorization phase always resolves an actor before the handler runs.
 * The biconditional `actor !== 'none' ⟺ input declares acting?: ActingActor`
 * is enforced at registry time.
 */
export interface RequestActorContext {
	/** The account the credential resolved (`RequestAccountContext.account`). */
	readonly account: AccountRow;
	readonly actor: Actor;
	readonly role_grants: Array<RoleGrant>;
}

/**
 * The request context a handler of an auth shape is guaranteed — the one
 * narrowing both handler kinds share, so a route's `route.auth`
 * (`TypedRouteContext`) and an action's `ctx.auth` (`HandlerForSpec`) can't
 * drift:
 *
 * - `actor: 'required'` → `RequestActorContext`
 * - `account: 'required'` (with no actor) → `RequestContext`
 * - anything else → `RequestContext | null`
 *
 * The bracketed form `[T] extends ['required']` keeps the conditional from
 * distributing, so a degraded `AuthAxisState` union (a shape typed without
 * keeping its literals) falls through to the loosest tier rather than the
 * narrowest.
 */
export type RequestContextForAuth<TAuth extends Pick<RouteAuth, 'account' | 'actor'>> = [
	TAuth['actor']
] extends ['required']
	? RequestActorContext
	: [TAuth['account']] extends ['required']
		? RequestContext
		: RequestContext | null;

/**
 * Whether the request context holds an active role_grant for `role` at `scope_id`.
 *
 * Walks the in-memory `ctx.role_grants` snapshot loaded once per request by
 * the route-spec / RPC dispatcher's authorization phase (when the route
 * declares `acting?: ActingActor` or has role_grant-requiring auth); zero DB
 * roundtrip per check. The "freshness" framing of a SQL re-query is
 * illusory because the race window is between predicate and the actual
 * mutation, not predicate and authorization load. A mutation closes that
 * window with its pre-commit reconfirm (`confirm_role_grants_active`),
 * which locks the snapshot's grants `FOR SHARE` and refuses one revoked
 * before its commit or expired before its transaction began.
 *
 * The snapshot is active-filtered at load (`role_grant_active_sql`, on the
 * database's clock), and neither expiry nor revocation is judged again
 * here: a grant that expires mid-request still admits, as on the Rust twin
 * (`RequestActorContext::has_scoped_role`).
 *
 * Null-tolerant — `null` ctx (unauthenticated) and account-grain
 * contexts (`actor: null`, empty `role_grants`) both return `false`, which
 * lets the helper drop into public
 * (`{account: 'none', actor: 'none'}`) and account-grain
 * (`{account: 'required', actor: 'none'}`) handlers without a manual
 * narrow. The cell rules read both alike too: `cell_viewer_from_auth`
 * (`db/cell_access_sql.ts`) binds each as anonymous.
 *
 * `has_scoped_role(ctx, ROLE_ADMIN, null)` is the admin check everywhere admin
 * confers authority (builtin roles are global-only, see `is_builtin_role`).
 *
 * `scope_id` semantics: in-memory `role_grant.scope_id` is `string | null`, so
 * JS `===` matches the SQL `IS NOT DISTINCT FROM` semantics exactly:
 *
 * - `scope_id === null` matches global role_grants (`scope_id IS NULL`).
 * - `scope_id === '<uuid>'` matches role_grants bound to that exact scope.
 *
 * @param ctx - the request context, or `null` for unauthenticated callers
 * @param role - the role to check
 * @param scope_id - the scope to check (`null` for global)
 * @returns `true` iff the actor holds an active role_grant for the role at the requested scope
 */
export const has_scoped_role = (
	ctx: RequestContext | null,
	role: string,
	scope_id: string | null
): boolean => {
	if (!ctx) return false;
	return ctx.role_grants.some((p) => p.role === role && p.scope_id === scope_id);
};

/**
 * Whether the request context holds an active role_grant for any role in `roles`
 * at `scope_id`. Empty `roles` short-circuits to `false` — documents intent
 * at the call site ("zero roles trivially admit no-one"). Same scope and
 * null-tolerance semantics as `has_scoped_role`.
 *
 * @param ctx - the request context, or `null` for unauthenticated callers
 * @param roles - the roles that would admit the caller (any-of)
 * @param scope_id - the scope to check (`null` for global)
 * @returns `true` iff the actor holds an active role_grant for any role in `roles` at the requested scope
 */
export const has_any_scoped_role = (
	ctx: RequestContext | null,
	roles: ReadonlyArray<string>,
	scope_id: string | null
): boolean => {
	if (!ctx) return false;
	if (roles.length === 0) return false;
	return ctx.role_grants.some((p) => roles.includes(p.role) && p.scope_id === scope_id);
};

/**
 * Result of `resolve_acting_actor` — either the actor, as read, or a
 * structured error the caller maps to an HTTP response.
 */
export type ResolveActingActorResult =
	| { ok: true; actor: Actor }
	| { ok: false; reason: 'no_actors' }
	| { ok: false; reason: 'account_removed' }
	| { ok: false; reason: 'actor_required'; available: Array<{ id: string; name: string }> }
	| { ok: false; reason: 'actor_not_on_account' };

/**
 * Resolve the acting actor for an authenticated request.
 *
 * Called from the route-spec / RPC dispatcher's authorization phase
 * with the authenticated account id and the validated `acting` value
 * (from the request payload). Applies the uniform resolution rules:
 *
 * - `acting_actor_id` omitted + 1 actor → use it.
 * - 0 actors → `no_actors` when the account is still live (defensive —
 *   signup / bootstrap always create an actor in the same tx, so this
 *   is a server error), `account_removed` when it is tombstoned or gone:
 *   removed since its credential was read, its actors with it.
 * - `acting_actor_id` omitted + multiple actors → `actor_required` with
 *   the available list so the client can prompt; never pick silently.
 * - `acting_actor_id` present + matches an actor on the account → use it.
 * - `acting_actor_id` present + does not match → `actor_not_on_account`.
 *   The available list is intentionally not echoed in this branch (treat
 *   as opaque rejection).
 *
 * The actor comes back as the row the account's actor list read, so the
 * caller builds on it without reading it again — one read, as on the Rust
 * spine, which leaves no window for the actor to vanish between two.
 *
 * `acting_actor_id` is compared lowercased, the form actor ids are stored and
 * read back in, so a caller passing an id that skipped the `Uuid` schema
 * still matches its actor whatever its case.
 *
 * @param deps - query dependencies
 * @param account_id - the authenticated account
 * @param acting_actor_id - the requested acting actor id, or `undefined`
 */
export const resolve_acting_actor = async (
	deps: QueryDeps,
	account_id: string,
	acting_actor_id: string | undefined
): Promise<ResolveActingActorResult> => {
	const actors = await query_active_actors_by_account(deps, account_id);
	if (actors.length === 0) {
		// a live account with no actor, or one removed since its credential was
		// read — one read, on this path alone, tells them apart
		return (await query_account_by_id(deps, account_id))
			? { ok: false, reason: 'no_actors' }
			: { ok: false, reason: 'account_removed' };
	}
	if (acting_actor_id == null) {
		if (actors.length === 1) return { ok: true, actor: actors[0]! };
		return {
			ok: false,
			reason: 'actor_required',
			available: actors.map((a) => ({ id: a.id, name: a.name }))
		};
	}
	const acting = acting_actor_id.toLowerCase();
	const match = actors.find((a) => a.id === acting);
	if (!match) return { ok: false, reason: 'actor_not_on_account' };
	return { ok: true, actor: match };
};

/** Options for `create_request_context_middleware`. */
export interface RequestContextMiddlewareOptions {
	/**
	 * Whether this leg starts the credential chain, clearing `RESOLVED_AUTH_KEY`
	 * on entry so a layer mounted before the legs cannot pre-set an identity
	 * that every leg would skip past. `false` only when an earlier credential
	 * leg runs first and clears it itself — `create_auth_middleware_specs`
	 * passes `false` when it composes the daemon-token leg.
	 *
	 * @default true
	 */
	starts_chain?: boolean;
	/**
	 * Debug-logs a start that clears a credential set before it — a hand-built
	 * chain that puts this leg behind an earlier credential leg but leaves
	 * `starts_chain` at its default.
	 */
	log?: Logger;
}

/**
 * Create middleware that authenticates the account from a session cookie —
 * the session leg of the auth middleware chain.
 *
 * When it starts the chain (`starts_chain`, the default) it first clears
 * `RESOLVED_AUTH_KEY`. It then skips when an earlier leg (the daemon token)
 * already resolved the request. Otherwise reads the session token the session middleware set
 * (`SESSION_TOKEN_KEY`), looks up
 * the `auth_session`, and on a valid session sets the `session` arm of
 * `ResolvedAuth` (`RESOLVED_AUTH_KEY`): the account, the session hash, and the
 * credential deadline — the earlier of the cookie's signed expiry
 * (`SESSION_COOKIE_EXPIRES_AT_KEY`) and the row's. Writes nothing to the
 * session row. Does not load actor or role_grants; `REQUEST_CONTEXT_KEY` is
 * left null — the route-spec / RPC dispatcher authorization phase resolves the
 * acting actor and builds the full `RequestContext` when the route needs one.
 *
 * An invalid or missing session leaves the request unresolved and calls
 * `next()` — the bearer leg may still resolve it, and `require_auth` /
 * `require_role` enforce.
 *
 * @param deps - query dependencies (pool-level db for middleware)
 * @param options - whether this leg starts the chain, and the logger for a start that clears a credential
 * @mutates Hono context - resets `REQUEST_CONTEXT_KEY` (and `RESOLVED_AUTH_KEY` when it starts the chain), then on a valid session (and no credential already resolved) sets `RESOLVED_AUTH_KEY`
 */
export const create_request_context_middleware = (
	deps: QueryDeps,
	options: RequestContextMiddlewareOptions = {}
): MiddlewareHandler => {
	const { starts_chain = true, log } = options;
	return async (c, next): Promise<Response | void> => {
		c.set(REQUEST_CONTEXT_KEY, null);
		if (starts_chain) {
			const cleared = get_resolved_auth(c);
			if (cleared !== null) {
				log?.debug(
					`session leg cleared a credential (${cleared.credential_type}) set before it ` +
						'(an earlier credential leg needs `starts_chain: false` behind it)'
				);
			}
			c.set(RESOLVED_AUTH_KEY, null);
		}
		if (get_resolved_auth(c) !== null) {
			await next();
			return;
		}

		const session_token = c.get(SESSION_TOKEN_KEY) ?? null;
		if (!session_token) {
			await next();
			return;
		}

		const session_hash = hash_session_token(session_token);
		const session = await query_session_get_valid(deps, session_hash);
		if (!session) {
			await next();
			return;
		}
		// a tombstoned account authenticates nothing — its session resolves as
		// no credential, the anonymous caller, as on the Rust spine
		const account = await query_account_by_id(deps, session.account_id);
		if (!account) {
			await next();
			return;
		}

		// The earlier of the signed cookie's expiry (this server's wall clock,
		// which signed it) and the row's (read on the database clock).
		const cookie_expires_at = c.get(SESSION_COOKIE_EXPIRES_AT_KEY) ?? null;
		c.set(RESOLVED_AUTH_KEY, {
			credential_type: 'session',
			account,
			session_hash,
			credential_deadline: credential_deadline_after([
				cookie_expires_at === null ? null : cookie_expires_at * 1000 - Date.now(),
				session.expires_in_ms
			])
		});

		await next();
	};
};

/**
 * Refuse a non-RPC surface to a narrowed token — rule 3. Under the Rust twin's
 * name (`token_scope_surface_denied_response`).
 *
 * The decision every token-scope gate outside the action dispatcher shares: a
 * route spec declares `auth.required_scope` and gets `require_token_scope`,
 * which calls this; a consumer gating something that is not a route spec calls
 * it directly.
 *
 * The anonymous caller holds no credential to narrow, so it passes
 * (`resolved_auth_scope` answers `null`). Sharing that branch is the point —
 * hand-rolled per surface it is one `&&` from refusing every anonymous read.
 *
 * Takes the whole capability string, not a bare surface name — one spelling
 * across route-spec declarations and direct calls alike, and the twin of the
 * Rust signature. It needs no parse: the surface arm's identifier is pure label,
 * since rule 3 never asks *which* surface. And it is deliberately not narrowed
 * to the spine's own — the name decides nothing, so there is nothing for a
 * closed set to protect, while a consumer surface would have nothing to pass.
 * fuz_app's own uses are pinned two ways by the surface census: the exact call
 * site, and the scan asserting every `'surface:<name>'` literal in `src/lib`
 * names a surface the spine actually mounts.
 *
 * @param c - the request context, after the auth middleware chain
 * @param capability - the `surface:<name>` this route demands; names itself in the denial
 * @returns the 403 to return, or `null` when the caller may proceed
 */
export const token_scope_surface_denial = (c: Context, capability: string): Response | null => {
	const scope = resolved_auth_scope(get_resolved_auth(c));
	if (scope !== null && !token_scope_admits_non_rpc(scope)) {
		return c.json(token_scope_denied_body(capability), 403);
	}
	return null;
};

/**
 * The account a public route — one that answers anonymous callers and reads
 * the credential (`reads_credential`) — may act on, as the credential leg read
 * it: `null` for the anonymous caller **and for a scope-narrowed API token**.
 * Rule 3 in its anonymous-admitting disposition — the downgrade the Rust
 * `AuthGate::public_request_context` applies.
 *
 * A narrowed token reaches no non-RPC surface that reads account data
 * (`token_scope_admits_non_rpc`). On a route that refuses anonymous callers
 * that is a 403 (`auth.required_scope`); on one that answers them, a 403
 * would enforce nothing — the holder drops the `Authorization` header and
 * reads the anonymous answer anyway — so the narrowed token *is* the
 * anonymous caller there. A `reads_credential` handler reads the account
 * through this, never off `route.credential` directly, so the downgrade is
 * one decision rather than an `&&` hand-rolled per handler.
 *
 * The RPC endpoint is the exception: its dispatcher gates each method against
 * the scope, so it reads the full credential.
 *
 * @param route - the handler's `RouteContext`, or anything carrying its `credential`
 * @returns the account the credential resolved, or `null` for an anonymous caller or a narrowed token
 */
export const get_public_account = (route: {
	readonly credential: ResolvedAuth | null;
}): AccountRow | null => {
	const auth = route.credential;
	if (auth === null) return null;
	if (!token_scope_admits_non_rpc(resolved_auth_scope(auth)!)) return null;
	return auth.account;
};

/**
 * Create middleware refusing a route to a credential whose scope does not admit
 * `capability`.
 *
 * The route-spec form, mounted by `fuz_auth_guard_resolver` from
 * `auth.required_scope`. Lands in the `pre_authorization` phase, so a narrowed
 * token is told about its scope rather than about the role it also lacks — and
 * learns nothing about the route's input shape on the way.
 *
 * Parses at construction, so a malformed capability is a registration-time
 * throw rather than a guard that mounts and reports nonsense.
 *
 * Only the `surface:<name>` arm is accepted (`is_route_scope_capability`): an
 * `rpc:<method>` capability is the dispatcher's per-method gate, which a route
 * never reaches.
 *
 * @param capability - the capability string this route demands, e.g. `surface:audit_stream`
 * @returns middleware that 403s a narrowed token
 * @throws Error if `capability` is not a well-formed `surface:<name>` string
 */
export const require_token_scope = (capability: string): MiddlewareHandler => {
	if (!is_route_scope_capability(capability)) {
		throw new Error(
			`auth.required_scope "${capability}" is not a valid token-scope capability for a route \u2014 expected 'surface:<name>', where a surface name is runs of lowercase letters joined by single underscores, at most ${NAME_LENGTH_MAX} characters ('rpc:<method>' is the action dispatcher's per-method gate, which a route never reaches)`
		);
	}
	return async (c, next): Promise<Response | void> => {
		const denied = token_scope_surface_denial(c, capability);
		if (denied) return denied;
		await next();
	};
};

/**
 * Middleware that requires authentication.
 *
 * Returns 401 if the auth middleware resolved no credential.
 */
export const require_auth: MiddlewareHandler = async (c, next): Promise<Response | void> => {
	if (get_resolved_auth(c) === null) {
		return c.json({ error: ERROR_AUTHENTICATION_REQUIRED }, 401);
	}
	await next();
};

/**
 * Create middleware that requires the actor to hold any of the given
 * roles globally (`scope_id IS NULL`).
 *
 * Returns 401 if unauthenticated, 403 if none of the roles are present.
 * Reads `REQUEST_CONTEXT_KEY` because role-gated routes always run the
 * dispatcher's authorization phase before this guard (the phase sets
 * the actor-bound `RequestContext`).
 *
 * Uses `has_any_scoped_role(ctx, roles, null)` so the gate matches
 * **global / unscoped role_grants only**. A scoped role_grant
 * (`{role: 'admin', scope_id: <some uuid>}`) does not unlock route-spec
 * gates that are inherently global. The same scope-aware check is
 * run in `actions/perform_action.ts`, the core both the HTTP RPC and WS
 * dispatchers call, so the transports agree.
 *
 * Multi-role disjunction (any-of) lets `auth.roles: ['admin', 'steward']`
 * specs translate to one middleware that admits either role. Single-role
 * routes pass `[role_name]`; the array shape is uniform.
 *
 * @param roles - the roles to admit (any-of)
 */
export const require_role = (roles: ReadonlyArray<string>): MiddlewareHandler => {
	return async (c, next): Promise<Response | void> => {
		if (get_resolved_auth(c) === null) {
			return c.json({ error: ERROR_AUTHENTICATION_REQUIRED }, 401);
		}
		const ctx = get_request_context(c);
		if (!ctx || !has_any_scoped_role(ctx, roles, null)) {
			return c.json({ error: ERROR_INSUFFICIENT_PERMISSIONS, required_roles: roles }, 403);
		}
		await next();
	};
};

/**
 * Create middleware that requires the request's `credential_type` to be
 * one of the given values.
 *
 * Returns 401 if unauthenticated, 403 with
 * `ERROR_CREDENTIAL_TYPE_REQUIRED` + `required_credential_types` echoing
 * the spec's allowlist when the wire-side credential isn't in it.
 *
 * Reads only the credential the auth middleware resolved (`get_resolved_auth`)
 * — never the resolved `RequestContext`. That is why
 * `fuz_auth_guard_resolver` mounts it in the `pre_authorization` phase: a
 * wrong channel is refused before the route resolves an actor for it, so the
 * denial costs no DB work and discloses no account state.
 * Body shape is symmetric with the role gate (`ERROR_INSUFFICIENT_PERMISSIONS` +
 * `required_roles`) and matches what the RPC dispatcher's post-auth
 * gate emits for the same condition. Today's only credential gate is
 * keeper (`['daemon_token']`); future gates (`agent_token`,
 * `group_actor_token`) reuse this literal and label themselves through
 * the array.
 *
 * @param credential_types - allowed credential types (any-of)
 */
export const require_credential_types = (
	credential_types: ReadonlyArray<string>
): MiddlewareHandler => {
	return async (c, next): Promise<Response | void> => {
		const auth = get_resolved_auth(c);
		if (auth === null) {
			return c.json({ error: ERROR_AUTHENTICATION_REQUIRED }, 401);
		}
		if (!credential_types.includes(auth.credential_type)) {
			return c.json(
				{
					error: ERROR_CREDENTIAL_TYPE_REQUIRED,
					required_credential_types: credential_types
				},
				403
			);
		}
		await next();
	};
};

/**
 * Reload active role_grants from the database, returning a new request context.
 *
 * Useful for long-lived WebSocket connections where role_grants may change
 * (grant or revoke) during the connection lifetime. Call periodically
 * or after receiving a revocation signal.
 *
 * Returns a new `RequestActorContext` with updated role_grants — the
 * original context is not mutated, making concurrent calls safe. Takes the
 * actor arm only: an account-grain context has no role grants to refresh.
 *
 * @param ctx - the actor-bound request context to refresh
 * @param deps - query dependencies
 * @returns a new `RequestActorContext` with fresh role_grants
 */
export const refresh_role_grants = async (
	ctx: RequestActorContext,
	deps: QueryDeps
): Promise<RequestActorContext> => {
	const role_grants = await query_role_grant_find_active_for_actor(deps, ctx.actor.id);
	return { ...ctx, role_grants };
};

/**
 * Reconfirm a request's role snapshot just before its transaction commits:
 * lock every grant in `ctx.role_grants` `FOR SHARE`
 * (`query_role_grant_lock_active`) and refuse unless all are still active.
 *
 * The snapshot is read on the pool before the transaction opens, so a revoke
 * that commits while the handler runs would otherwise let writes authorized
 * on the revoked grant commit after it. Locked here, a revoke in flight is
 * waited out and then seen; a revoke that starts later waits for this commit.
 * Every grant of the snapshot is locked, not only the one a check read, so an
 * unrelated revoke in flight refuses too — rare, and it fails closed. A grant
 * the acting actor revoked in this transaction stands (`revoked_by` it,
 * `revoked_at = NOW()`) — the request's own revoke (an admin revoking their own
 * grant, a self-service disable) is its act, not a race. Two such requests
 * revoking each other's grants can meet here in opposite orders; Postgres ends
 * one (`40P01`), answered 503.
 * Taken last, after every lock the handler took, as grants are last in the
 * lock class order: taken at the transaction's start it would deadlock the
 * last-admin guard, which locks accounts before grants.
 *
 * A context with no grants (`null`, account-grain, or an actor holding none)
 * reads nothing. Called by the action dispatcher (`perform_action`) and the
 * route runner (`apply_route_specs`) on a success; a `route_fail` rolls back
 * without it.
 *
 * @param deps - query dependencies; the request's transaction
 * @param ctx - the request context the request was authorized on
 * @throws ThrownJsonrpcError `role_revoked_refusal` when a grant no longer stands, naming the grants found inactive — the caller's transaction rolls back
 */
export const confirm_role_grants_active = async (
	deps: QueryDeps,
	ctx: RequestContext | null
): Promise<void> => {
	if (!ctx?.actor || ctx.role_grants.length === 0) return;
	const ids = ctx.role_grants.map((g) => g.id);
	const active = new Set(await query_role_grant_lock_active(deps, ids, ctx.actor.id));
	const revoked_grant_ids = [...new Set(ids)].filter((id) => !active.has(id)).sort();
	if (revoked_grant_ids.length > 0) {
		throw role_revoked_refusal({ actor: ctx.actor, account: ctx.account }, revoked_grant_ids);
	}
};

/**
 * The refusal of a request whose authority went away before its commit — the
 * pre-commit reconfirm's (`confirm_role_grants_active`) and a per-site
 * re-read's (the review verbs' `reconfirm_review_authority`): 403
 * `role_revoked`, branded so the dispatcher that catches it writes the one
 * `role_snapshot_refused` audit row (`mark_role_snapshot_refusal`). The one
 * place the refusal's shape is decided. Twin of the Rust
 * `fuz_auth::refuse_role_snapshot`.
 *
 * Twin difference: the row is written where the dispatcher catches the
 * refusal, so a handler that catches one and answers otherwise records none;
 * the Rust `refuse_role_snapshot` writes it where the refusal is built.
 *
 * @param ctx - the request context the request was authorized on
 * @param revoked_grant_ids - the grants of `ctx` found no longer standing, in id order; empty when the authority held no grant that ended — it went with the caller's account or actor, or with the root of an owner's review
 * @returns the `forbidden` error to throw, `message` and `data.reason` both `role_revoked` — the message is the reason so the REST body the error flattens to is `{error: 'role_revoked'}` with no `message`, the Rust spine's body byte for byte
 */
export const role_revoked_refusal = (
	ctx: Pick<RequestActorContext, 'actor' | 'account'>,
	revoked_grant_ids: ReadonlyArray<Uuid>
): ThrownJsonrpcError =>
	mark_role_snapshot_refusal(
		jsonrpc_errors.forbidden(ERROR_ROLE_REVOKED, { reason: ERROR_ROLE_REVOKED }),
		{ actor_id: ctx.actor.id, account_id: ctx.account.id, revoked_grant_ids }
	);

/**
 * Build an actor-bound `RequestContext` from the account the credential
 * resolved and the actor `resolve_acting_actor` read off it, loading the
 * actor's active role_grants.
 *
 * Reads only the grants: the account is the credential leg's row
 * (`ResolvedAuth.account`) and the actor the account's own actor list read,
 * so neither is read twice in a request and there is no torn read between
 * the reads — a delete landing after them is the handler's to meet, as on
 * the Rust spine.
 *
 * Called by the dispatcher's authorization phase for routes that need an
 * acting actor; account-grain routes get `{account, actor: null,
 * role_grants: []}` with no read at all.
 *
 * @param deps - query dependencies
 * @param account - the account the credential resolved
 * @param actor - the acting actor, one of `account`'s active actors
 * @returns the actor-bound request context
 */
export const build_request_context = async (
	deps: QueryDeps,
	account: AccountRow,
	actor: Actor
): Promise<RequestActorContext> => {
	const role_grants = await query_role_grant_find_active_for_actor(deps, actor.id);
	return { account, actor, role_grants };
};

/**
 * Resolution-failure shape returned by `apply_authorization_phase`. Each
 * transport binds this to the appropriate wire shape — REST emits the body
 * directly via `c.json(body, status)`; the RPC dispatcher folds it into a
 * JSON-RPC error envelope `{jsonrpc, id, error: {code, message, data}}`.
 *
 * The auth phase deliberately stops short of constructing a `Response` so
 * the same failure flows through every transport without the auth-domain
 * code knowing about JSON-RPC: one transport-free failure shape beats a
 * response built per transport.
 */
export type AuthorizationFailureBody =
	| { error: typeof ERROR_ACTOR_REQUIRED; available: Array<{ id: string; name: string }> }
	| { error: typeof ERROR_ACTOR_NOT_ON_ACCOUNT }
	| { error: typeof ERROR_AUTHENTICATION_REQUIRED }
	| { error: typeof ERROR_NO_ACTORS_ON_ACCOUNT };

/**
 * Result of the authorization phase. Pure data — the auth domain stops
 * short of touching the Hono context or producing a `Response` so HTTP
 * RPC, WS, and REST each bind the same shape to their wire surface.
 *
 * - **`{ok: true, request_context}`** — `request_context` is non-null on
 *   resolved (actor-bound or account-only) outcomes; `null` for public
 *   actions (`{account: 'none', actor: 'none'}`) and for genuine anonymous
 *   access on an `'optional'` axis. Public and unauthenticated collapse
 *   to the same null `request_context`; every transport already treated
 *   them identically.
 * - **`{ok: false, status, body}`** — 400/401/500 failure. `status` is
 *   narrowed to the values the auth phase emits, so Hono's `c.json` status
 *   overload accepts the literals directly. The 401 is the dead credential's
 *   `authentication_required`: the account was removed since the credential
 *   leg read it. The one 500 is `no_actors_on_account`: a live account listed
 *   no active actor.
 */
export type AuthorizationResult =
	| { ok: true; request_context: RequestContext | null }
	| { ok: false; status: 400 | 401 | 500; body: AuthorizationFailureBody };

/**
 * Apply the dispatcher's authorization phase against the flat-record
 * `RouteAuth` shape. Shared by the route-spec wrapper, the HTTP RPC
 * dispatcher, and the per-message WS dispatcher. Phase order:
 * pre-authorization 401 → authorization phase → post-authorization 403 →
 * input validation 400.
 *
 * Pure data — the function does not touch a Hono context. Each transport
 * passes the account its credential resolved (`ResolvedAuth.account`) and
 * binds the returned `AuthorizationResult` to its wire shape. The REST
 * pipeline additionally writes `REQUEST_CONTEXT_KEY` on `c` for the
 * downstream `require_role` middleware, which reads the resolved context off
 * the Hono context.
 *
 * The account is never read here: the context is built on the credential
 * leg's row, so a request reads its account once, as on the Rust spine,
 * whose `apply_authorization_phase` takes the resolved account the same way.
 *
 * Branching by `auth.account` × `auth.actor`:
 *
 * - Both `'none'` → `{ok: true, request_context: null}`. Public actions
 *   never see a `RequestContext`.
 * - `account == null` on any non-public route → same null
 *   `request_context`. The `'required'` callers were already rejected at
 *   the pre-authorization gate in the dispatcher; only genuine anonymous
 *   access on an `'optional'` axis lands here.
 * - `actor === 'none'` → an account-only context, `{account, actor: null,
 *   role_grants: []}`.
 * - `actor === 'required'` → resolves the actor from `acting_value` (or
 *   single-actor account); failures map to 400 / 401 / 500.
 * - `actor === 'optional'` → same as `'required'` except multi-actor
 *   accounts without an `acting` value fall back to account-only context
 *   (no `actor_required` 400). Bad `acting` ids still 400.
 *
 * An account removed since the credential leg read it takes its actors with
 * it: an actor-grain route then finds none, and answers the dead credential's
 * 401 `ERROR_AUTHENTICATION_REQUIRED`, as a request that arrived after the
 * removal does. The one 500 is `ERROR_NO_ACTORS_ON_ACCOUNT`: a live account
 * with no active actor, a signup invariant violation.
 */
export const apply_authorization_phase = async (
	deps: QueryDeps,
	account: AccountRow | null,
	auth: RouteAuth,
	acting_value: string | undefined
): Promise<AuthorizationResult> => {
	if (is_public_auth(auth)) return { ok: true, request_context: null };

	if (account === null) {
		// Optional-auth route hit without a credential — leave `RequestContext`
		// null so the handler can branch on it. `'required'` callers already
		// got rejected at the pre-authorization gate.
		return { ok: true, request_context: null };
	}

	if (!needs_actor(auth)) {
		return { ok: true, request_context: { account, actor: null, role_grants: [] } };
	}

	// actor 'required' or 'optional' — resolve.
	const acting = await resolve_acting_actor(deps, account.id, acting_value);
	if (!acting.ok) {
		if (acting.reason === 'actor_required') {
			if (auth.actor === 'optional') {
				// Multi-actor account, no pick — fall back to account-only context.
				return { ok: true, request_context: { account, actor: null, role_grants: [] } };
			}
			return {
				ok: false,
				status: 400,
				body: { error: ERROR_ACTOR_REQUIRED, available: acting.available }
			};
		}
		if (acting.reason === 'actor_not_on_account') {
			return { ok: false, status: 400, body: { error: ERROR_ACTOR_NOT_ON_ACCOUNT } };
		}
		if (acting.reason === 'account_removed') {
			return { ok: false, status: 401, body: { error: ERROR_AUTHENTICATION_REQUIRED } };
		}
		return { ok: false, status: 500, body: { error: ERROR_NO_ACTORS_ON_ACCOUNT } };
	}
	return { ok: true, request_context: await build_request_context(deps, account, acting.actor) };
};

/**
 * Run the authorization phase on a Hono request: resolve the acting actor from
 * `acting` against the authenticated account, and set the resulting
 * `RequestContext` on `REQUEST_CONTEXT_KEY` for the post-authorization guards
 * (`require_role`, `require_credential_types`) and the handler.
 *
 * The phase every Hono-mounted surface shares — the route-spec handler
 * (`create_fuz_authorization_handler`) and the WebSocket upgrade
 * (`register_action_ws`, which reads `acting` off the query string). The HTTP
 * RPC and WS dispatchers consume `apply_authorization_phase` per action
 * directly instead.
 *
 * Skipped for a public `auth` shape, and under the test-preset escape hatch:
 * harnesses that pre-populate `REQUEST_CONTEXT_KEY` set
 * `TEST_CONTEXT_PRESET_KEY` to `TEST_CONTEXT_PRESET` so the phase trusts the supplied context
 * instead of running DB-backed resolution. Production middleware never sets
 * that flag.
 *
 * @param c - the request context, after the pre-authorization guards
 * @param deps - query deps for actor resolution
 * @param auth - the route's auth shape
 * @param acting - the `acting` selector, already through `parse_acting`; `undefined` when absent
 * @returns the refusal to answer (`400` actor selection, `401` an account
 *   removed since its credential was read, `500` a live account with no active
 *   actor), or nothing when the request may proceed
 */
export const run_authorization_phase = async (
	c: Context,
	deps: QueryDeps,
	auth: RouteAuth,
	acting: string | undefined
): Promise<Response | void> => {
	if (has_test_context_preset(c)) return;
	if (is_public_auth(auth)) return;
	const account = get_resolved_auth(c)?.account ?? null;
	const result = await apply_authorization_phase(deps, account, auth, acting);
	if (!result.ok) return c.json(result.body, result.status);
	if (result.request_context !== null) {
		c.set(REQUEST_CONTEXT_KEY, result.request_context);
	}
	// `request_context: null` — public action or unauthenticated optional axis.
	// Leave `REQUEST_CONTEXT_KEY` null; downstream `require_role` /
	// `require_credential_types` enforce.
};

/**
 * Create the route-spec authorization handler used by `apply_route_specs`.
 *
 * Reads the `acting` selector via `read_route_acting` — `c.var.validated_query`
 * on GETs, the raw body on mutations, since input validation now runs after
 * the authority gates. Public routes (`auth.account === 'none' &&
 * auth.actor === 'none'`) skip the phase entirely.
 *
 * Per registry-time invariant 2, `auth.actor !== 'none'` ⟺ the input
 * (or query) schema declares `acting?: ActingActor` — so the selector is
 * present on exactly the specs that read it, and input validation is what
 * rejects a malformed one.
 *
 * Resolved contexts land on `REQUEST_CONTEXT_KEY` so the post-authorization
 * REST middleware (`require_role`, `require_credential_types`) reads the
 * actor-bound context off `c.var`. The HTTP RPC and WS dispatchers consume
 * the `apply_authorization_phase` outcome directly without round-tripping
 * through `c.var`.
 */
export const create_fuz_authorization_handler = (
	deps: QueryDeps
): ((c: Context, spec: RouteSpec) => Promise<Response | void>) => {
	return async (c, spec) => {
		// the same skips `run_authorization_phase` makes, ahead of reading a body
		if (has_test_context_preset(c) || is_public_auth(spec.auth)) return;
		const acting = needs_actor(spec.auth) ? await read_route_acting(c, spec) : undefined;
		// a body the server's in-flight budget can't hold is the 503 input
		// validation would answer, not a missing selector's `actor_required`
		if (acting === SERVER_BUSY) return c.json({ error: ERROR_SERVICE_UNAVAILABLE }, 503);
		return run_authorization_phase(c, deps, spec.auth, acting);
	};
};

// what `read_route_acting` answers for a body the in-flight budget refused
const SERVER_BUSY = Symbol('server_busy');

/**
 * Read the `acting` actor selector for the authorization phase.
 *
 * REST is bi-located: GETs declare `acting` on `query`, mutations on `input`.
 * Query validation still runs ahead of the authorization phase, so the GET
 * half reads a typed field. Input validation now runs *after* the
 * authority gates (nothing about a route's body shape reaches a caller those
 * gates refuse), so the mutation half reads the raw body instead.
 *
 * The raw read mirrors `create_input_validation`'s own skip condition exactly
 * — a null input, which every GET has (`apply_route_specs` refuses a GET with
 * an input) — so this never parses a body the route itself would have left
 * alone. That matters for the routes carrying raw bytes rather
 * than JSON (git smart-HTTP, binary uploads): they declare `input: literal(null)`,
 * so their stream reaches the handler untouched, and they carry `acting` on
 * `query` regardless.
 *
 * `parse_acting` owns what counts as a selector and why a malformed one reads
 * as omitted.
 *
 * A body the server's in-flight budget can't hold now is `SERVER_BUSY`, not an
 * omitted selector: the request is answered 503 rather than resolved with no
 * actor.
 *
 * @param c - the request context, after query validation
 * @param spec - the route being dispatched; decides where `acting` can live
 * @returns the actor id, `undefined` when absent, malformed, or unreadable, or `SERVER_BUSY`
 */
const read_route_acting = async (
	c: Context,
	spec: RouteSpec
): Promise<string | undefined | typeof SERVER_BUSY> => {
	const validated_query = c.get('validated_query') as { acting?: unknown } | undefined;
	if (validated_query && typeof validated_query.acting === 'string') return validated_query.acting;
	if (is_null_schema(spec.input)) return undefined;
	const read = await read_json_body(c.req);
	if (!read.ok) {
		if (read.refusal === 'server_busy') return SERVER_BUSY;
		// Malformed body — input validation answers with the 400.
		return undefined;
	}
	const body = read.value;
	if (typeof body !== 'object' || body === null) return undefined;
	return parse_acting((body as { acting?: unknown }).acting);
};
