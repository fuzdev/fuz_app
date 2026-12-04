/**
 * Account route specs for cookie-based session management.
 *
 * Returns `RouteSpec[]` — caller applies them to Hono via `apply_route_specs`.
 *
 * These REST flows remain here, each with a concrete reason to stay REST
 * rather than moving to `auth/account_actions.ts`:
 *
 * - `POST /login` — issues a signed `Set-Cookie` and pre-handler rate-limits
 *   by IP + per-canonical-account before password hashing.
 * - `POST /logout` — clears the session cookie.
 * - `POST /password` — cookie clear + revoke-all cascade; rate-limit-shaped
 *   error envelope on 429.
 *
 * Session listing/revocation and API token CRUD are on the RPC endpoint —
 * see `auth/account_actions.ts`. Signup is in `auth/signup_routes.ts`. Defaults are
 * closed/safe: accounts are created through bootstrap, admin action, or
 * invite.
 *
 * @module
 */

import { format_session_clear_cookie, sign_session_cookie } from './session_cookie.ts';
import { RoleGrantSummaryJson, to_session_account } from './account_schema.ts';
import {
	account_status_route_shape,
	create_account_route_shapes,
	DEFAULT_MAX_SESSIONS
} from './account_route_schema.ts';
import {
	create_capped_session,
	query_session_is_live,
	query_session_live_password_hash,
	query_session_revoke_all_for_account,
	query_session_revoke_by_hash_unscoped
} from './session_queries.ts';
import {
	query_account_by_id,
	query_account_by_username_or_email,
	query_account_lock_live,
	query_account_lock_verified,
	query_update_account_password
} from './account_queries.ts';
import { query_revoke_all_api_tokens_for_account } from './api_token_queries.ts';
import {
	build_request_context,
	get_public_account,
	resolve_acting_actor
} from './request_context.ts';
import { resolved_auth_session_hash } from './resolved_auth.ts';
import { attach_route_handler, type RouteSpec } from '../http/route_spec.ts';
import { route_fail, route_ok } from '../http/route_result.ts';
import { transaction_with_post_commit_rollback } from '../http/pending_effects.ts';
import { is_transaction_commit_error } from '../db/db.ts';
import { rate_limit_ip_key } from '../http/ip_canonical.ts';
import { parse_acting } from '../http/auth_shape.ts';
import { reserve_optional, type RateLimiter, type RateLimitReservation } from '../rate_limiter.ts';
import type { RouteFactoryDeps } from './deps.ts';
import { start_fail_floor, warn_if_fail_floor_disabled } from './fail_floor.ts';
import {
	close_connections_after_commit,
	queue_connection_close
} from '../actions/connection_closer.ts';
import {
	REST_AUTHENTICATION_REQUIRED_BOOTSTRAP,
	REST_INVALID_CREDENTIALS,
	REST_INVALID_QUERY_PARAMS,
	REST_RATE_LIMIT_EXCEEDED
} from '../http/error_schemas.ts';
import { query_first } from '../http/request_target.ts';
import {
	login_account_rate_key,
	login_name_rate_key,
	password_change_rate_key
} from './account_rate_keys.ts';

/**
 * Create the account status route spec.
 *
 * Handles both authenticated and unauthenticated requests:
 * - Authenticated: returns `{account}` with 200
 * - Unauthenticated: returns 401 with optional `bootstrap_available` flag
 *
 * A scope-narrowed API token is answered as the unauthenticated caller, byte
 * for byte. A narrowed token reaches no non-RPC surface
 * (`token_scope_admits_non_rpc`), and this one hands out the account's email,
 * its verification state, and the acting actor's role grants; the route
 * already answers anonymous callers, so that answer is the refusal — a 403
 * would tell the holder nothing that dropping the header doesn't. The handler
 * reads the credential through `get_public_account`, which applies it.
 *
 * This eliminates the need for a separate `/health` fetch on page load —
 * the frontend gets both session state and bootstrap availability in one request.
 *
 * @param options - optional configuration (bootstrap_status for bootstrap detection)
 * @returns a single account status route spec
 */
export const create_account_status_route_spec = (options?: AccountStatusOptions): RouteSpec => {
	// the anonymous caller's 401, with the bootstrap status when one is open
	const fail_anonymous = () =>
		options?.bootstrap_status?.available
			? route_fail(REST_AUTHENTICATION_REQUIRED_BOOTSTRAP, { bootstrap_available: true })
			: route_fail(REST_AUTHENTICATION_REQUIRED_BOOTSTRAP);
	return attach_route_handler(
		{
			...account_status_route_shape,
			path: options?.path ?? account_status_route_shape.path
		},
		async (route) => {
			// a narrowed token is the anonymous caller here, never a refusal
			const account_id = get_public_account(route)?.id;
			if (!account_id) return fail_anonymous();
			// Honor a pre-populated request context. The dispatcher's authorization
			// phase doesn't run for `auth: 'none'` routes, but a caller (test
			// harness, or future middleware) may still populate the context — use
			// it directly to avoid redundant lookups.
			const existing = route.auth;
			if (existing && existing.account.id === account_id) {
				const role_grants: Array<RoleGrantSummaryJson> = existing.role_grants.map((p) => ({
					id: p.id,
					role: p.role,
					scope_kind: p.scope_kind,
					scope_id: p.scope_id,
					created_at: p.created_at,
					expires_at: p.expires_at,
					granted_by: p.granted_by
				}));
				return route_ok({
					account: to_session_account(existing.account),
					actor: existing.actor ? { id: existing.actor.id, name: existing.actor.name } : null,
					role_grants
				});
			}
			// Resolve actor + role_grants when the caller is unambiguous (single-actor
			// account, or supplied `?acting=<uuid>`). On multi-actor accounts
			// without `acting`, fall back to account-only so the frontend can
			// surface a persona picker. The selector goes through the `ActingActor`
			// schema, lowercased; a malformed value is a missing persona —
			// account-only, never a default-actor resolve (as on the Rust spine).
			// A query that doesn't decode is refused here, where it is read —
			// after the anonymous 401, so a caller with no account learns nothing
			// of the query.
			if (!route.query_pairs.ok) return route_fail(REST_INVALID_QUERY_PARAMS);
			const acting_raw = query_first(route.query_pairs.value, 'acting');
			const acting = parse_acting(acting_raw);
			// The account read again for the answer, live (`deleted_at IS NULL`),
			// as the Rust twin's summary read is: one deleted or purged since the
			// credential leg is the anonymous caller.
			const account = await query_account_by_id(route, account_id);
			if (!account) return fail_anonymous();
			const acting_result =
				acting_raw !== undefined && acting === undefined
					? null
					: await resolve_acting_actor(route, account.id, acting);
			if (acting_result?.ok) {
				const ctx = await build_request_context(route, account, acting_result.actor);
				const role_grants: Array<RoleGrantSummaryJson> = ctx.role_grants.map((p) => ({
					id: p.id,
					role: p.role,
					scope_kind: p.scope_kind,
					scope_id: p.scope_id,
					created_at: p.created_at,
					expires_at: p.expires_at,
					granted_by: p.granted_by
				}));
				return route_ok({
					account: to_session_account(ctx.account),
					actor: { id: ctx.actor.id, name: ctx.actor.name },
					role_grants
				});
			}
			return route_ok({
				account: to_session_account(account),
				actor: null,
				role_grants: []
			});
		}
	);
};

/** Options for the account status route spec. */
export interface AccountStatusOptions {
	/** Override the default path (`/api/account/status`). */
	path?: string;
	/** Runtime bootstrap status — when available, 401 responses include `bootstrap_available`. */
	bootstrap_status?: { available: boolean };
}

/**
 * Default minimum wall-clock time (ms) for a login failure (401) response.
 *
 * Picked to exceed the p99 of every 401 code path (Argon2id dominates at
 * ~100ms, plus DB + overhead). The handler races failure work against
 * `sleep(floor + jitter)` via `await`, so observed response time = max(work,
 * delay). Found-vs-not-found and rate-limit-skipped-vs-not paths converge.
 * Only 401 is padded — 429 stays fast by design to keep rate-limit DoS
 * handling cheap.
 */
export const DEFAULT_LOGIN_FAIL_FLOOR_MS = 250;

/**
 * Default uniform jitter window (±ms) layered on the floor.
 *
 * Random jitter prevents a stable clamp point from leaking whenever a path
 * occasionally exceeds the floor. `Math.random` is sufficient — we only need
 * unpredictability of the exact delay, not cryptographic guarantees.
 */
export const DEFAULT_LOGIN_FAIL_JITTER_MS = 25;

/**
 * Shared options for route factories that create sessions.
 *
 * Extended by `AccountRouteOptions` and `SignupRouteOptions`.
 * Consumers can destructure these from `AppServerContext` once and spread into multiple factories.
 *
 * The per-IP limiter is deliberately *not* here. Each auth surface names its
 * own (`login_ip_rate_limiter`, `signup_ip_rate_limiter`,
 * `bootstrap_ip_rate_limiter`) because the buckets are monotone within their
 * window — see `RateLimiter.reset`. A shared base field made one instance the
 * path of least resistance, which let a failure on any surface spend the
 * budget that bounds guessing on every other one.
 */
export interface AuthSessionRouteOptions {
	session_cookie_name: string;
}

/**
 * Per-factory configuration for account route specs.
 */
export interface AccountRouteOptions extends AuthSessionRouteOptions {
	/**
	 * Rate limiter for login + password-change attempts, keyed by client IP.
	 * Pass `null` to disable. The distributed-spray backstop: login is the one
	 * surface that guesses *other* accounts' credentials, so this bucket is
	 * never refunded on success (see `RateLimiter.reset`). Password change
	 * shares it — it is password-bearing on the same account grain, and the
	 * Rust spine shares the same instance across both.
	 */
	login_ip_rate_limiter: RateLimiter | null;
	/**
	 * Per-account failure limiter for login and password change, one bucket
	 * per key space of `auth/account_rate_keys.ts`: a login's resolved
	 * account (or its submitted identifier on a miss), and each account's
	 * password changes apart from its logins. Pass `null` to disable.
	 */
	login_account_rate_limiter: RateLimiter | null;
	/**
	 * Rate limiter for successful logins, keyed by the resolved account's id.
	 * Pass `null` to disable. Bounds the sessions and `login` audit rows one
	 * account's credentials can mint: a slot is reserved before the password
	 * is verified and recorded only once a session is minted, so a wrong
	 * password never charges it, and a full bucket refuses even a right one
	 * (429, no fail floor, no audit row). Nothing resets it. Independent of
	 * `login_account_rate_limiter`, which counts failures and resets on
	 * success. No default here: pass `ctx.login_success_rate_limiter`, which
	 * `create_app_server` builds from `default_login_success_rate_limit`.
	 */
	login_success_rate_limiter: RateLimiter | null;
	/**
	 * Max active sessions per account. A login past it evicts the oldest
	 * others, never the session it mints. Default `DEFAULT_MAX_SESSIONS`,
	 * `null` disables; anything but `null` or a positive safe integer throws
	 * at construction.
	 */
	max_sessions?: number | null;
	/**
	 * Minimum wall-clock time (ms) for login 401 responses. Set to `0` or a
	 * negative number to disable (e.g., in tests) — announced once on stderr
	 * (`LOGIN_FAIL_FLOOR_DISABLED_BANNER`). Default
	 * `DEFAULT_LOGIN_FAIL_FLOOR_MS`.
	 */
	login_fail_floor_ms?: number;
	/**
	 * Uniform jitter window (±ms) layered on the floor. Set to `0` to disable
	 * jitter while keeping the floor. Default `DEFAULT_LOGIN_FAIL_JITTER_MS`.
	 */
	login_fail_jitter_ms?: number;
	/**
	 * Runtime bootstrap status for the bundled `GET /status` route — when
	 * `available`, its unauthenticated 401 carries `bootstrap_available: true`
	 * so a fresh frontend can route to the bootstrap flow. Pass
	 * `ctx.bootstrap_status` (the live `BootstrapStatus` ref) so the flag tracks
	 * the one-shot bootstrap completing. Omit when no bootstrap flow is wired —
	 * `/status` is still served, just without the flag.
	 */
	bootstrap_status?: { available: boolean };
}
// `create_account_route_specs` attaches the live handler to each shape
// below.

/**
 * Create account route specs for session-based auth.
 *
 * The returned specs cover the account surface's REST flows:
 * `/status` (account info + bootstrap availability), `/login`, `/logout`,
 * `/password`. `/status` is bundled
 * here (relative path, prefixed to `/api/account/status` by the caller) so
 * every account surface serves it, matching the Rust `account_router`.
 * Self-service session/token management is on `auth/account_actions.ts`.
 *
 * `/login` closes the connections of the sessions its cap evicts, `/logout`
 * those of the session it ends, and `/password` the account's, each once its
 * revocation has committed: `/logout` through the route transaction's
 * post-commit queue (`queue_connection_close`), `/login` and `/password` —
 * which open their own transaction around just their writes — straight after it
 * commits (`close_connections_after_commit`, which logs a failing close rather
 * than failing the committed request), so a later throw can't drop a close a
 * committed revocation owes. All three close also when the commit step itself
 * fails (`TransactionCommitError`), then answer the 500. All on
 * `deps.connection_closer`. Each success audit row is written last in the
 * transaction of the change it reports, so a refused row rolls the change back
 * and closes nothing.
 *
 * @param deps - capabilities (keyring, password, log, audit, connection_closer)
 * @param options - per-factory configuration (session_cookie_name, login_ip_rate_limiter, login_account_rate_limiter, login_success_rate_limiter, bootstrap_status)
 * @returns route specs (not yet applied to Hono)
 * @throws Error when `max_sessions` is neither `null` nor a positive safe integer
 */
export const create_account_route_specs = (
	deps: RouteFactoryDeps,
	options: AccountRouteOptions
): Array<RouteSpec> => {
	const { keyring, password, connection_closer } = deps;
	const {
		session_cookie_name,
		login_ip_rate_limiter,
		login_account_rate_limiter,
		login_success_rate_limiter,
		max_sessions = DEFAULT_MAX_SESSIONS,
		login_fail_floor_ms = DEFAULT_LOGIN_FAIL_FLOOR_MS,
		login_fail_jitter_ms = DEFAULT_LOGIN_FAIL_JITTER_MS,
		bootstrap_status
	} = options;
	if (max_sessions !== null && (!Number.isSafeInteger(max_sessions) || max_sessions < 1)) {
		throw new Error(
			`create_account_route_specs: max_sessions must be null or a positive safe integer, got ${max_sessions}`
		);
	}
	warn_if_fail_floor_disabled('login', login_fail_floor_ms, deps.log);

	const [login_shape, logout_shape, password_shape] = create_account_route_shapes({
		login_account_rate_limited: login_account_rate_limiter !== null
	});

	return [
		// `/status` is bundled into the account family (relative path, prefixed
		// to `/api/account/status` by the caller) so every account surface serves
		// it — matching the Rust `account_router`. The standalone
		// `create_account_status_route_spec` stays the building block.
		create_account_status_route_spec({ bootstrap_status }),
		attach_route_handler(login_shape, async (route) => {
			// Per-IP rate limit (before any DB/password work). Reserved, not
			// checked: the attempt counts against the cap from here until it
			// settles, so a concurrent burst can't all pass before any of it
			// records. A key at its cap only because of attempts in flight
			// waits briefly for a slot (`RESERVATION_WAIT_MAX_MS`) rather than
			// refusing a burst of correct logins outright. Order: IP, then the
			// lookup, then the account (its key is the looked-up id). A wait on
			// the account bucket keeps the IP slot: it belongs to the same
			// address, the wait is bounded, and giving it up would let that
			// address exceed its cap meanwhile. The `finally` releases whatever
			// no branch recorded.
			// keyed by the address's rate-limit key (an IPv6 client's /64)
			const ip_key = login_ip_rate_limiter ? rate_limit_ip_key(route.client_ip) : null;
			const ip_reserved = await reserve_optional(login_ip_rate_limiter, ip_key, {
				signal: route.signal
			});
			if (!ip_reserved.ok) {
				return route_fail(REST_RATE_LIMIT_EXCEEDED, { retry_after: ip_reserved.retry_after });
			}
			let account_reservation: RateLimitReservation | null = null;
			let success_reservation: RateLimitReservation | null = null;
			try {
				// `UsernameProvided` canonicalizes via `.trim().toLowerCase()` at
				// parse time — the validated value lands canonical in
				// `route.input`, so the per-account rate-limit key,
				// DB lookup, and audit metadata see one form. See
				// `primitive_schemas.ts` for the schema-layer canonicalization.
				const { username, password: pw } = route.input;

				// DB lookup first so we can key the per-account rate limit by a canonical value
				// (account.id) rather than the submitted identifier. Otherwise an attacker could
				// alternate between username and email to double the per-account bucket.
				const account = await query_account_by_username_or_email(route, username);
				const account_rate_key = account
					? login_account_rate_key(account.id)
					: login_name_rate_key(username);

				// Per-account rate limit (after DB lookup so the key is canonical)
				const account_reserved = await reserve_optional(
					login_account_rate_limiter,
					account_rate_key,
					{ signal: route.signal }
				);
				if (!account_reserved.ok) {
					return route_fail(REST_RATE_LIMIT_EXCEEDED, {
						retry_after: account_reserved.retry_after
					});
				}
				account_reservation = account_reserved.reservation;

				// Per-account success budget, keyed by the resolved account's id —
				// an unknown username has no account to mint for, so it reserves
				// nothing. Reserved before the verify, so a full bucket refuses a
				// right password too and a burst can't all mint before any of it
				// records; recorded only once a session is minted, and released by
				// the `finally` on every other path, so a wrong password never
				// charges it. Its refusal is the plain 429: no fail floor, no audit
				// row.
				const success_reserved = await reserve_optional(
					login_success_rate_limiter,
					account ? account.id : null,
					{ signal: route.signal }
				);
				if (!success_reserved.ok) {
					return route_fail(REST_RATE_LIMIT_EXCEEDED, {
						retry_after: success_reserved.retry_after
					});
				}
				success_reservation = success_reserved.reservation;

				// Start the minimum-delay timer concurrently with failure work.
				// Observed response time is max(work, delay) so all 401 paths
				// (found-wrong-pw, not-found) return in similar time.
				const delay = start_fail_floor(login_fail_floor_ms, login_fail_jitter_ms);

				if (!account) {
					// enumeration prevention: verify_dummy equalizes Argon2id timing;
					// the fail floor equalizes every other path difference.
					await password.verify_dummy(pw);
					ip_reserved.reservation.record();
					account_reservation?.record();
					await deps.audit.emit(route, {
						event_type: 'login',
						outcome: 'failure',
						ip: route.client_ip,
						metadata: { username }
					});
					await delay;
					return route_fail(REST_INVALID_CREDENTIALS);
				}

				const valid = await password.verify_password(pw, account.password_hash);

				// The session INSERT, the cap eviction, and the `login` success
				// row are the route's writes, and only atomic together: one
				// transaction around just them (the route is `transaction: false`,
				// so the reservation waits above and the Argon2 verify held no
				// connection). Twin of the Rust login's `mint_login_session`. It
				// first locks the account row as the verify read it — live, the
				// verified hash — so a password change or a delete that committed
				// since mints nothing, and one still to commit waits and then
				// revokes this session (`query_account_lock_verified`). The
				// cookie line is formatted inside it, so a value the formatter
				// refuses rolls the session back, and rides the success, which is
				// answered only once the commit has landed. The audit row is
				// written last, so a refused row mints no session.
				// the hashes the cap evicted, read once the eviction ran — what a
				// failed commit step still closes
				let evicting: Array<string> = [];
				const minted = valid
					? await transaction_with_post_commit_rollback(route, async (tx_ctx) => {
							if (!(await query_account_lock_verified(tx_ctx, account.id, account.password_hash))) {
								return null;
							}
							const session = await create_capped_session({
								deps: tx_ctx,
								account_id: account.id,
								max_sessions
							});
							evicting = session.evicted;
							const set_cookie = await sign_session_cookie(
								keyring,
								session.token,
								session_cookie_name
							);
							await deps.audit.emit(tx_ctx, {
								event_type: 'login',
								account_id: account.id,
								ip: route.client_ip
							});
							return { evicted: session.evicted, set_cookie };
						}).catch((err: unknown) => {
							// A commit step that fails may still have landed the
							// eviction, so the evicted sessions' connections close
							// before the 500, as `/password` and `/logout` close theirs.
							// Twin of the Rust login's commit-failed arm.
							if (is_transaction_commit_error(err) && evicting.length > 0) {
								deps.log.warn(
									`commit failed: closing the revocation's connections anyway: POST ${new URL(route.request.url).pathname}`
								);
								for (const session_hash of evicting) {
									close_connections_after_commit(
										connection_closer,
										{ kind: 'session', session_hash },
										deps.log
									);
								}
							}
							throw err;
						})
					: null;

				// A wrong password, and a right one whose account changed under
				// it, are one refusal: the same answer, charge, and audit row, so
				// the caller can't learn the password was right a moment ago.
				if (!minted) {
					ip_reserved.reservation.record();
					account_reservation?.record();
					// nothing was minted: give the success slot back before the
					// fail floor's wait, as the Rust login does (the `finally`
					// release is then a no-op)
					success_reservation?.release();
					await deps.audit.emit(route, {
						event_type: 'login',
						outcome: 'failure',
						account_id: account.id,
						ip: route.client_ip,
						metadata: { username }
					});
					await delay;
					return route_fail(REST_INVALID_CREDENTIALS);
				}
				const { evicted, set_cookie } = minted;

				// Successful login — clear the account-grain failure history only.
				// The IP aggregate is deliberately left standing: it is the
				// distributed-spray backstop, so a success on one account must not
				// refund the budget shared by every other account reachable from
				// that address. See `RateLimiter.reset`. A success records nothing
				// on the failure buckets: both reservations are released. It
				// records its slot in the success bucket, which nothing resets.
				ip_reserved.reservation.release();
				account_reservation?.release();
				success_reservation?.record();
				if (login_account_rate_limiter) login_account_rate_limiter.reset(account_rate_key);
				// The sessions the cap evicted are gone from the table, but not
				// from the connections they opened — a WebSocket keeps the
				// authority it resolved at upgrade, and an SSE stream never
				// rechecks. Close them now the eviction has committed — inline, not
				// queued: with no route transaction, a throw later in the handler
				// would drop a queued close while the eviction stands. No audit
				// row of their own: there is no eviction event, and the `login`
				// row records the cause.
				for (const session_hash of evicted) {
					close_connections_after_commit(
						connection_closer,
						{ kind: 'session', session_hash },
						deps.log
					);
				}
				return route_ok({ ok: true }, { set_cookie: [set_cookie] });
			} finally {
				ip_reserved.reservation.release();
				account_reservation?.release();
				success_reservation?.release();
			}
		}),
		attach_route_handler(logout_shape, async (route) => {
			const ctx = route.auth;
			// the shape admits only a session credential, so this is its hash
			// (the Rust `account_logout` reads the same value)
			const session_hash = resolved_auth_session_hash(route.credential);
			if (session_hash === null) {
				// a 500 with nothing changed, as the Rust handler answers
				throw new Error('logout: the session gate admitted a caller with no session hash');
			}
			await query_session_revoke_by_hash_unscoped(route, session_hash);
			// Close the live connections of the session this logout ends, once
			// the revoke has committed — queued, so it never runs before the
			// commit or on rollback, and it does not depend on the audit row below
			// (written in the route transaction, so it commits with the revoke).
			// Only that session's: logout ends one credential, and the account's
			// other sessions, its API tokens and the daemon token stay valid, so
			// their connections stay open. The audit listeners repeat the same
			// close on the announced `logout` row, which names the session;
			// closing is idempotent. The Rust `account_logout` closes the same.
			queue_connection_close(route, connection_closer, { kind: 'session', session_hash });
			// Account-grain operation — no `actor_id` (which actor was
			// resolved per-request is incidental to "this account ended
			// its session"). Mirrors `login`. `session_id` names the ended
			// session, as a `session_revoke` row does — what the revocation
			// guard closes by.
			await deps.audit.emit(route, {
				event_type: 'logout',
				account_id: ctx.account.id,
				ip: route.client_ip,
				metadata: { session_id: session_hash }
			});
			// the clear rides the success, answered once the revoke and this
			// row have committed — a rollback clears nothing
			return route_ok(
				{ ok: true, username: ctx.account.username },
				{ set_cookie: [format_session_clear_cookie(session_cookie_name)] }
			);
		}),
		attach_route_handler(password_shape, async (route) => {
			// Per-IP rate limit (before argon2 work). Reserved, not checked:
			// the attempt counts against the shared login limiters from here
			// until it settles, so a concurrent burst of guesses at
			// `current_password` can't all pass before any of it records. The
			// `finally` releases whatever no branch recorded.
			// keyed by the address's rate-limit key (an IPv6 client's /64)
			const ip_key = login_ip_rate_limiter ? rate_limit_ip_key(route.client_ip) : null;
			const ip_reserved = await reserve_optional(login_ip_rate_limiter, ip_key, {
				signal: route.signal
			});
			if (!ip_reserved.ok) {
				return route_fail(REST_RATE_LIMIT_EXCEEDED, { retry_after: ip_reserved.retry_after });
			}
			let account_reservation: RateLimitReservation | null = null;
			try {
				const ctx = route.auth;
				const { current_password, new_password } = route.input;
				// Defense in depth — see `docs/security.md` §Credential-channel gating.
				const credential_type = route.credential?.credential_type;

				// per-account rate limit (after context resolution, before argon2 work),
				// in a key space apart from login's, so failed logins against the
				// username don't block its owner here
				const account_reserved = await reserve_optional(
					login_account_rate_limiter,
					password_change_rate_key(ctx.account.id),
					{ signal: route.signal }
				);
				if (!account_reserved.ok) {
					return route_fail(REST_RATE_LIMIT_EXCEEDED, {
						retry_after: account_reserved.retry_after
					});
				}
				account_reservation = account_reserved.reservation;

				// Lost to a concurrent change, a delete or a purge: the caller's
				// `current_password` may have been right when the request was
				// authorized, so the row says so rather than "user typoed".
				// Sessions and tokens were already revoked by the winner; no
				// cookie clear here either.
				const lost_race = async () => {
					ip_reserved.reservation.record();
					account_reservation?.record();
					await deps.audit.emit(route, {
						event_type: 'password_change',
						outcome: 'failure',
						account_id: ctx.account.id,
						ip: route.client_ip,
						metadata: { reason: 'concurrent_change', credential_type }
					});
					return route_fail(REST_INVALID_CREDENTIALS);
				};

				// the shape admits only a session credential, so this is its hash
				// (the Rust `account_password` reads the same value)
				const change_session_hash = resolved_auth_session_hash(route.credential);
				if (change_session_hash === null) {
					// a 500 with nothing changed, as the Rust handler answers
					throw new Error('password: the session gate admitted a caller with no session hash');
				}
				// The hash to verify against, read through the session that
				// authorized the request: a change committed since the credential
				// leg revoked it, so a dead session has no hash to verify — the
				// race was lost before the verify — and a live one names the hash
				// the session was resolved under, never a later change's. Twin of
				// the Rust spine's read at the same step.
				const verified_hash = await query_session_live_password_hash(
					route,
					change_session_hash,
					ctx.account.id
				);
				if (verified_hash === undefined) return await lost_race();

				const valid = await password.verify_password(current_password, verified_hash);
				if (!valid) {
					ip_reserved.reservation.record();
					account_reservation?.record();
					await deps.audit.emit(route, {
						event_type: 'password_change',
						outcome: 'failure',
						account_id: ctx.account.id,
						ip: route.client_ip,
						metadata: { credential_type }
					});
					return route_fail(REST_INVALID_CREDENTIALS);
				}

				// Verify succeeded — do the throw-y operations FIRST so a fault
				// (Argon2 OOM, native binding error, DB outage on the UPDATE)
				// can't wipe the rate-limit history of a caller observing 500s.
				// Resets happen below, after both calls have settled.
				const new_hash = await password.hash_password(new_password);
				// Conditional UPDATE keyed on the verified hash: closes the
				// verify-write race with a concurrent password change that
				// commits after the hash was read. Account-grain
				// operation — `updated_by` stays null (the per-request actor is
				// incidental; password is account-level state).
				//
				// The UPDATE, the two revocations, and the `password_change`
				// success row are the route's writes, and commit together or not
				// at all: one transaction around just them (the route is
				// `transaction: false`, so the reservation waits above and the
				// Argon2 verify and hash held no connection). Twin of the Rust
				// spine's `change_password`. The audit row is written last, so a
				// refused row changes no password and revokes nothing. `null` when
				// the account or the session died since the hash read, or the
				// UPDATE matched nothing — a concurrent change committed first.
				const change = await transaction_with_post_commit_rollback(route, async (tx_ctx) => {
					// The account row first, then the session again under it. The
					// session died between the hash read and here when a delete
					// (an undelete since makes the row live again, with the
					// verified hash) or a logout or a session revoke committed —
					// before the lock was granted, so this read sees it. A change
					// by a revoked session would otherwise land. A logout or a
					// session revoke takes no account row: one after this read
					// meets the revoke-all at the session row, which ends that
					// session with the rest. The same pair the token mint takes.
					if (
						!(await query_account_lock_live(tx_ctx, ctx.account.id)) ||
						!(await query_session_is_live(tx_ctx, change_session_hash, ctx.account.id))
					) {
						return null;
					}
					const updated = await query_update_account_password(
						tx_ctx,
						ctx.account.id,
						new_hash,
						null,
						verified_hash
					);
					if (!updated) return null;
					// revoke all sessions and API tokens (force re-auth everywhere)
					const sessions_revoked = await query_session_revoke_all_for_account(
						tx_ctx,
						ctx.account.id
					);
					const tokens_revoked = await query_revoke_all_api_tokens_for_account(
						tx_ctx,
						ctx.account.id
					);
					// Account-grain operation — no `actor_id`. The password is
					// account-level state; which per-request actor was resolved
					// has no semantic bearing on "this account changed its
					// password". Mirrors `login`/`logout`.
					await deps.audit.emit(tx_ctx, {
						event_type: 'password_change',
						account_id: ctx.account.id,
						ip: route.client_ip,
						metadata: { sessions_revoked, tokens_revoked, credential_type }
					});
					return { sessions_revoked, tokens_revoked };
				}).catch((err: unknown) => {
					// A commit step that fails may still have landed the change, so
					// the account's connections close before the 500: the revocation
					// is the one effect that runs anyway. Twin of the Rust spine's
					// `change_password` commit-failed arm.
					if (is_transaction_commit_error(err)) {
						deps.log.warn(
							`commit failed: closing the revocation's connections anyway: POST ${new URL(route.request.url).pathname}`
						);
						close_connections_after_commit(
							connection_closer,
							{ kind: 'account', account_id: ctx.account.id },
							deps.log
						);
					}
					throw err;
				});

				// Verify-success contract — the caller proved knowledge, so wipe
				// their account-grain failure history. The race-loser branch below
				// re-records one on top of the wiped slate so net cost stays 1 on
				// that bucket. Deferring from "after verify" to "after UPDATE
				// settled" is what closes the S1 bypass — a throw between reset
				// and the UPDATE could have wiped an attacker's budget.
				//
				// The IP aggregate is deliberately not cleared: it is the same
				// instance login uses, so refunding it here reopens the spray path
				// through a route that only needs the caller's *own* password. Its
				// record on the race-loser branch below therefore accumulates
				// rather than netting out, which is the intent.
				if (login_account_rate_limiter) {
					login_account_rate_limiter.reset(password_change_rate_key(ctx.account.id));
				}

				// A concurrent password change committed after the hash was read —
				// our `current_password` was correct then, but the row's
				// `password_hash` no longer matches — or a delete or a purge did,
				// and the row is a tombstone or gone.
				if (!change) return await lost_race();

				const { sessions_revoked, tokens_revoked } = change;

				// Close every live connection of this account now the password
				// update, the revoke-all cascade, and its audit row have committed
				// — inline, not queued: with no route transaction, a throw later in
				// the handler would drop a queued close while the revocation
				// stands. The audit listeners repeat it on the announced
				// `password_change` row.
				close_connections_after_commit(
					connection_closer,
					{ kind: 'account', account_id: ctx.account.id },
					deps.log
				);
				return route_ok(
					{ ok: true, sessions_revoked, tokens_revoked },
					{ set_cookie: [format_session_clear_cookie(session_cookie_name)] }
				);
			} finally {
				ip_reserved.reservation.release();
				account_reservation?.release();
			}
		})
	];
};
