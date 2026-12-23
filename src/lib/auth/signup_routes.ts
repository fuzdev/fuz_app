/**
 * The `POST /signup` route, which creates an account and signs it in.
 *
 * It needs a matching unclaimed invite unless the `open_signup` app setting is on. The
 * setting is read from the database on each request, and an open one again inside the
 * transaction, so a switch to invite-only made while a signup waits on its hash governs
 * that signup.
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
 * Default time in milliseconds, before jitter, that a signup denial (403 or 409) takes at
 * least.
 *
 * The two denials do different transaction work, which response time could tell apart as a
 * username-enumeration oracle (`auth/fail_floor.ts`). So the floor has to exceed what
 * either normally takes, the Argon2 hash included.
 */
export const DEFAULT_SIGNUP_FAIL_FLOOR_MS = 250;

/** Default jitter in milliseconds, uniform on either side of the floor (`start_fail_floor` has why). */
export const DEFAULT_SIGNUP_FAIL_JITTER_MS = 25;

export interface SignupRouteOptions extends AuthSessionRouteOptions {
	/**
	 * Rate limiter for signup attempts, keyed by client IP (`rate_limit_ip_key`), `null` to
	 * disable. Pass an instance of its own, not login's: where signup is open, any
	 * unauthenticated caller can spend this budget, which must not cost anyone their login
	 * attempts.
	 *
	 * Charged by each 403 and 409 and each successful open signup. A success on an invite is
	 * free, since it spends the invite. No success refunds it (`RateLimiter.reset`). Twin of
	 * the Rust spine's `signup_ip_rate_limiter`.
	 */
	signup_ip_rate_limiter: RateLimiter | null;
	/**
	 * Rate limiter for signup attempts, keyed by the submitted username in lowercase, `null`
	 * to disable. Charged by each 403 and 409, and cleared by a success.
	 */
	signup_account_rate_limiter: RateLimiter | null;
	/**
	 * The time in milliseconds, before jitter, that a denial (403 or 409) takes at least. A
	 * 429 is not floored. `0` or less disables the floor, for tests, and prints a warning
	 * (`warn_if_fail_floor_disabled`).
	 *
	 * @default DEFAULT_SIGNUP_FAIL_FLOOR_MS
	 */
	signup_fail_floor_ms?: number;
	/**
	 * Jitter in milliseconds, uniform on either side of the floor. `0` or less keeps the floor
	 * exact.
	 *
	 * @default DEFAULT_SIGNUP_FAIL_JITTER_MS
	 */
	signup_fail_jitter_ms?: number;
}

/**
 * Create the `POST /signup` route spec, as a list of one.
 *
 * Audits every success, 403, and 409, and an unexpected failure as `internal_error`. A 429
 * writes no row, nor does a 503 from the hash or from the settings read before it.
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
				// Per-IP rate limit, before any work. Reserved, not checked: the attempt
				// counts against the cap until it settles below, so a concurrent burst
				// can't all pass before any of it records, and the Argon2 hash is bounded
				// with it. The `finally` releases whatever no branch recorded.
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

					// Read the open-signup setting from the database on every request, so
					// several server processes never serve a stale value. Its cost, and the
					// hash's below, are bounded per address by the reservation above. What
					// escapes is an invite-gated success (which spends an invite) and a 5xx.
					// Requests with no resolved client IP share one bucket.
					//
					// A failure before the transaction (the settings load, the hash,
					// the `BEGIN`) leaves the `internal_error` row Rust's
					// pre-transaction failures write, except a 503 from the load or
					// the hash (the catch below). The row has no `invite_id` (no find
					// has run) and no `open_signup` (the load may be what failed). 5xx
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

						// Started before the hash and awaited after the transaction, so a denial
						// takes `max(work, delay)`, and after the rate limits, so a 429 stays fast.
						delay = start_fail_floor(signup_fail_floor_ms, signup_fail_jitter_ms);

						// before the transaction, so no connection is held across the hash
						password_hash = await password.hash_password(pw);
					} catch (e: unknown) {
						// a hash refused at admission is load, not a fault: no row, as login and
						// the password change write none
						// TODO: a settings load that finds the database unavailable (a failed
						// checkout, a timeout) writes none either, where the Rust spine's does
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
							// Find and claim in one transaction, so the row lock makes them atomic.
							// A concurrent signup whose oldest match is the same invite waits here,
							// then gets the next invite that matches it, or none.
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
						// Unclassified failure: a session create error, a DB outage, or a failed
						// commit, whose writes may have landed. The attempt still leaves a failure
						// row. A 5xx is not floored: it doesn't tell a caller which denial it met.
						await (tx_began ? emit_failure_audit('internal_error') : emit_pre_tx_failure_audit());
						throw e;
					}

					// the account bucket only: the IP budget stands (`signup_ip_rate_limiter`)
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

/** Thrown inside the signup transaction to roll it back when no invite matches. */
class NoMatchingInviteError extends Error {}
