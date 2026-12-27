/**
 * Tests for the session sweep in `auth/cleanup.ts` — `cleanup_expired_sessions`.
 *
 * The sweep closes what it sweeps: a pass closes the connections of exactly
 * the sessions it deleted, by session id — never the account's other
 * sessions — and, on a successful pass, only once the delete has committed,
 * the rule every revocation close keeps. Without the close a swept session's
 * connections would have no per-session handle left (`account_session_revoke`
 * closes only for a row it deletes). A commit that fails still closes — the
 * sessions are expired either way — and the next pass deletes the rows it
 * left and closes again.
 *
 * Covers:
 * - One pass closes exactly the sessions it deleted, by id, across accounts —
 *   no account-wide or token close — and writes no audit row.
 * - A second pass closes nothing; a pass with nothing expired closes nothing.
 * - The closes run after the commit: held uncommitted (`create_gated_db`), the
 *   sweep has closed nothing; each close then sees no transaction open and,
 *   through the pool, its row gone.
 * - A sweep whose transaction fails once the delete has answered still closes,
 *   the delete rolls back, and the next pass deletes and closes again — on
 *   every driver, through the gate's stand-in for a failed `COMMIT`. The
 *   `COMMIT` itself refused, on real Postgres, is
 *   `cleanup.sessions.refused_commit.db.test.ts`.
 * - A sweep whose delete fails closes nothing.
 * - A closer that throws for one session does not spare the rest.
 * - The close reaches both transports: a real `ConnectionRegistry`
 *   socket and a real audit-stream registry stream of the expired session end
 *   through the `RealtimeCloser`, while another session's — the same account's
 *   included — stay open.
 *
 * Twin of the session-sweep cases in the Rust spine's `fuz_auth`
 * `tests/auth_cleanup.rs` and `fuz_realtime` `tests/audit_stream.rs`.
 *
 * @module
 */

import { assert, test } from 'vitest';
import { Logger, type LogConsole } from '@fuzdev/fuz_util/log.ts';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';

import { query_audit_log_find_with_usernames } from '#lib/auth/audit_log_queries.ts';
import { create_audit_emitter } from '#lib/auth/audit_emitter.ts';
import type { AuditLogEvent } from '#lib/auth/audit_log_schema.ts';
import { cleanup_expired_sessions, type AuthCleanupDeps } from '#lib/auth/cleanup.ts';
import { create_realtime_closer, type ConnectionCloser } from '#lib/actions/connection_closer.ts';
import { ConnectionRegistry } from '#lib/actions/connection_registry.ts';
import {
	WS_CLOSE_SESSION_REVOKED,
	WS_CLOSE_SESSION_REVOKED_REASON
} from '#lib/actions/transports.ts';
import { create_audit_log_sse } from '#lib/realtime/audit_log_sse.ts';
import type { SseNotification } from '#lib/realtime/sse.ts';
import { Db, no_nested_transaction } from '#lib/db/db.ts';
import { create_recording_closer } from '#lib/testing/connection_closer_helpers.ts';
import { create_fake_ws } from '#lib/testing/ws_round_trip.ts';

import { create_mock_stream } from '../realtime/sse_test_helpers.ts';
import { describe_db } from '../db_fixture.ts';
import { create_gated_db } from '../gated_db.ts';
import {
	closed_sessions,
	create_deps,
	remaining_sessions,
	seed_accounts,
	seed_session
} from './cleanup.sessions.fixtures.ts';
import { create_test_identity } from '../actions/connection_identity_helpers.ts';
import { expect_logged_error } from '#lib/testing/logged_errors.ts';

const log = new Logger('cleanup-sessions-test', { level: 'off' });

describe_db('cleanup_expired_sessions', (get_db) => {
	test('closes exactly the sessions it deletes, by session id, and writes no audit row', async () => {
		const db = get_db();
		const a = await seed_accounts(db);
		const expired_1 = await seed_session(db, 'sweep-expired-1', a.account_id, true);
		const expired_2 = await seed_session(db, 'sweep-expired-2', a.account_id, true);
		const live = await seed_session(db, 'sweep-live', a.account_id, false);
		const other_expired = await seed_session(db, 'sweep-other-expired', a.other_account_id, true);
		const other_live = await seed_session(db, 'sweep-other-live', a.other_account_id, false);

		const { closer, calls } = create_recording_closer();
		const audit_events: Array<AuditLogEvent> = [];
		const deps: AuthCleanupDeps = {
			db,
			log,
			audit: create_audit_emitter({ db, log, on_audit_event: (e) => audit_events.push(e) }),
			connection_closer: closer
		};

		assert.strictEqual(await cleanup_expired_sessions(deps), 3);
		assert.deepEqual(
			closed_sessions(calls),
			[expired_1, expired_2, other_expired].sort(),
			'one close per swept session, by session id, and nothing else'
		);
		assert.deepEqual(await remaining_sessions(db), [live, other_live].sort());
		// expiry is not an event anyone performed
		assert.deepEqual(await query_audit_log_find_with_usernames({ db }), []);
		assert.deepEqual(audit_events, []);
	});

	test('a second sweep closes nothing', async () => {
		const db = get_db();
		const a = await seed_accounts(db);
		const expired = await seed_session(db, 'sweep-expired', a.account_id, true);
		await seed_session(db, 'sweep-live', a.account_id, false);

		const { closer, calls } = create_recording_closer();
		const deps = create_deps(db, closer);
		assert.strictEqual(await cleanup_expired_sessions(deps), 1);
		assert.deepEqual(closed_sessions(calls), [expired]);

		assert.strictEqual(await cleanup_expired_sessions(deps), 0);
		assert.deepEqual(
			closed_sessions(calls),
			[expired],
			'the second pass swept nothing and closed nothing'
		);
	});

	test('no expired sessions closes nothing', async () => {
		const db = get_db();
		const a = await seed_accounts(db);
		const live = await seed_session(db, 'sweep-live', a.account_id, false);

		const { closer, calls } = create_recording_closer();
		assert.strictEqual(await cleanup_expired_sessions(create_deps(db, closer)), 0);
		assert.deepEqual(calls, []);
		assert.deepEqual(await remaining_sessions(db), [live]);
	});

	test('closes only after the delete commits', async () => {
		const db = get_db();
		const a = await seed_accounts(db);
		const expired_1 = await seed_session(db, 'sweep-expired-1', a.account_id, true);
		const expired_2 = await seed_session(db, 'sweep-expired-2', a.other_account_id, true);
		await seed_session(db, 'sweep-live', a.account_id, false);

		const gated = create_gated_db(db);
		/** One close, as the closer saw the world when it was called. */
		interface ProbedClose {
			id: string;
			/** Transactions open on the sweep's `Db`. */
			open_transactions: number;
			/** Rows a read through the pool, issued at the close, finds for the session. */
			rows_left: Promise<number>;
		}
		const closes: Array<ProbedClose> = [];
		const probe: ConnectionCloser = {
			close_connections: (target) => {
				if (target.kind !== 'session') throw new Error('the sweep closes sessions only');
				const id = target.session_hash;
				closes.push({
					id,
					open_transactions: gated.open_transactions(),
					rows_left: db
						.query('SELECT 1 FROM auth_session WHERE id = $1', [id])
						.then((rows) => rows.length)
				});
				return 0;
			},
			close_all_connections: () => {
				throw new Error('the sweep closes sessions only');
			}
		};

		// hold the sweep's transaction open with its delete done and uncommitted
		const hold = gated.hold_commit();
		const pass = cleanup_expired_sessions(create_deps(gated.db, probe));
		await hold.reached;
		const open_while_held = gated.open_transactions();
		const closed_while_held = closes.length;
		// released before asserting, so a failure here leaves no transaction open
		hold.release();
		assert.strictEqual(await pass, 2);
		assert.strictEqual(open_while_held, 1);
		assert.strictEqual(closed_while_held, 0, 'nothing is closed while the delete is uncommitted');
		assert.deepEqual(closes.map((c) => c.id).sort(), [expired_1, expired_2].sort());
		for (const close of closes) {
			assert.strictEqual(close.open_transactions, 0, 'the close ran outside the transaction');
			assert.strictEqual(await close.rows_left, 0, 'the close ran for a row already gone');
		}
	});

	test('a sweep whose transaction fails after the delete still closes, and the next pass retries', async () => {
		const db = get_db();
		const a = await seed_accounts(db);
		const expired = await seed_session(db, 'sweep-expired', a.account_id, true);
		const live = await seed_session(db, 'sweep-live', a.account_id, false);

		const gated = create_gated_db(db);
		const { closer, calls } = create_recording_closer();
		const deps = create_deps(gated.db, closer);

		// the delete has answered; failing the transaction here is what the
		// sweep sees when its `COMMIT` fails — a rejected transaction call whose
		// callback had returned, and the delete rolled back
		const hold = gated.hold_commit();
		const pass = cleanup_expired_sessions(deps);
		await hold.reached;
		hold.fail(new Error('synthetic commit failure'));
		await assert_rejects(() => pass, /synthetic commit failure/);

		assert.deepEqual(
			closed_sessions(calls),
			[expired],
			'the swept session is closed although its commit failed'
		);
		assert.deepEqual(
			await remaining_sessions(db),
			[expired, live].sort(),
			'the failed commit rolled the delete back'
		);

		assert.strictEqual(await cleanup_expired_sessions(deps), 1);
		assert.deepEqual(await remaining_sessions(db), [live]);
		assert.deepEqual(
			closed_sessions(calls),
			[expired, expired],
			'the next pass deletes the row and closes again, never the live session'
		);
	});

	test('a sweep whose delete fails closes nothing', async () => {
		const db = get_db();
		const a = await seed_accounts(db);
		const expired = await seed_session(db, 'sweep-expired', a.account_id, true);

		// a `Db` whose transactions refuse the delete — the ids were never read
		const refusing_db = new Db({
			client: db.client,
			transaction: (fn) =>
				db.transaction((tx) =>
					fn(
						new Db({
							client: {
								query: (text, values) =>
									text.includes('DELETE FROM auth_session')
										? Promise.reject(new Error('synthetic delete failure'))
										: tx.client.query(text, values)
							},
							transaction: no_nested_transaction
						})
					)
				)
		});
		const { closer, calls } = create_recording_closer();
		await assert_rejects(
			() => cleanup_expired_sessions(create_deps(refusing_db, closer)),
			/synthetic delete failure/
		);
		assert.deepEqual(calls, []);
		assert.deepEqual(await remaining_sessions(db), [expired]);
	});

	test('a closer that throws for one session still closes the rest', async () => {
		expect_logged_error(
			"auth cleanup failed to close an expired session's connections: Error: synthetic close failure"
		);
		const db = get_db();
		const a = await seed_accounts(db);
		const expired_1 = await seed_session(db, 'sweep-expired-1', a.account_id, true);
		const expired_2 = await seed_session(db, 'sweep-expired-2', a.account_id, true);
		const expired_3 = await seed_session(db, 'sweep-expired-3', a.other_account_id, true);

		const errors: Array<Array<unknown>> = [];
		const recording_console: LogConsole = {
			error: (...args: Array<unknown>) => {
				errors.push(args);
			},
			warn: () => {},
			log: () => {}
		};
		const attempted: Array<string> = [];
		const boom = new Error('synthetic close failure');
		const throwing: ConnectionCloser = {
			close_connections: (target) => {
				if (target.kind !== 'session') return 0;
				attempted.push(target.session_hash);
				// the first one asked for, whichever the delete returned first
				if (attempted.length === 1) throw boom;
				return 0;
			},
			close_all_connections: () => 0
		};

		const swept = await cleanup_expired_sessions({
			...create_deps(db, throwing),
			log: new Logger('cleanup-sessions-test', { level: 'error', console: recording_console })
		});
		assert.strictEqual(swept, 3, 'the delete committed, so the count stands');
		assert.deepEqual([...attempted].sort(), [expired_1, expired_2, expired_3].sort());
		assert.strictEqual(errors.length, 1);
		assert.ok(
			errors[0]!.some((arg) => arg === boom),
			'the close failure is logged with its error'
		);
		assert.deepEqual(await remaining_sessions(db), []);
	});

	test('the socket and audit stream of the expired session end, and those of other sessions stay open', async () => {
		const db = get_db();
		const a = await seed_accounts(db);
		const expired = await seed_session(db, 'sweep-expired', a.account_id, true);
		const live = await seed_session(db, 'sweep-live', a.account_id, false);
		const other_live = await seed_session(db, 'sweep-other-live', a.other_account_id, false);

		// the closer a backend's revocation handlers hold: one `RealtimeCloser`
		// over a real WebSocket registry and a real audit stream registry
		const connection_closer = create_realtime_closer();
		const registry = new ConnectionRegistry({ log });
		connection_closer.add(registry);
		const audit_sse = create_audit_log_sse({ log, connection_closer });
		const connect = (session_hash: string, account_id: Uuid) => {
			const ws = create_fake_ws();
			registry.add_connection(ws.ws, create_test_identity({ session_hash, account_id }));
			const stream = create_mock_stream<SseNotification>();
			audit_sse.registry.subscribe(stream, { scope: session_hash, groups: [account_id] });
			return { ws, stream };
		};
		const on_expired = connect(expired, a.account_id);
		// the same account's live session, and another account's
		const on_live = connect(live, a.account_id);
		const on_other = connect(other_live, a.other_account_id);

		assert.strictEqual(await cleanup_expired_sessions(create_deps(db, connection_closer)), 1);

		assert.deepEqual(on_expired.ws.closes, [
			{ code: WS_CLOSE_SESSION_REVOKED, reason: WS_CLOSE_SESSION_REVOKED_REASON }
		]);
		assert.strictEqual(on_expired.stream.closed, true);
		for (const bystander of [on_live, on_other]) {
			assert.deepEqual(bystander.ws.closes, []);
			assert.strictEqual(bystander.stream.closed, false);
		}
		assert.strictEqual(registry.connection_count(), 2);
	});
});
