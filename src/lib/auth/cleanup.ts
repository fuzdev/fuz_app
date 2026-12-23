/**
 * Periodic auth cleanup: deletes expired sessions and closes their connections,
 * audits expired role_grant offers, and deletes audit rows past their retention.
 *
 * `run_auth_cleanup` is one pass, and `start_auth_cleanup` schedules it, which
 * `create_app_server` does for its `auth_cleanup` option. Each sweep is exported too,
 * for a consumer that wants its own cadence or error isolation. Setup is in
 * `docs/usage.md` §Auth cleanup.
 *
 * Run it in the process that holds the connections: a close reaches only this
 * process's transports.
 *
 * ## Expired sessions
 *
 * An open connection doesn't read its session again. It closes at its credential's
 * deadline (`auth/credential_deadline.ts`), whether or not a sweep runs. The session
 * sweep closes it as well, because the sweep deletes the row that
 * `account_session_revoke` closes for: a connection still open afterward would be out
 * of that verb's reach. An expired API token's row is not swept.
 *
 * The closes follow the delete's commit, as every revocation's do
 * (`actions/connection_closer.ts` says what rests on that order).
 *
 * The deletes of sessions and of audit rows write no audit row, so no audit listener
 * hears of them.
 *
 * ## Expired offers
 *
 * An offer's expiry is computed from `expires_at`, never written. The offer sweep
 * stamps `role_grant_offer.expire_audited_at` in the transaction that writes the
 * `role_grant_offer_expire` audit row, so no expiry is audited twice, by concurrent
 * sweeps included. An expiry is never audited when its offer was re-offered or
 * stopped being pending before a sweep. A re-offer clears the stamp, so the new
 * expiry can be audited too.
 *
 * Twin of the Rust spine's `fuz_auth::auth_cleanup`, constants included.
 *
 * @module
 */

import type { Logger } from '@fuzdev/fuz_util/log.ts';

import type { QueryDeps } from '../db/query_deps.ts';
import { start_periodic, type PeriodicTask } from '../periodic.ts';
import type { ConnectionCloser } from '../actions/connection_closer.ts';
import { query_session_cleanup_expired } from './session_queries.ts';
import { query_role_grant_offer_sweep_expired } from './role_grant_offer_queries.ts';
import type { AuditEmitter } from './audit_emitter.ts';
import { query_audit_log, query_audit_log_delete_expired } from './audit_log_queries.ts';
import type { AuditLogEvent } from './audit_log_schema.ts';

/**
 * How often `start_auth_cleanup` runs a pass by default, 10 minutes.
 *
 * Swept or not, an expired session authenticates nothing, an expired offer can't be
 * accepted, and a connection closes at its credential's deadline. So the interval sets
 * how late an offer expiry's audit row lands, and how long dead rows linger.
 */
export const DEFAULT_AUTH_CLEANUP_INTERVAL_MS = 10 * 60 * 1000;

/**
 * How long the retention sweep keeps an audit row, per outcome, in days, each an
 * integer from 1 to `AUDIT_RETENTION_MAX_DAYS`.
 */
export interface AuditRetention {
	/** Days a `failure` row is kept. */
	failure_days: number;
	/** Days a `success` row is kept. */
	success_days: number;
}

/**
 * The retention a production server runs. Failures go sooner: an unauthenticated
 * caller can make them, and their worth is recent.
 */
export const default_audit_retention: AuditRetention = { failure_days: 90, success_days: 365 };

/**
 * The longest retention a day count may name, about a century. A cap keeps the cutoff
 * inside Postgres's timestamp range, since one outside it would fail every pass.
 */
export const AUDIT_RETENTION_MAX_DAYS = 36500;

/**
 * Whether `value` is an `AuditRetention`: exactly `failure_days` and
 * `success_days`, each an integer from 1 to `AUDIT_RETENTION_MAX_DAYS`.
 */
export const audit_retention_is_valid = (value: unknown): value is AuditRetention => {
	if (typeof value !== 'object' || value === null) return false;
	const keys = Object.keys(value);
	if (keys.length !== 2) return false;
	const { failure_days, success_days } = value as Record<string, unknown>;
	return is_retention_days(failure_days) && is_retention_days(success_days);
};

/**
 * Throw unless `value` is an `AuditRetention` (`audit_retention_is_valid`).
 *
 * @param caller - the function named in the error
 * @throws Error naming `caller` and the value
 */
const assert_audit_retention: (
	value: unknown,
	caller: string
) => asserts value is AuditRetention = (value, caller) => {
	if (!audit_retention_is_valid(value)) {
		throw new Error(
			`${caller}: audit_retention must be {failure_days, success_days}, each an integer of days from 1 to ${AUDIT_RETENTION_MAX_DAYS}, got ${JSON.stringify(value)}`
		);
	}
};

const is_retention_days = (days: unknown): boolean =>
	typeof days === 'number' &&
	Number.isInteger(days) &&
	days >= 1 &&
	days <= AUDIT_RETENTION_MAX_DAYS;

/** The most rows one retention batch deletes. */
export const AUDIT_RETENTION_BATCH_SIZE = 1000;

/** The most retention batches one pass runs per outcome. The next pass goes on with what is left. */
export const AUDIT_RETENTION_MAX_BATCHES_PER_PASS = 10;

/** What the sweeps need. `AppDeps` satisfies it, so a server passes `backend.deps`. */
export interface AuthCleanupDeps extends QueryDeps {
	log: Logger;
	/**
	 * The app's bound audit emitter. The offer sweep announces its audit rows through
	 * `audit.notify` once they commit.
	 */
	audit: AuditEmitter;
	/**
	 * Closes the connections of each session the sweep deletes. Pass the closer the
	 * app's revocation handlers hold (`AppDeps.connection_closer`), which reaches every
	 * transport it serves. `noop_connection_closer` fits only a database no other
	 * process holds connections on: a sweep beside a live server deletes the rows that
	 * server's own pass would have closed for.
	 */
	connection_closer: ConnectionCloser;
}

/** Counts from one `run_auth_cleanup` pass. */
export interface AuthCleanupResult {
	/** Expired sessions deleted. */
	expired_sessions: number;
	/** Offers whose expiry was audited. */
	expired_offers: number;
	/** Audit rows deleted past their retention, both outcomes. */
	expired_audit_rows: number;
}

export interface AuthCleanupOptions {
	/** How long audit rows are kept, `default_audit_retention` unless a server has a reason to differ. */
	audit_retention: AuditRetention;
}

/**
 * Delete every expired session and close the connections each one opened.
 *
 * Another session of the same account keeps its connections. A closer that throws for
 * one session is logged, and the rest still close.
 *
 * @returns how many sessions were deleted
 * @throws Error if the transaction, the delete, or the commit fails. A failed commit is thrown after the closes, since the sessions are expired whether or not it landed. The next pass deletes any row left.
 */
export const cleanup_expired_sessions = async (deps: AuthCleanupDeps): Promise<number> => {
	let swept: Array<string> = [];
	let failed = false;
	let failure: unknown;
	try {
		await deps.db.transaction(async (tx) => {
			// the ids are in hand before the commit is sent: a connection lost on
			// the delete's response rolls the delete back for the next pass, and
			// one lost on the commit's still closes below
			swept = await query_session_cleanup_expired({ db: tx });
		});
	} catch (error) {
		// thrown before the delete answered, `swept` is empty and nothing closes;
		// thrown after, the commit failed or its answer was lost
		failed = true;
		failure = error;
	}
	// the transaction has settled. The closes are synchronous, so nothing can
	// interleave between the first and the last
	let closed_connections = 0;
	for (const session_hash of swept) {
		try {
			closed_connections += deps.connection_closer.close_connections({
				kind: 'session',
				session_hash
			});
		} catch (error) {
			// keep going — one registry's failure must not leave another
			// expired session's connections open
			deps.log.error("auth cleanup failed to close an expired session's connections:", error);
		}
	}
	if (closed_connections > 0) {
		deps.log.info('auth cleanup closed the connections of expired sessions', {
			expired_sessions: swept.length,
			closed_connections
		});
	}
	if (failed) throw failure;
	return swept.length;
};

/**
 * Write one `role_grant_offer_expire` audit row for each pending offer whose expiry
 * isn't audited yet, in one transaction, then announce the rows to the audit
 * listeners. The offer rows are kept, for the history view.
 *
 * @returns how many offers were audited
 * @mutates `role_grant_offer` rows - stamps `expire_audited_at` on each swept offer
 * @throws Error if the claim, an audit insert, or the commit fails. No row is announced. After a rollback no offer is stamped, and the next run retries.
 */
export const cleanup_expired_role_grant_offers = async (deps: AuthCleanupDeps): Promise<number> => {
	const events = await deps.db.transaction(async (tx) => {
		const expired = await query_role_grant_offer_sweep_expired({ db: tx });
		const written: Array<AuditLogEvent> = [];
		for (const offer of expired) {
			// `role_grant_offer_expire` populates `target_actor_id` only when the
			// offer was actor-targeted (`to_actor_id` set at create time).
			// Account-grain offers (no `to_actor_id`) never bound to a
			// specific actor and leave the field null. No request is behind a
			// sweep, so `ip` stays null.
			written.push(
				await query_audit_log(
					{ db: tx, log: deps.log },
					{
						event_type: 'role_grant_offer_expire',
						actor_id: offer.from_actor_id,
						target_account_id: offer.to_account_id,
						target_actor_id: offer.to_actor_id,
						ip: null,
						metadata: {
							offer_id: offer.id,
							role: offer.role,
							scope_id: offer.scope_id
						}
					}
				)
			);
		}
		return written;
	});
	for (const event of events) deps.audit.notify(event);
	return events.length;
};

/**
 * Delete the audit rows past their retention, by the database's clock, `failure` rows
 * and then `success` rows.
 *
 * Each outcome's rows go oldest first in batches of `AUDIT_RETENTION_BATCH_SIZE`, at
 * most `AUDIT_RETENTION_MAX_BATCHES_PER_PASS` of them, so a large backlog takes
 * several passes. Each batch is its own statement.
 *
 * @returns how many audit rows were deleted
 * @throws Error if `retention` is not a valid `AuditRetention`, before any delete
 * @throws Error from a batch's delete. On a pool-level `deps.db` the batches before it stay deleted.
 */
export const cleanup_expired_audit_log = async (
	deps: QueryDeps,
	retention: AuditRetention
): Promise<number> => {
	assert_audit_retention(retention, 'cleanup_expired_audit_log');
	let deleted = 0;
	for (const [outcome, max_age_days] of [
		['failure', retention.failure_days],
		['success', retention.success_days]
	] as const) {
		for (let batch = 0; batch < AUDIT_RETENTION_MAX_BATCHES_PER_PASS; batch++) {
			const count = await query_audit_log_delete_expired(
				deps,
				outcome,
				max_age_days,
				AUDIT_RETENTION_BATCH_SIZE
			);
			deleted += count;
			if (count < AUDIT_RETENTION_BATCH_SIZE) break;
		}
	}
	return deleted;
};

/**
 * Run one pass: `cleanup_expired_sessions`, `cleanup_expired_role_grant_offers`, then
 * `cleanup_expired_audit_log`.
 *
 * The first sweep to fail ends the pass, and what the earlier ones did stays.
 *
 * @throws Error if `options.audit_retention` is not a valid `AuditRetention`, before any sweep
 * @throws Error from the first sweep that fails
 */
export const run_auth_cleanup = async (
	deps: AuthCleanupDeps,
	options: AuthCleanupOptions
): Promise<AuthCleanupResult> => {
	assert_audit_retention(options.audit_retention, 'run_auth_cleanup');
	const expired_sessions = await cleanup_expired_sessions(deps);
	const expired_offers = await cleanup_expired_role_grant_offers(deps);
	const expired_audit_rows = await cleanup_expired_audit_log(deps, options.audit_retention);
	return { expired_sessions, expired_offers, expired_audit_rows };
};

/**
 * Whether a server runs the auth cleanup, and how often: the `auth_cleanup` option of
 * `create_app_server`. It has no default, so no server gets or loses the sweeps
 * without writing it out.
 *
 * - `{every_ms, audit_retention}` — `start_auth_cleanup` on that interval, what a
 *   production server runs, with `DEFAULT_AUTH_CLEANUP_INTERVAL_MS` and
 *   `default_audit_retention` unless it has a reason to differ. `every_ms` must be a
 *   positive finite number no greater than `PERIODIC_INTERVAL_MS_MAX`.
 * - `'off'` — no cleanup: for an in-process test harness, where a background pass
 *   deletes rows and writes audit rows mid-test, or a process that runs
 *   `run_auth_cleanup` on a schedule of its own.
 *
 * Twin of the Rust `fuz_auth::AuthCleanupSchedule`.
 */
export type AuthCleanupSchedule = { every_ms: number; audit_retention: AuditRetention } | 'off';

export interface AuthCleanupScheduleOptions extends AuthCleanupOptions {
	/**
	 * Milliseconds between the start of one pass and the start of the next, a positive
	 * finite number no greater than `PERIODIC_INTERVAL_MS_MAX`.
	 * @default DEFAULT_AUTH_CLEANUP_INTERVAL_MS
	 */
	interval_ms?: number;
}

/**
 * Run `run_auth_cleanup` now, then once per `interval_ms`, until `stop` is called.
 *
 * Start it once migrations have run, since the first pass reads the auth tables, and
 * await `stop` before the database closes. A server built with `create_app_server`
 * sets its `auth_cleanup` option instead.
 *
 * The schedule is `start_periodic`'s: passes never overlap, and a failed one is
 * logged and retried at the next interval. A pass that swept something logs its counts
 * at `info`.
 *
 * Twin of the Rust `spawn_auth_cleanup`.
 *
 * @throws Error if `interval_ms` is out of its range or `audit_retention` is not a valid `AuditRetention`, before any pass starts
 */
export const start_auth_cleanup = (
	deps: AuthCleanupDeps,
	options: AuthCleanupScheduleOptions
): PeriodicTask => {
	const { audit_retention } = options;
	assert_audit_retention(audit_retention, 'start_auth_cleanup');
	return start_periodic(
		'auth cleanup',
		options.interval_ms ?? DEFAULT_AUTH_CLEANUP_INTERVAL_MS,
		async () => {
			const swept = await run_auth_cleanup(deps, { audit_retention });
			if (swept.expired_sessions > 0 || swept.expired_offers > 0 || swept.expired_audit_rows > 0) {
				deps.log.info('auth cleanup swept expired rows', swept);
			}
		},
		deps.log
	);
};
