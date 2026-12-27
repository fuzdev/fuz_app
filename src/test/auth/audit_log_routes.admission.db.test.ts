/**
 * Tests for the audit-log SSE route's admission — the credential and role
 * re-read between the route's gates and the stream's admission.
 *
 * A stream is authorized once. The route's gates run in the route-spec
 * pipeline, before the handler, so a revocation landing after them would
 * close nothing; the handler registers the stream pending, re-reads the
 * credential and the role, and only then admits it.
 *
 * Each case runs the real route (full middleware pipeline, real session
 * cookie, real database) and holds the request **at the credential re-read**
 * (`create_gated_db` — the second `auth_session` read of the request, the
 * first being the session middleware's) so something can happen in the
 * window. The control case stalls the same way and touches nothing. Two cases
 * close the server (`AppServer.close`): a stream that registers after the
 * close started is born closed and skips the re-read, and a shutdown landing in the re-read — which
 * waits for the handler — ends the stream after its connect comment even when
 * the re-read then fails.
 *
 * An admitted stream's keep-alive interval comes from the server's
 * `audit_log_sse` option, through `AuditLogSse` to the route. The role whose
 * revocation closes it is the one the route was gated on.
 *
 * @module
 */

import { assert, test } from 'vitest';
import { Logger, type LogConsole } from '@fuzdev/fuz_util/log.ts';

import { create_account_route_specs } from '#lib/auth/account_routes.ts';
import { create_audit_log_route_specs } from '#lib/auth/audit_log_routes.ts';
import { query_revoke_role_grant } from '#lib/auth/role_grant_offer_queries.ts';
import { query_role_grant_find_active_for_actor } from '#lib/auth/role_grant_queries.ts';
import { query_actor_soft_delete } from '#lib/auth/account_queries.ts';
import { ROLE_ADMIN, ROLE_KEEPER } from '#lib/auth/role_schema.ts';
import type { Db } from '#lib/db/db.ts';
import {
	ERROR_AUTHENTICATION_REQUIRED,
	ERROR_INSUFFICIENT_PERMISSIONS
} from '#lib/http/error_schemas.ts';
import { prefix_route_specs } from '#lib/http/route_spec.ts';
import {
	AUDIT_LOG_CHANNEL,
	AUDIT_LOG_SSE_MAX_PER_SCOPE,
	type AuditLogSse
} from '#lib/realtime/audit_log_sse.ts';
import { SSE_CONNECTED_COMMENT, SSE_KEEP_ALIVE_COMMENT } from '#lib/realtime/sse_constants.ts';
import { require_audit_sse } from '#lib/server/app_server.ts';
import { create_test_app, type TestAccount, type TestApp } from '#lib/testing/test_app.ts';
import type { DbInvariantExclusions } from '#lib/testing/db_invariant_queries.ts';
import { create_sse_frame_reader } from '#lib/testing/transports/sse_frame_reader.ts';

import { describe_db } from '../db_fixture.ts';
import { create_gated_db, is_session_read, type StalledQuery } from '../gated_db.ts';
import { expect_logged_error } from '#lib/testing/logged_errors.ts';
import { offer_grantor_check_refuse_all } from './offer_grantor_check_helpers.ts';

const session_cookie_name = '__Host-test_session';
const STREAM_PATH = '/api/admin/audit/stream';

interface Harness {
	test_app: TestApp;
	audit_sse: AuditLogSse;
	admin: TestAccount;
	/** The route's `log.info` calls, each as its arguments. */
	infos: Array<Array<unknown>>;
	/** Hold the next session read — the session middleware's, on a fresh request. */
	stall_next_session_read: () => StalledQuery;
}

let admin_counter = 0;

/**
 * The real audit stream route + the account routes, over a `Db` a test can
 * stall; `exclude_db_invariants` names the states a test leaves by hand.
 */
const create_harness = async (
	db: Db,
	exclude_db_invariants?: DbInvariantExclusions
): Promise<Harness & { stall: () => StalledQuery }> => {
	const gated = create_gated_db(db);
	const infos: Array<Array<unknown>> = [];
	const recording_console: LogConsole = {
		error: () => {},
		warn: () => {},
		log: (...args: Array<unknown>) => {
			infos.push(args);
		}
	};
	// the route's own logger, recording at info; the label is left off so a
	// recorded call is exactly the route's arguments
	const log = new Logger(undefined, { level: 'info', console: recording_console });
	const test_app = await create_test_app({
		session_cookie_name,
		db: gated.db,
		exclude_db_invariants,
		app_options: { audit_log_sse: true },
		create_route_specs: (ctx) => [
			...prefix_route_specs('/api/account', [
				...create_account_route_specs(ctx.deps, {
					session_cookie_name,
					login_ip_rate_limiter: null,
					login_account_rate_limiter: null,
					login_success_rate_limiter: null,
					login_fail_floor_ms: 0
				})
			]),
			...prefix_route_specs('/api/admin', [
				...create_audit_log_route_specs({
					stream: { registry: ctx.audit_sse!.registry, log }
				})
			])
		]
	});
	const audit_sse = require_audit_sse(test_app.server);
	const admin = await test_app.create_account({
		username: `stream_admin_${admin_counter++}`,
		roles: [ROLE_ADMIN]
	});
	return {
		test_app,
		audit_sse,
		admin,
		infos,
		// the request's first session read is the middleware's; the second is
		// the handler's re-read
		stall: () => gated.stall(is_session_read, { skip: 1 }),
		stall_next_session_read: () => gated.stall(is_session_read)
	};
};

/** Start a stream request and hold it at the credential re-read. */
const open_stalled = async (
	h: Harness & { stall: () => StalledQuery }
): Promise<{ response: Promise<Response>; stalled: StalledQuery }> => {
	const stalled = h.stall();
	const response = Promise.resolve(
		h.test_app.app.request(STREAM_PATH, { headers: h.admin.create_session_headers() })
	);
	await stalled.reached;
	assert.strictEqual(
		h.audit_sse.registry.pending_count,
		1,
		'the stream is registered pending before the re-read'
	);
	assert.strictEqual(h.audit_sse.registry.count, 0, 'and is not open yet');
	return { response, stalled };
};

describe_db(
	'audit log stream admission',
	(get_db) => {
		test('a stalled request no revocation touches opens the stream', async () => {
			const db = get_db();
			const h = await create_harness(db);

			const { response, stalled } = await open_stalled(h);
			// broadcast while the stream is still pending — it must not be queued
			h.audit_sse.registry.broadcast(AUDIT_LOG_CHANNEL, { method: 'while_pending', params: {} });
			stalled.release();
			const res = await response;

			assert.strictEqual(res.status, 200);
			assert.ok(res.headers.get('Content-Type')?.includes('text/event-stream'));
			assert.strictEqual(h.audit_sse.registry.count, 1, 'admitted');
			assert.strictEqual(h.audit_sse.registry.pending_count, 0);
			const sse = create_sse_frame_reader(res.body!.getReader());
			try {
				assert.strictEqual((await sse.read_frame()) + '\n\n', SSE_CONNECTED_COMMENT);
				h.audit_sse.registry.broadcast(AUDIT_LOG_CHANNEL, { method: 'after_admit', params: {} });
				assert.deepStrictEqual(
					JSON.parse((await sse.read_frame()).slice('data: '.length)),
					{ method: 'after_admit', params: {} },
					'the first data frame is the one sent after admission'
				);
			} finally {
				await sse.cancel();
			}
		});

		test('a session revoked during the request opens no stream — the re-read alone', async () => {
			const db = get_db();
			const h = await create_harness(db);

			const { response, stalled } = await open_stalled(h);
			// the row goes and *no* close is delivered — the shape of a revocation
			// whose close ran before the stream registered and found nothing
			await db.query(`DELETE FROM auth_session WHERE account_id = $1`, [h.admin.account.id]);
			stalled.release();
			const res = await response;

			assert.strictEqual(res.status, 401);
			assert.strictEqual((await res.json()).error, ERROR_AUTHENTICATION_REQUIRED);
			assert.ok(
				!res.headers.get('Content-Type')?.includes('text/event-stream'),
				'a refusal is a JSON error, not a stream'
			);
			assert.strictEqual(h.audit_sse.registry.count, 0, 'no stream opened on the dead session');
			assert.strictEqual(h.audit_sse.registry.pending_count, 0, 'the registration is removed');
		});

		test('a role revoked during the request opens no stream', async () => {
			const db = get_db();
			const h = await create_harness(db);

			const { response, stalled } = await open_stalled(h);
			// the grant goes and no close is delivered; the credential is still live
			const grants = await query_role_grant_find_active_for_actor({ db }, h.admin.actor.id);
			const admin_grant = grants.find((g) => g.role === ROLE_ADMIN)!;
			await query_revoke_role_grant(
				{ db },
				offer_grantor_check_refuse_all,
				admin_grant.id,
				h.admin.actor.id,
				null
			);
			stalled.release();
			const res = await response;

			assert.strictEqual(res.status, 403);
			assert.deepStrictEqual(await res.json(), {
				error: ERROR_INSUFFICIENT_PERMISSIONS,
				required_roles: [ROLE_ADMIN]
			});
			assert.strictEqual(h.audit_sse.registry.count, 0);
			assert.strictEqual(h.audit_sse.registry.pending_count, 0);
		});

		/**
		 * An actor soft-deleted under its live account keeps the account's session
		 * and its own grant rows, so neither the credential nor the role re-read
		 * refuses it — the acting-actor re-read does, as it does a WebSocket upgrade.
		 */
		test('an acting actor deleted during the request opens no stream', async () => {
			const db = get_db();
			const h = await create_harness(db, {
				actor_tombstone_disagrees_with_account:
					'the only actor of a live account is soft-deleted by hand — a state no handler produces yet'
			});

			const { response, stalled } = await open_stalled(h);
			assert.ok(await query_actor_soft_delete({ db }, h.admin.actor.id, null));
			stalled.release();
			const res = await response;

			assert.strictEqual(res.status, 401);
			assert.deepStrictEqual(await res.json(), { error: ERROR_AUTHENTICATION_REQUIRED });
			assert.strictEqual(h.audit_sse.registry.count, 0, 'no stream opened for the deleted actor');
			assert.strictEqual(h.audit_sse.registry.pending_count, 0, 'the registration is removed');
		});

		test('a stream closed while pending ends after its connect comment', async () => {
			const db = get_db();
			const h = await create_harness(db);

			const { response, stalled } = await open_stalled(h);
			// a close reaches the registration while its session row is still there
			// — an `admin_token_revoke_all` does exactly this. The re-reads pass,
			// so only admission can refuse.
			assert.strictEqual(
				h.audit_sse.registry.close_by_identity(h.admin.account.id),
				1,
				'the close finds the pending registration'
			);
			stalled.release();
			const res = await response;

			assert.strictEqual(res.status, 200);
			assert.ok(res.headers.get('Content-Type')?.includes('text/event-stream'));
			assert.strictEqual(
				await res.text(),
				SSE_CONNECTED_COMMENT,
				'the connect comment, then the end'
			);
			assert.strictEqual(h.audit_sse.registry.count, 0, 'never admitted');
			assert.strictEqual(h.audit_sse.registry.pending_count, 0);
		});

		test('a failing re-check opens no stream', async () => {
			expect_logged_error(
				'Unhandled handler error: GET /api/admin/audit/stream Error: connection lost'
			);
			const db = get_db();
			const h = await create_harness(db);

			const { response, stalled } = await open_stalled(h);
			stalled.fail(new Error('connection lost'));
			const res = await response;

			assert.strictEqual(res.status, 500);
			assert.strictEqual(h.audit_sse.registry.count, 0, 'no stream opened unchecked');
			assert.strictEqual(h.audit_sse.registry.pending_count, 0, 'the registration is removed');
			assert.ok(
				!h.infos.some((args) => args[0] === 'audit stream: re-read ended by the shutdown'),
				'a failure outside the shutdown is not logged as the shutdown'
			);
		});

		test('a stream that registers after the server started closing ends after its connect comment, unread', async () => {
			const db = get_db();
			const h = await create_harness(db);
			// a request after the close starts is refused outright (503), so this
			// one is accepted first and held in the session middleware's read
			const middleware_read = h.stall_next_session_read();
			const response = Promise.resolve(
				h.test_app.app.request(STREAM_PATH, { headers: h.admin.create_session_headers() })
			);
			await middleware_read.reached;
			const closing = h.test_app.cleanup();
			assert.ok(h.audit_sse.registry.closing);

			// would hold the handler's re-read, were there one
			const stalled = h.stall_next_session_read();
			try {
				middleware_read.release();
				const res = await Promise.race([response, stalled.reached.then(() => null)]);
				assert.ok(res, 'a born-closed registration skips the re-read');

				assert.strictEqual(res.status, 200);
				assert.ok(res.headers.get('Content-Type')?.includes('text/event-stream'));
				assert.strictEqual(h.audit_sse.registry.count, 0, 'never admitted');
				assert.strictEqual(h.audit_sse.registry.pending_count, 0);
				assert.strictEqual(
					await res.text(),
					SSE_CONNECTED_COMMENT,
					'the connect comment, then the end'
				);
			} finally {
				stalled.release();
				middleware_read.release();
			}
			await closing;
		});

		test('a shutdown during the re-read ends the stream after its connect comment, even when the re-read fails', async () => {
			const db = get_db();
			const h = await create_harness(db);

			const { response, stalled } = await open_stalled(h);
			// the close-all comes before the shutdown drain, which waits for the
			// handler still in its re-read
			const closing = h.test_app.cleanup();
			assert.strictEqual(h.audit_sse.registry.pending_count, 0, 'the close-all closed it pending');
			// the re-read fails while the shutdown waits on it
			stalled.fail(new Error('database closed'));
			const res = await response;
			await closing;

			assert.strictEqual(res.status, 200, "the shutdown's answer, not a 500");
			assert.strictEqual(h.audit_sse.registry.count, 0, 'never admitted');
			assert.strictEqual(await res.text(), SSE_CONNECTED_COMMENT);
			const logged = h.infos.find(
				(args) => args[0] === 'audit stream: re-read ended by the shutdown'
			);
			assert.ok(logged, 'the interrupted re-read is logged at info');
			assert.strictEqual(logged[1], h.admin.account.id);
			assert(logged[2] instanceof Error);
			assert.strictEqual(logged[2].message, 'database closed');
		});

		test('a logout during the request opens no stream', async () => {
			const db = get_db();
			const h = await create_harness(db);

			const { response, stalled } = await open_stalled(h);
			const logout = await h.test_app.app.request('/api/account/logout', {
				method: 'POST',
				headers: h.admin.create_session_headers({ 'content-type': 'application/json' })
			});
			assert.strictEqual(logout.status, 200);
			assert.strictEqual(
				h.audit_sse.registry.pending_count,
				0,
				"the logout's close reached the pending registration"
			);
			stalled.release();
			const res = await response;

			assert.strictEqual(res.status, 401);
			assert.strictEqual(h.audit_sse.registry.count, 0);
		});

		test('a client that leaves during the request opens no stream and evicts none', async () => {
			const db = get_db();
			const h = await create_harness(db);

			// the session at its stream cap: one more admission would evict the oldest
			const open_streams: Array<Response> = [];
			for (let i = 0; i < AUDIT_LOG_SSE_MAX_PER_SCOPE; i++) {
				open_streams.push(
					await h.test_app.app.request(STREAM_PATH, { headers: h.admin.create_session_headers() })
				);
			}
			assert.strictEqual(h.audit_sse.registry.count, AUDIT_LOG_SSE_MAX_PER_SCOPE);
			const oldest = create_sse_frame_reader(open_streams[0]!.body!.getReader());

			const stalled = h.stall();
			const client = new AbortController();
			const response = Promise.resolve(
				h.test_app.app.request(STREAM_PATH, {
					headers: h.admin.create_session_headers(),
					signal: client.signal
				})
			);
			await stalled.reached;
			client.abort();
			stalled.release();
			const res = await response;

			assert.strictEqual(res.status, 200);
			assert.strictEqual(
				await res.text(),
				SSE_CONNECTED_COMMENT,
				'the departed client gets a stream that is already over'
			);
			assert.strictEqual(h.audit_sse.registry.pending_count, 0, 'nothing left pending');
			assert.strictEqual(
				h.audit_sse.registry.count,
				AUDIT_LOG_SSE_MAX_PER_SCOPE,
				'the departed client holds no slot, and took none'
			);
			try {
				assert.strictEqual((await oldest.read_frame()) + '\n\n', SSE_CONNECTED_COMMENT);
				h.audit_sse.registry.broadcast(AUDIT_LOG_CHANNEL, { method: 'still_open', params: {} });
				assert.deepStrictEqual(
					JSON.parse((await oldest.read_frame()).slice('data: '.length)),
					{ method: 'still_open', params: {} },
					'the oldest stream was not evicted for it'
				);
			} finally {
				await oldest.cancel();
				for (const stream of open_streams.slice(1)) await stream.body?.cancel();
			}
		});
	},
	{
		exclude_db_invariants: {
			actor_tombstone_disagrees_with_account:
				'a test tombstones an actor or account by query, without the account delete that tombstones both'
		}
	}
);

describe_db('audit log stream keep-alive', (get_db) => {
	test("audit_log_sse's keep_alive_ms reaches the route's streams", async () => {
		const test_app = await create_test_app({
			session_cookie_name,
			db: get_db(),
			app_options: { audit_log_sse: { keep_alive_ms: 20 } },
			create_route_specs: (ctx) =>
				prefix_route_specs(
					'/api/admin',
					create_audit_log_route_specs({ stream: require_audit_sse(ctx) })
				)
		});
		assert.strictEqual(require_audit_sse(test_app.server).keep_alive_ms, 20);
		const admin = await test_app.create_account({
			username: `stream_admin_${admin_counter++}`,
			roles: [ROLE_ADMIN]
		});
		const res = await test_app.app.request(STREAM_PATH, {
			headers: admin.create_session_headers()
		});
		assert.strictEqual(res.status, 200);
		const sse = create_sse_frame_reader(res.body!.getReader());
		try {
			assert.strictEqual((await sse.read_frame()) + '\n\n', SSE_CONNECTED_COMMENT);
			// the default interval is 15 s; this one arrives within the test's timeout
			assert.strictEqual((await sse.read_frame()) + '\n\n', SSE_KEEP_ALIVE_COMMENT);
		} finally {
			await sse.cancel();
		}
	});

	test("revoking the route's own required_role closes its open streams", async () => {
		const test_app = await create_test_app({
			session_cookie_name,
			db: get_db(),
			app_options: { audit_log_sse: true },
			create_route_specs: (ctx) =>
				prefix_route_specs(
					'/api/admin',
					create_audit_log_route_specs({
						stream: require_audit_sse(ctx),
						required_role: ROLE_KEEPER
					})
				)
		});
		const { registry } = require_audit_sse(test_app.server);
		const closer = test_app.backend.deps.connection_closer;
		const { account, create_session_headers } = await test_app.create_account({
			username: `stream_keeper_${admin_counter++}`,
			roles: [ROLE_KEEPER]
		});
		const res = await test_app.app.request(STREAM_PATH, { headers: create_session_headers() });
		assert.strictEqual(res.status, 200);
		assert.strictEqual(registry.count, 1);

		const close = (role: string): number =>
			closer.close_connections({ kind: 'role', account_id: account.id, role });
		assert.strictEqual(close(ROLE_ADMIN), 0, 'a role the route is not gated on closes nothing');
		assert.strictEqual(close(ROLE_KEEPER), 1);
		assert.strictEqual(registry.count, 0);
		const sse = create_sse_frame_reader(res.body!.getReader());
		assert.strictEqual((await sse.read_frame()) + '\n\n', SSE_CONNECTED_COMMENT);
		await sse.wait_for_close();
	});

	test('a keep_alive_ms that is not positive fails assembly', async () => {
		let error: unknown = null;
		try {
			await create_test_app({
				session_cookie_name,
				db: get_db(),
				app_options: { audit_log_sse: { keep_alive_ms: 0 } },
				create_route_specs: () => []
			});
		} catch (e) {
			error = e;
		}
		assert.instanceOf(error, Error);
		assert.include(error.message, 'keep_alive_ms');
	});
});
