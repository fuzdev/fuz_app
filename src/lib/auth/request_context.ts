/**
 * Who a request acts as: the request context, the middleware and authorization
 * phase that resolve it, and the role checks and guards that read it.
 *
 * Identity resolves in two phases:
 *
 * 1. **Authentication** runs in middleware. The credential legs (daemon token,
 *    then session cookie, then bearer token) set one `ResolvedAuth`
 *    (`get_resolved_auth`), and the first that authenticates wins. It names an
 *    account and never an actor. `create_request_context_middleware` is the
 *    session leg.
 * 2. **Authorization** runs per route and per action, before input validation.
 *    `apply_authorization_phase` turns the credential's account into a
 *    `RequestContext`. When `auth.actor` isn't `'none'`, `resolve_acting_actor`
 *    picks the actor from the request's `acting` selector, and its role_grants are
 *    loaded. With `'none'` the context is account-only. A public route gets no
 *    context.
 *
 * An account-grain route (logout, password change) declares `actor: 'none'`, so it
 * is never refused `actor_required`, and an account with several actors can use it
 * without picking one.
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
import type { BuiltinCredentialType } from './credential_type_schema.ts';
import { NAME_LENGTH_MAX } from './name_schema.ts';
import { get_resolved_auth, resolved_auth_scope, type ResolvedAuth } from './resolved_auth.ts';
import {
	is_route_scope_capability,
	token_scope_admits_non_rpc,
	token_scope_denied_body
} from './token_scope.ts';
import type { RouteSpec } from '../http/route_spec.ts';
import {
	input_schema_declares_acting,
	is_public_auth,
	needs_actor,
	parse_acting,
	type RouteAuth
} from '../http/auth_shape.ts';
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
 * The resolved identity context of a request, account-only
 * (`RequestAccountContext`) or actor-bound (`RequestActorContext`), told apart by
 * `actor`. Only the actor arm carries role grants.
 *
 * `actor` always belongs to `account`: `resolve_acting_actor` picks it from the
 * account's own active actors.
 */
export type RequestContext = RequestAccountContext | RequestActorContext;

/**
 * The account-only arm of `RequestContext`, with no acting actor.
 * `apply_authorization_phase` says when a request gets it.
 */
export interface RequestAccountContext {
	/**
	 * The account the credential resolved, as its identity pair. A handler that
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
 * The request context the authorization phase set, or `null`: for an anonymous
 * caller, on a public route whatever the credential, and before the phase has run.
 */
export const get_request_context = (c: Context): RequestContext | null => {
	return c.get(REQUEST_CONTEXT_KEY) ?? null;
};

/**
 * The request context the authorization phase set, for code behind that phase on a
 * route with `auth.account: 'required'`.
 *
 * @throws Error when there is none, which on such a route means the phase isn't wired. On an `'optional'` account an anonymous caller throws too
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
 * The actor-bound arm of `RequestContext`: the acting actor and its active role
 * grants, as the authorization phase loaded them. A handler whose spec has
 * `auth.actor: 'required'` gets this arm alone (`RequestContextForAuth`).
 */
export interface RequestActorContext {
	/** The account the credential resolved (`RequestAccountContext.account`). */
	readonly account: AccountRow;
	readonly actor: Actor;
	readonly role_grants: ReadonlyArray<RoleGrant>;
}

/**
 * The request context a handler of an auth shape is guaranteed — the one
 * narrowing both handler kinds share, so a route's `route.auth`
 * (`TypedRouteContext`) and an action's `ctx.auth` (`HandlerForSpec`) can't
 * drift:
 *
 * - `actor: 'required'` → `RequestActorContext`
 * - `account: 'required'` with any other `actor` → `RequestContext`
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
 * Whether the request context holds an active role_grant for `role` at exactly
 * `scope_id`, where `null` is a global grant. A global grant doesn't answer for a
 * scope, nor a scoped one for `null`. A `null` or account-only context answers
 * `false`.
 *
 * `has_scoped_role(ctx, ROLE_ADMIN, null)` is the admin check, since builtin roles
 * are global-only (`is_builtin_role`).
 *
 * Reads the grants `ctx` holds, with no query, so one revoked or expired since they
 * were loaded still answers `true`. `confirm_role_grants_active` is the check before a
 * mutation commits, and says what it refuses.
 *
 * Twin of the Rust `RequestActorContext::has_scoped_role`.
 *
 * @param scope_id - compared as a string, so a UUID has to be lowercase, as the `Uuid` schema outputs it. An uppercase one matches nothing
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
 * at `scope_id`, with the rules of `has_scoped_role`. Empty `roles` is `false`.
 *
 * @param scope_id - `null` for global. A UUID has to be lowercase, as in `has_scoped_role`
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

/** The actor `resolve_acting_actor` picked, as read, or why it picked none. */
export type ResolveActingActorResult =
	| { ok: true; actor: Actor }
	| { ok: false; reason: 'no_actors' }
	| { ok: false; reason: 'account_removed' }
	| { ok: false; reason: 'actor_required'; available: Array<{ id: string; name: string }> }
	| { ok: false; reason: 'actor_not_on_account' };

/**
 * Pick the actor a request acts as, from the account's active actors:
 *
 * - No active actor: `account_removed` when the account was removed since its
 *   credential was read, and `no_actors` when it is live. Signup and bootstrap
 *   create an actor with the account, so the second is a server fault.
 * - `acting_actor_id` omitted: the account's one actor, or `actor_required` with
 *   the available actors when it has several, for the client to ask.
 * - `acting_actor_id` given: the actor it names, or `actor_not_on_account`, which
 *   lists nothing.
 *
 * @param acting_actor_id - the `acting` selector, compared lowercased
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
	 * leg runs first and clears it itself.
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
 * Create middleware that authenticates the account from a session cookie, the
 * session leg of the auth middleware chain.
 *
 * It looks up the session token the session middleware set (`SESSION_TOKEN_KEY`),
 * and on a valid session of a live account sets the `session` arm of
 * `ResolvedAuth`. Its credential deadline is the earlier of the cookie's signed
 * expiry and the row's. Writes nothing to the session row.
 *
 * An invalid or missing session refuses nothing and calls `next()`: the bearer leg
 * may still resolve the request, and the guards enforce.
 *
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
 * The 403 `token_scope_required` for a scope-narrowed API token at a surface outside the
 * RPC endpoints, or `null` when the caller may proceed. An anonymous caller holds no scope to narrow,
 * so it gets `null` too.
 *
 * A route spec declares `auth.required_scope` instead of calling this. Call it for a
 * surface that isn't one, after `require_auth` and before any role gate.
 *
 * @param c - the Hono context, after the auth middleware chain
 * @param capability - `surface:<name>`, sent back in the 403 and not checked. The name doesn't change the decision, so a consumer picks its own
 */
export const token_scope_surface_denial = (c: Context, capability: string): Response | null => {
	const scope = resolved_auth_scope(get_resolved_auth(c));
	if (scope !== null && !token_scope_admits_non_rpc(scope)) {
		return c.json(token_scope_denied_body(capability), 403);
	}
	return null;
};

/**
 * The account a `reads_credential` route, which also answers anonymous callers, may
 * act on: `null` for an anonymous caller and for a scope-narrowed API token.
 *
 * Outside the RPC endpoint, a handler reads the account through this, never off
 * `route.credential`. A narrowed token is for the RPC endpoints alone
 * (`token_scope_admits_non_rpc`). A 403 would enforce nothing here, since the holder can
 * drop the `Authorization` header, so the token reads as the anonymous caller.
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
 * Create middleware that answers 403 to a scope-narrowed API token
 * (`token_scope_surface_denial`). `fuz_auth_guard_resolver` mounts it from
 * `auth.required_scope`.
 *
 * @param capability - the capability the 403 names, e.g. `surface:audit_stream`
 * @throws Error at creation if `capability` isn't a well-formed `surface:<name>`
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

/** Middleware that answers 401 when the auth middleware resolved no credential. */
export const require_auth: MiddlewareHandler = async (c, next): Promise<Response | void> => {
	if (get_resolved_auth(c) === null) {
		return c.json({ error: ERROR_AUTHENTICATION_REQUIRED }, 401);
	}
	await next();
};

/**
 * Create middleware that requires the actor to hold any of `roles` globally
 * (`scope_id` null). A scoped grant never admits.
 *
 * Answers 401 without a credential, and 403 `insufficient_permissions` when no role
 * matches. Mount it after the authorization phase, which sets the context it reads.
 * Without that phase, every caller with a credential gets the 403.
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
 * Create middleware that requires the credential to be one of `credential_types`.
 *
 * Answers 401 without a credential, and 403 `credential_type_required` with the
 * allowed types for any other. Reads only the credential, never the
 * `RequestContext`, so it can run ahead of the authorization phase, where a refused
 * channel costs no actor resolution.
 */
export const require_credential_types = (
	credential_types: ReadonlyArray<BuiltinCredentialType>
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
 * A copy of `ctx` with the actor's active role_grants read afresh, for a long-lived
 * connection to check its authority again (`recheck_admission`). The account and
 * the actor aren't read again.
 */
export const refresh_role_grants = async (
	ctx: RequestActorContext,
	deps: QueryDeps
): Promise<RequestActorContext> => {
	const role_grants = await query_role_grant_find_active_for_actor(deps, ctx.actor.id);
	return { ...ctx, role_grants };
};

/**
 * Reconfirm a request's role snapshot just before its transaction commits: lock every
 * grant in `ctx.role_grants` `FOR SHARE` (`query_role_grant_lock_active`), and throw
 * unless each still stands.
 *
 * Run it last in the transaction, after every lock the handler takes. Grants come last
 * in the lock order: taken at the start, they could deadlock with a revoke, which locks
 * its revokee's account before the grant.
 *
 * The snapshot is read on the pool before the transaction opens. Without this, a revoke
 * could commit while the handler runs, and the writes the revoked grant authorized would
 * still commit. A revoke in flight is waited for and then seen, and one that starts later
 * waits for this commit. Expiry is judged at the transaction's start, so a grant that
 * expires after that still stands.
 *
 * Every grant of the snapshot is checked, not only the one a role check read, so an
 * unrelated revoke refuses too. A grant the acting actor revoked in this transaction
 * still stands: that revoke is the request's own act.
 *
 * A context with no grants (`null`, account-only, or an actor holding none) reads
 * nothing. The dispatchers run it on a mutation (`perform_action`,
 * `AuthGuards.before_commit`). A handler that opens a transaction of its own gets it as
 * `RouteContext.before_commit`.
 *
 * @param deps - the request's transaction
 * @param ctx - the request context the request was authorized on
 * @throws ThrownJsonrpcError `role_revoked_refusal` when a grant no longer stands, for the caller's transaction to roll back on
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
 * The refusal of a request whose authority went away before its commit: a 403
 * `forbidden` error to throw, from `confirm_role_grants_active` or from a handler
 * whose own re-read finds its authority gone.
 *
 * It is branded, so the dispatcher that catches it writes the one
 * `role_snapshot_refused` audit row. A handler that catches it and answers
 * otherwise records none.
 *
 * Its `message` repeats its `data.reason`, `role_revoked`, so the REST body is
 * `{error: 'role_revoked'}` with no `message`, as on the Rust spine. Twin of the
 * Rust `fuz_auth::refuse_role_snapshot`, which writes the row itself.
 *
 * @param ctx - the request context the request was authorized on
 * @param revoked_grant_ids - the grants of `ctx` found no longer standing, in id order; empty when the authority held no grant that ended — it went with the caller's account or actor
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
 * Build an actor-bound `RequestContext`, loading the actor's active role_grants. It
 * reads only those: the account and the actor are taken as given, so a delete since
 * they were read goes unseen.
 *
 * @param actor - one of `account`'s active actors, which isn't checked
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
 * The body of an `apply_authorization_phase` refusal. REST sends it as is, and the
 * action dispatcher folds it into a JSON-RPC error.
 */
export type AuthorizationFailureBody =
	| { error: typeof ERROR_ACTOR_REQUIRED; available: Array<{ id: string; name: string }> }
	| { error: typeof ERROR_ACTOR_NOT_ON_ACCOUNT }
	| { error: typeof ERROR_AUTHENTICATION_REQUIRED }
	| { error: typeof ERROR_NO_ACTORS_ON_ACCOUNT };

/**
 * What `apply_authorization_phase` answers, for each transport to bind to its own
 * wire shape.
 *
 * - `ok: true` holds the context, `null` on a public route and for an anonymous
 *   caller.
 * - `ok: false` is a 400 when the actor can't be picked (`actor_required`,
 *   `actor_not_on_account`), a 401 when the account was removed since its credential
 *   was read, and a 500 `no_actors_on_account` when a live account has no active
 *   actor.
 */
export type AuthorizationResult =
	| { ok: true; request_context: RequestContext | null }
	| { ok: false; status: 400 | 401 | 500; body: AuthorizationFailureBody };

/**
 * Resolve the `RequestContext` of a request from its credential's account, for the
 * route pipeline and the action dispatcher alike.
 *
 * - A public `auth`, or no `account`: a `null` context. An anonymous caller isn't
 *   refused here even where `auth.account` is `'required'`, so the 401 gate has to run
 *   first.
 * - `auth.actor: 'none'`: an account-only context.
 * - `'required'`: the actor `resolve_acting_actor` picks, with its role grants, or
 *   the refusal (`AuthorizationResult`).
 * - `'optional'`: the same, except that an account with several actors and no
 *   `acting_value` gets an account-only context. The other refusals stand.
 *
 * @param account - the account the credential resolved (`ResolvedAuth.account`), which the context holds as given
 * @param acting_value - the `acting` selector, already through `parse_acting`
 */
export const apply_authorization_phase = async (
	deps: QueryDeps,
	account: AccountRow | null,
	auth: RouteAuth,
	acting_value: string | undefined
): Promise<AuthorizationResult> => {
	if (is_public_auth(auth)) return { ok: true, request_context: null };

	if (account === null) {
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
 * Run `apply_authorization_phase` on a Hono request, and set the resulting context on
 * `REQUEST_CONTEXT_KEY` for `require_role` and the handler. The route specs
 * (`create_fuz_authorization_handler`) and the WebSocket upgrade share it.
 *
 * Does nothing on a public `auth`, nor under a test harness's preset context
 * (`has_test_context_preset`).
 *
 * @param c - the Hono context, after the pre-authorization guards
 * @param acting - the `acting` selector, already through `parse_acting`; `undefined` when absent
 * @param log - logs at `error` a live account with no active actor, the 500 refusal
 * @returns the refusal to answer (`AuthorizationResult`), or nothing when the request may proceed
 * @mutates Hono context - sets `REQUEST_CONTEXT_KEY`, when the request proceeds with a credential
 */
export const run_authorization_phase = async (
	c: Context,
	deps: QueryDeps,
	auth: RouteAuth,
	acting: string | undefined,
	log: Logger
): Promise<Response | void> => {
	if (has_test_context_preset(c)) return;
	if (is_public_auth(auth)) return;
	const account = get_resolved_auth(c)?.account ?? null;
	const result = await apply_authorization_phase(deps, account, auth, acting);
	if (!result.ok) {
		if (result.body.error === ERROR_NO_ACTORS_ON_ACCOUNT) {
			log.error('account has no active actors', { account_id: account?.id });
		}
		return c.json(result.body, result.status);
	}
	if (result.request_context !== null) {
		c.set(REQUEST_CONTEXT_KEY, result.request_context);
	}
	// `null` is an anonymous caller: `REQUEST_CONTEXT_KEY` stays null
};

/**
 * Create the authorization phase `apply_route_specs` runs on each route:
 * `run_authorization_phase`, with the `acting` selector read from the slot that
 * declares it, the validated query or the raw body.
 *
 * The body is read here only when its schema declares `acting`, ahead of input
 * validation. One the server's in-flight budget can't hold is answered 503
 * `service_unavailable`. In one that doesn't parse, or whose selector is malformed,
 * `acting` reads as omitted, so an account with several actors can be refused
 * `actor_required` before the body's own 400.
 *
 * @param log - passed to `run_authorization_phase`
 */
export const create_fuz_authorization_handler = (
	deps: QueryDeps,
	log: Logger
): ((c: Context, spec: RouteSpec) => Promise<Response | void>) => {
	return async (c, spec) => {
		// the same skips `run_authorization_phase` makes, ahead of reading a body
		if (has_test_context_preset(c) || is_public_auth(spec.auth)) return;
		const acting = needs_actor(spec.auth) ? await read_route_acting(c, spec) : undefined;
		// a body the server's in-flight budget can't hold is the 503 input
		// validation would answer, not a missing selector's `actor_required`
		if (acting === SERVER_BUSY) return c.json({ error: ERROR_SERVICE_UNAVAILABLE }, 503);
		return run_authorization_phase(c, deps, spec.auth, acting, log);
	};
};

/** What `read_route_acting` answers for a body the in-flight budget refused. */
const SERVER_BUSY = Symbol('server_busy');

/**
 * Read the `acting` selector for the authorization phase, from a slot whose schema
 * declares it (`input_schema_declares_acting`), the query first.
 *
 * The query is validated by now. Input validation runs after the authority gates, so
 * that a caller they refuse learns nothing of the body's shape, and the body is read
 * raw through `parse_acting`.
 *
 * A body whose schema doesn't declare `acting` is never read. A route that takes raw
 * bytes (git smart-HTTP, a binary upload) relies on that: it declares
 * `input: literal(null)`, carries `acting` on `query`, and gets its stream untouched.
 *
 * @returns the actor id, `undefined` when absent, malformed, or unreadable, or `SERVER_BUSY`
 */
const read_route_acting = async (
	c: Context,
	spec: RouteSpec
): Promise<string | undefined | typeof SERVER_BUSY> => {
	if (spec.query && input_schema_declares_acting(spec.query)) {
		const validated_query = c.get('validated_query') as { acting?: unknown } | undefined;
		if (typeof validated_query?.acting === 'string') return validated_query.acting;
	}
	if (!input_schema_declares_acting(spec.input)) return undefined;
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
