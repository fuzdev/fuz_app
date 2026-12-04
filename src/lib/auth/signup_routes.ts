/**
 * Signup route spec for account creation.
 *
 * Public endpoint that creates an account. When `open_signup` is disabled
 * (default), a matching unclaimed invite is required. When enabled, anyone
 * can sign up without an invite. An open read is read again inside the
 * transaction, so a switch to invite-only made while a signup waits on its
 * hash governs that signup: it needs an invite. Follows the
 * `auth/bootstrap_routes.ts` pattern.
 *
 * @module
 */

import type { Account, Actor } from './account_schema.ts';

import { query_create_account_with_actor } from './account_queries.ts';
import { create_capped_session } from './session_queries.ts';
import { sign_session_cookie } from './session_cookie.ts';
import { query_app_settings_load } from './app_settings_queries.ts';
import {
	query_invite_find_unclaimed_match_for_update,
	query_invite_claim_unscoped
} from './invite_queries.ts';
import type { Invite } from './invite_schema.ts';
import { create_signup_route_shape } from './signup_route_schema.ts';
import { attach_route_handler, type RouteSpec } from '../http/route_spec.ts';
import { route_fail, route_ok } from '../http/route_result.ts';
import { transaction_with_post_commit_rollback } from '../http/pending_effects.ts';
import { rate_limit_ip_key } from '../http/ip_canonical.ts';
import { reserve_optional, type RateLimiter, type RateLimitReservation } from '../rate_limiter.ts';
import type { RouteFactoryDeps } from './deps.ts';
import {
	REST_NO_MATCHING_INVITE,
	REST_RATE_LIMIT_EXCEEDED,
	REST_SIGNUP_CONFLICT
} from '../http/error_schemas.ts';
import { is_pg_unique_violation } from '../db/pg_error.ts';
import { is_service_unavailable_error } from '../http/service_unavailable.ts';
import type { AuthSessionRouteOptions } from './account_routes.ts';
import { start_fail_floor, warn_if_fail_floor_disabled } from './fail_floor.ts';

/**
 * Default minimum wall-clock time (ms) for a signup denial (403 / 409) response.
 *
 * Parallel to login's `DEFAULT_LOGIN_FAIL_FLOOR_MS`. Every attempt pays the
 * Argon2 hash before the transaction, but `ERROR_NO_MATCHING_INVITE` and
 * `ERROR_SIGNUP_CONFLICT` do different transaction work, which response time
 * could tell apart as a username-enumeration oracle without a floor. Picked
 * to exceed the p99 of every denial code path (Argon2id dominates at
 * ~100ms, plus DB + overhead). 429 stays fast by design (same precedent
 * as login) so rate-limit DoS handling stays cheap.
 */
export const DEFAULT_SIGNUP_FAIL_FLOOR_MS = 250;

/**
 * Default uniform jitter window (±ms) layered on the floor.
 *
 * Random jitter prevents a stable clamp point from leaking whenever a
 * path occasionally exceeds the floor. `Math.random` is sufficient —
 * we only need unpredictability of the exact delay, not cryptographic
 * guarantees.
 */
export const DEFAULT_SIGNUP_FAIL_JITTER_MS = 25;

/**
 * Per-factory configuration for signup route specs.
 */
export interface SignupRouteOptions extends AuthSessionRouteOptions {
	/**
	 * Rate limiter for signup attempts, keyed by client IP. Pass `null` to
	 * disable. Its own instance, not login's: signup failures bound username
	 * *enumeration* (the 403/409 split), not credential guessing, and an
	 * open-signup deployment lets any unauthenticated caller spend this budget
	 * — which must not cost anyone their login attempts. Charged by every
	 * classified failure and by every successful open signup (an invite-gated
	 * success spends an invite instead); never refunded on success (see
	 * `RateLimiter.reset`). Mirrors the Rust spine's `signup_ip_rate_limiter`.
	 */
	signup_ip_rate_limiter: RateLimiter | null;
	/** Rate limiter for signup attempts, keyed by submitted username. Pass `null` to disable. */
	signup_account_rate_limiter: RateLimiter | null;
	/**
	 * Minimum wall-clock time (ms) for signup denial responses (403 / 409).
	 * Set to `0` or a negative number to disable (e.g., in tests) — announced
	 * once on stderr (`SIGNUP_FAIL_FLOOR_DISABLED_BANNER`). Default
	 * `DEFAULT_SIGNUP_FAIL_FLOOR_MS`. 429 responses are not floored.
	 */
	signup_fail_floor_ms?: number;
	/**
	 * Uniform jitter window (±ms) layered on the floor. Set to `0` to
	 * disable jitter while keeping the floor. Default
	 * `DEFAULT_SIGNUP_FAIL_JITTER_MS`.
	 */
	signup_fail_jitter_ms?: number;
}
// `create_signup_route_specs` attaches the live handler to the shape
// below.

/**
 * Create signup route specs for account creation.
 *
 * @param deps - stateless capabilities
 * @param options - per-factory configuration
 * @returns route specs (not yet applied to Hono)
 */
export const create_signup_route_specs = (
	deps: RouteFactoryDeps,
	options: SignupRouteOptions
): Array<RouteSpec> => {
	const { keyring, password } = deps;
	const {
		session_cookie_name,
		signup_ip_rate_limiter,
		signup_account_rate_limiter,
		signup_fail_floor_ms = DEFAULT_SIGNUP_FAIL_FLOOR_MS,
		signup_fail_jitter_ms = DEFAULT_SIGNUP_FAIL_JITTER_MS
	} = options;
	warn_if_fail_floor_disabled('signup', signup_fail_floor_ms, deps.log);

	return [
		attach_route_handler(
			create_signup_route_shape({
				signup_account_rate_limited: signup_account_rate_limiter !== null
			}),
			async (route) => {
				// Per-IP rate limit (before any work). 429 stays fast. Reserved,
				// not checked: the attempt counts against the cap until it settles
				// below, so a concurrent burst can't all pass before any of it
				// records — and the Argon2 hash every attempt pays is bounded with
				// it. The `finally` releases whatever no branch recorded.
				// keyed by the address's rate-limit key (an IPv6 client's /64)
				const ip_key = signup_ip_rate_limiter ? rate_limit_ip_key(route.client_ip) : null;
				const ip_reserved = await reserve_optional(signup_ip_rate_limiter, ip_key, {
					signal: route.signal
				});
				if (!ip_reserved.ok) {
					return route_fail(REST_RATE_LIMIT_EXCEEDED, { retry_after: ip_reserved.retry_after });
				}
				let account_reservation: RateLimitReservation | null = null;
				try {
					const { username, password: pw, email } = route.input;

					// Per-account rate limit (after input parsing, before DB work).
					// 429 stays fast — same precedent as login.
					const account_key = username.toLowerCase();
					const account_reserved = await reserve_optional(
						signup_account_rate_limiter,
						account_key,
						{ signal: route.signal }
					);
					if (!account_reserved.ok) {
						return route_fail(REST_RATE_LIMIT_EXCEEDED, {
							retry_after: account_reserved.retry_after
						});
					}
					account_reservation = account_reserved.reservation;

					// Load the open-signup toggle fresh from the DB on every
					// request — the authoritative source, so multiple server
					// processes never serve a stale in-memory value. Its cost, and
					// the hash below, are bounded per address by the per-IP
					// reservation above: every classified failure and every
					// successful open signup records it. What escapes is an
					// invite-gated success (which spends an invite), a 5xx, and a
					// request with no resolved client IP. The per-account limiter
					// bounds retries of one username only.
					//
					// A failure before the transaction (the settings load, the hash,
					// the `BEGIN`) leaves the `internal_error` row Rust's
					// pre-transaction failures write: no `invite_id` (no find has
					// run) and no `open_signup` (the load may be what failed). 5xx
					// is not floored. Both failure-row helpers log an emit that
					// throws rather than throwing, so the answer is always the
					// original error or refusal, never the emit's.
					const log_failure_audit_error = (err: unknown): void => {
						deps.log.error('signup: the failure audit emit threw:', err);
					};
					const emit_pre_tx_failure_audit = async (): Promise<void> => {
						try {
							await deps.audit.emit(route, {
								event_type: 'signup',
								outcome: 'failure',
								ip: route.client_ip,
								metadata: {
									username,
									reason: 'internal_error',
									...(email != null && { email })
								}
							});
						} catch (err) {
							log_failure_audit_error(err);
						}
					};
					let open_signup: boolean;
					let password_hash: string;
					let delay: Promise<void>;
					try {
						({ open_signup } = await query_app_settings_load(route));

						// Start the denial-time floor concurrently with failure work.
						// Observed response time for 403 / 409 is `max(work, delay)`
						// so `no_match` (the invite find returns nothing) and
						// `signup_conflict` (the insert fails), which do different
						// transaction work, converge — closes the username-enumeration
						// timing oracle. The same `start_fail_floor` as login. Started
						// after rate-limit checks so 429 stays fast.
						delay = start_fail_floor(signup_fail_floor_ms, signup_fail_jitter_ms);

						// Hash before the transaction so the connection isn't held
						// across the ~100ms Argon2id. Paid on every attempt that gets
						// here — bounded as described above.
						password_hash = await password.hash_password(pw);
					} catch (e: unknown) {
						// a hash refused at admission is load, not a fault: no row, as
						// login and the password change write none
						if (!is_service_unavailable_error(e)) await emit_pre_tx_failure_audit();
						throw e;
					}

					// `invite` is assigned inside the tx by the FOR UPDATE find;
					// captured at the outer scope so the failure-audit catch
					// branch can still reference `invite.id` after the tx rolls
					// back on PG unique violation.
					let invite: Invite | undefined;

					const emit_failure_audit = async (
						reason: 'no_match' | 'signup_conflict' | 'internal_error'
					): Promise<void> => {
						try {
							await deps.audit.emit(route, {
								event_type: 'signup',
								outcome: 'failure',
								ip: route.client_ip,
								metadata: {
									username,
									reason,
									...(invite && { invite_id: invite.id }),
									...(email != null && { email }),
									...(open_signup && { open_signup: true })
								}
							});
						} catch (err) {
							log_failure_audit_error(err);
						}
					};

					let result: { account: Account; actor: Actor; set_cookie: string };
					// whether the transaction began: a failure before it (the
					// `BEGIN` itself, a pool checkout) is a pre-transaction failure,
					// whose row carries no `open_signup`, as on the Rust spine
					let tx_began = false;
					try {
						result = await transaction_with_post_commit_rollback(route, async (tx_ctx) => {
							tx_began = true;
							// The settings were read before the hash, which can wait
							// on an Argon2 permit: a switch to invite-only committed
							// since then governs this signup, so an open read is read
							// again here, and a closed answer takes the invite path.
							if (open_signup) {
								({ open_signup } = await query_app_settings_load(tx_ctx));
							}
							// Find + claim run inside the same transaction so the
							// row lock makes them atomic. Concurrent signups for
							// the same (username, email) tuple block on the lock
							// and observe the post-commit state on retry — the
							// loser's `find_for_update` returns no row (winner
							// flipped `claimed_at`) and falls through to
							// `ERROR_NO_MATCHING_INVITE`. No race window.
							if (!open_signup) {
								invite = await query_invite_find_unclaimed_match_for_update(
									tx_ctx,
									email ?? null,
									username
								);
								if (!invite) {
									throw new NoMatchingInviteError();
								}
							}

							const { account, actor } = await query_create_account_with_actor(tx_ctx, {
								username,
								password_hash,
								email
							});

							if (invite) {
								// FOR UPDATE held the row for the duration of the
								// tx, so no concurrent claim could flip `claimed_at`
								// between the find and this UPDATE. A miss means
								// that invariant broke — refuse loudly (the throw
								// rolls the account back) rather than mint an
								// account no invite admitted.
								const claimed = await query_invite_claim_unscoped(tx_ctx, invite.id, account.id);
								if (!claimed) {
									throw new Error(
										`invite ${invite.id} was already claimed despite the FOR UPDATE lock`
									);
								}
							}

							// the cookie line is formatted here, so a refused value rolls
							// the account back, and rides the success, answered only
							// once the commit has landed
							const session = await create_capped_session({
								deps: tx_ctx,
								account_id: account.id
							});
							const set_cookie = await sign_session_cookie(
								keyring,
								session.token,
								session_cookie_name
							);

							// the success row, last: a refused row rolls the account back
							// and answers through the `internal_error` catch below
							await deps.audit.emit(tx_ctx, {
								event_type: 'signup',
								actor_id: actor.id,
								account_id: account.id,
								ip: route.client_ip,
								metadata: invite
									? { invite_id: invite.id, username }
									: { open_signup: true, username }
							});

							return { account, actor, set_cookie };
						});
					} catch (e: unknown) {
						if (e instanceof NoMatchingInviteError) {
							ip_reserved.reservation.record();
							account_reservation?.record();
							await emit_failure_audit('no_match');
							await delay;
							return route_fail(REST_NO_MATCHING_INVITE);
						}
						// Unique constraint violation: username or email already exists.
						if (is_pg_unique_violation(e)) {
							ip_reserved.reservation.record();
							account_reservation?.record();
							await emit_failure_audit('signup_conflict');
							await delay;
							return route_fail(REST_SIGNUP_CONFLICT);
						}
						// Unclassified failure (e.g. session create error, Argon2
						// fault on hash, DB outage mid-tx). Tx is rolled back so
						// no account persists, but the *attempt* should leave a
						// forensic trail — emit `outcome: 'failure'` with reason
						// `internal_error` before rethrowing. 5xx responses are
						// not floored: they aren't response-time-controlled
						// enumeration oracles.
						await (tx_began ? emit_failure_audit('internal_error') : emit_pre_tx_failure_audit());
						throw e;
					}

					// Clear the account-grain bucket only — the IP aggregate stands.
					// This is the cheapest version of the spray path `RateLimiter.reset`
					// describes: where login at least costs the attacker a credential,
					// an open-signup deployment let an *unauthenticated* caller zero a
					// shared IP budget by creating throwaway accounts, and the
					// per-account limiter never applies to the attacker's own signups.
					account_reservation?.release();
					if (signup_account_rate_limiter) signup_account_rate_limiter.reset(account_key);
					// A successful *open* signup is charged to the IP bucket like a
					// failure: with no invite to spend, account creation is otherwise
					// unbounded from a single address — throwaway accounts, each one a
					// session and a row. An invite-gated success is bounded by the
					// invites an admin minted, so it records nothing (a class signing up
					// on its invites from one NAT egress would otherwise run the bucket
					// dry); the `finally` releases it.
					if (open_signup) ip_reserved.reservation.record();

					return route_ok(
						{
							ok: true,
							account: { id: result.account.id, username: result.account.username },
							actor: { id: result.actor.id }
						},
						{ set_cookie: [result.set_cookie] }
					);
				} finally {
					ip_reserved.reservation.release();
					account_reservation?.release();
				}
			}
		)
	];
};

/**
 * Thrown inside the signup transaction to signal `ERROR_NO_MATCHING_INVITE`
 * when the FOR UPDATE find returns no row (and `open_signup` is off).
 * Caught by the handler to roll back the tx and emit the failure audit.
 */
class NoMatchingInviteError extends Error {}
