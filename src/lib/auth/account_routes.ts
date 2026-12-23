/**
 * The account's cookie-session REST routes: `GET /status`, `POST /login`, `POST /logout`, and
 * `POST /password`.
 *
 * The `POST` routes set or clear the session cookie, so they are REST. Listing and revoking
 * sessions, and API tokens, are RPC actions (`auth/account_actions.ts`). Signup is
 * `auth/signup_routes.ts`.
 *
 * @module
 */

import { format_session_clear_cookie, sign_session_cookie } from './session_cookie.ts';
import type { RoleGrantSummaryJson } from './account_schema.ts';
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
	query_account_lock_live,
	query_account_summary,
	query_account_with_password_hash,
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
 * The `GET /status` route: the signed-in account, its acting actor, and that actor's active
 * role grants. The actor is `null`, and the grants empty, when none resolves
 * (`AccountStatusOutput`). `create_account_route_specs` includes the route, so don't mount
 * both.
 *
 * An anonymous caller gets a 401, with `bootstrap_available: true` while bootstrap is open,
 * so a frontend learns both from one request. A scope-narrowed API token gets the same
 * answer (`get_public_account`). A signed-in caller whose query doesn't decode gets a 400.
 */
export const create_account_status_route_spec = (options?: AccountStatusOptions): RouteSpec => {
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
			const account_id = get_public_account(route)?.id;
			if (!account_id) return fail_anonymous();
			// The selector goes through the `ActingActor` schema, lowercased; a
			// malformed value is a missing persona — account-only, never a
			// default-actor resolve (as on the Rust spine).
			// A query that doesn't decode is refused here, where it is read —
			// after the anonymous 401, so a caller with no account learns nothing
			// of the query.
			if (!route.query_pairs.ok) return route_fail(REST_INVALID_QUERY_PARAMS);
			const acting_raw = query_first(route.query_pairs.value, 'acting');
			const acting = parse_acting(acting_raw);
			// The account's summary read for the answer, live (`deleted_at IS
			// NULL`), as the Rust twin's is: one deleted or purged since the
			// credential leg is the anonymous caller. The credential's own row is
			// the identity pair alone, never the answer's fields.
			const account = await query_account_summary(route, account_id);
			if (!account) return fail_anonymous();
			const acting_result =
				acting_raw !== undefined && acting === undefined
					? null
					: await resolve_acting_actor(route, account.id, acting);
			if (acting_result?.ok) {
				const ctx = await build_request_context(
					route,
					{ id: account.id, username: account.username },
					acting_result.actor
				);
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
					account,
					actor: { id: ctx.actor.id, name: ctx.actor.name },
					role_grants
				});
			}
			return route_ok({
				account,
				actor: null,
				role_grants: []
			});
		}
	);
};

export interface AccountStatusOptions {
	/**
	 * The route's path, before any prefix.
	 *
	 * @default '/status'
	 */
	path?: string;
	/**
	 * Whether bootstrap is open, read on each request. While `available`, the 401 carries
	 * `bootstrap_available: true`. Omitted, it never does.
	 */
	bootstrap_status?: { available: boolean };
}

/**
 * Default floor of a login's 401, in milliseconds (`start_fail_floor`).
 *
 * Keep it above what a 401 normally takes, the Argon2 verify included. A 401 that outruns
 * the floor answers as soon as its work ends, and that time can tell a known username from
 * an unknown one. Retune it with the Rust `DEFAULT_LOGIN_FAIL_FLOOR_MS`
 * (`fuz_auth/src/account_login.rs`).
 */
export const DEFAULT_LOGIN_FAIL_FLOOR_MS = 250;

/**
 * Default jitter on either side of the login floor, in milliseconds (`start_fail_floor`).
 * Retune it with the Rust `DEFAULT_LOGIN_FAIL_JITTER_MS` (`fuz_auth/src/account_login.rs`).
 */
export const DEFAULT_LOGIN_FAIL_JITTER_MS = 25;

/**
 * The options shared by the route factories that create sessions.
 *
 * A per-IP limiter isn't among them. Each surface names its own, such as
 * `login_ip_rate_limiter`, so failures on one don't spend the budget of another.
 */
export interface AuthSessionRouteOptions {
	session_cookie_name: string;
}

export interface AccountRouteOptions extends AuthSessionRouteOptions {
	/**
	 * Limits failed logins and failed password changes by client IP. `null` disables it.
	 *
	 * A login can guess at any account's password, so no success refunds this bucket
	 * (`RateLimiter.reset`).
	 */
	login_ip_rate_limiter: RateLimiter | null;
	/**
	 * Limits failed logins and failed password changes by account, in separate buckets
	 * (`auth/account_rate_keys.ts`). A success resets the bucket it used. `null` disables it.
	 */
	login_account_rate_limiter: RateLimiter | null;
	/**
	 * Limits successful logins by account id, which bounds the sessions and `login` audit rows
	 * one account's credentials can mint. `null` disables it. Pass
	 * `ctx.login_success_rate_limiter`.
	 *
	 * A full bucket refuses even a right password, with a 429 and no audit row. Only a login
	 * that mints a session is charged, and nothing resets the bucket.
	 */
	login_success_rate_limiter: RateLimiter | null;
	/**
	 * The most sessions an account keeps, a positive safe integer. A login past it evicts the
	 * oldest others. `null` removes the cap.
	 *
	 * @default DEFAULT_MAX_SESSIONS
	 */
	max_sessions?: number | null;
	/**
	 * The least time a login's 401 takes, in milliseconds, give or take the jitter
	 * (`start_fail_floor`). `0` or less disables it, for tests only: that prints
	 * `LOGIN_FAIL_FLOOR_DISABLED_BANNER` to stderr.
	 *
	 * @default DEFAULT_LOGIN_FAIL_FLOOR_MS
	 */
	login_fail_floor_ms?: number;
	/**
	 * The jitter on either side of the floor, in milliseconds. `0` or less adds none.
	 *
	 * @default DEFAULT_LOGIN_FAIL_JITTER_MS
	 */
	login_fail_jitter_ms?: number;
	/**
	 * Whether bootstrap is open, for the 401 of `GET /status`
	 * (`AccountStatusOptions.bootstrap_status`). Pass `ctx.bootstrap_status` itself, not a
	 * copy: the server updates it when bootstrap closes.
	 */
	bootstrap_status?: { available: boolean };
}

/**
 * The account's REST routes: `/status`, `/login`, `/logout`, and `/password`, with relative
 * paths for `prefix_route_specs('/api/account', …)`.
 *
 * A route that ends sessions closes their live connections once that has committed:
 * `/login` those of the sessions its cap evicts, `/logout` those of the session it ends, and
 * `/password` all of the account's. They close too when the commit step itself fails, since
 * it may have landed. The success audit row is written in the same transaction, so when it
 * is refused the change rolls back and nothing closes.
 *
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
			// no branch settled.
			//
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
				// `username` is already canonical (`UsernameProvided`), so the
				// rate-limit key, the lookup, and the audit row see one form.
				const { username, password: pw } = route.input;

				// Started before the account lookup and awaited on each 401, so the
				// lookup, the account and success waits for a slot, and the verify all
				// count toward it: a 401 takes `max(work, delay)` from here, found or
				// not. A 429 never awaits it.
				const delay = start_fail_floor(login_fail_floor_ms, login_fail_jitter_ms);

				// DB lookup first so we can key the per-account rate limit by a canonical value
				// (account.id) rather than the submitted identifier. Otherwise an attacker could
				// alternate between username and email to double the per-account bucket.
				const account = await query_account_with_password_hash(route, username);
				const account_rate_key = account
					? login_account_rate_key(account.id)
					: login_name_rate_key(username);

				// Per-account rate limit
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

				// Per-account success budget (`login_success_rate_limiter`). An
				// unknown username has no account to mint for, so it reserves
				// nothing. Reserved before the verify, so a burst can't all mint
				// before any of it records.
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

				if (!account) {
					// enumeration prevention: verify_dummy equalizes Argon2id timing;
					// the fail floor hides the other path differences, unless the work
					// outruns it (`DEFAULT_LOGIN_FAIL_FLOOR_MS`).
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

				// Successful login: forgive the account's failures only. The IP bucket
				// stands (`login_ip_rate_limiter`), and the success bucket records its
				// slot.
				ip_reserved.reservation.release();
				account_reservation?.release();
				success_reservation?.record();
				if (login_account_rate_limiter) login_account_rate_limiter.reset(account_rate_key);
				// The sessions the cap evicted are gone from the table, but not
				// from the connections they opened — neither a WebSocket nor an
				// SSE stream checks its session again. Close them now the eviction has committed — inline, not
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
			// commit or on rollback. The audit row below is written in the route
			// transaction, so a refused row rolls the revoke back and drops the
			// close.
			// Only that session's: logout ends one credential, and the account's
			// other sessions, its API tokens and the daemon token stay valid, so
			// their connections stay open. The audit listeners repeat the same
			// close on the announced `logout` row, which names the session;
			// closing is idempotent. The Rust `account_logout` closes the same.
			queue_connection_close(route, connection_closer, { kind: 'session', session_hash });
			// Account-grain operation — no `actor_id`, since the route
			// resolves no actor. Mirrors `login`. `session_id` names the ended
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
			// Per-IP rate limit, before the Argon2 work. Reserved, not checked, as
			// in login above.
			//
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
				// for the audit rows, defense in depth behind the session gate — see
				// `docs/security.md` §Credential-channel gating
				const credential_type = route.credential?.credential_type;

				// per-account rate limit (after context resolution, before argon2 work),
				// in a key space apart from login's, so failed logins to the
				// account don't spend its owner's budget here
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

				// The race was lost: since the request was authorized, the password
				// changed, the account was removed, or this session ended.
				// `current_password` may have been right then, so the row says so
				// rather than "user typoed". No cookie clear here either.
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

				const new_hash = await password.hash_password(new_password);
				// Conditional UPDATE keyed on the verified hash: closes the
				// verify-write race with a concurrent password change that
				// commits after the hash was read.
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
					// session can have ended since the hash read, such as by a
					// logout or a session revoke, or by a delete (an undelete
					// since makes the row live again, with the verified hash).
					// This read sees whatever committed before it. A change by an
					// ended session would otherwise land. A logout or a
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
					// Account-grain operation — no `actor_id`, since the route
					// resolves no actor. Mirrors `login`/`logout`.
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

				// `current_password` was right, so its account bucket is forgiven.
				// Only now, since a fault in the hash or the UPDATE must not wipe
				// the history. `lost_race` below then records one on the cleared
				// bucket. The IP bucket stands (`login_ip_rate_limiter`).
				if (login_account_rate_limiter) {
					login_account_rate_limiter.reset(password_change_rate_key(ctx.account.id));
				}

				// `current_password` was right when the hash was read, so this is a
				// lost race, not a wrong password.
				if (!change) return await lost_race();

				const { sessions_revoked, tokens_revoked } = change;

				// Close this account's live connections in this process now the password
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
