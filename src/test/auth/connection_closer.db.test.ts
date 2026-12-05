/**
 * Coverage for the connection closes every revocation makes — the self-service
 * account actions, the admin revoke-all / delete / purge actions, the REST
 * login / logout / password routes, the session and token caps, and the role
 * revokes (`role_grant_revoke`, a `self_service_role_set` disable), which close
 * only the connections gated on the revoked role, with
 * `WS_CLOSE_PERMISSION_REVOKED`, and nothing for a scoped grant.
 *
 * Asserts that:
 * 1. Every revoking handler closes the right connections through
 *    `deps.connection_closer` — `assert_close_call(calls[n], target)` pins
 *    the `ConnectionCloseTarget` each close was given.
 * 2. The close runs **after the handler's transaction commits**. The
 *    `every revocation site` block drives each site over a `create_gated_db`
 *    and has its closer probe record two things at the moment it is called:
 *    how many transactions are open (zero), and what a read through the
 *    *pool* sees (the revocation, committed). On the in-memory drivers a pool read during an
 *    open transaction would queue behind it, so the open-transaction count is
 *    what discriminates there; on real Postgres the pool read does too.
 * 3. A handler that throws closes nothing — its transaction rolled back, so
 *    the revocation never happened.
 * 4. A failed audit INSERT closes nothing — every revocation's success row is
 *    written in its transaction, so a refused row rolls the revocation back.
 *    A role-gated socket on a hand-mounted endpoint, with no revocation guard
 *    registered, closes on the handler's close alone.
 * 5. The close reaches both transports: a real `ConnectionRegistry`
 *    socket and a real audit-stream `SseRegistry` stream registered
 *    under the revoked identity both end, and a bystander's do not.
 * 6. Failure outcomes (revoked=false from IDOR mismatch or cross-account
 *    probe) close nothing — attackers cannot target arbitrary sessions/tokens
 *    by guessing ids OR by passing real other-account ids.
 * 7. An RPC revocation that committed but whose result cannot be serialized
 *    still closes — the response failure is not read as a rollback.
 * 8. Every test runs under the `beforeEach`/`afterEach` audit-drift
 *    guard at the top of `describe_db`: if any handler emits metadata
 *    that fails `audit_metadata_schemas`, the process-wide counter in
 *    `audit_log_queries.ts` bumps and the after-each assertion fails.
 *    Same shape for unknown `event_type` values. Catches regressions
 *    that production would swallow (the schema validation is
 *    fail-open in `query_audit_log`).
 *
 * The interleaving the post-commit order exists for — a connection admitted
 * while a revocation's transaction is still open — needs two database
 * connections, so it lives in `connection_closer.admission.db.test.ts`, on
 * real Postgres only.
 *
 * @module
 */

import { describe, test, assert, onTestFinished } from 'vitest';
import * as s from '@fuzdev/fuz_schema/schema.ts';
import { Hono, type Context } from 'hono';
import { Logger } from '@fuzdev/fuz_util/log.ts';
import { create_uuid, type Uuid } from '#lib/primitive_schemas.ts';

import { SessionId } from '#lib/auth/account_schema.ts';
import { create_account_route_specs } from '#lib/auth/account_routes.ts';
import { create_account_actions } from '#lib/auth/account_actions.ts';
import { create_admin_actions } from '#lib/auth/admin_actions.ts';
import { create_standard_rpc_actions } from '#lib/auth/standard_rpc_actions.ts';
import { create_role_grant_offer_actions } from '#lib/auth/role_grant_offer_actions.ts';
import { create_self_service_role_actions } from '#lib/auth/self_service_role_actions.ts';
import {
	account_session_revoke_action_spec,
	account_session_revoke_all_action_spec,
	account_token_revoke_action_spec
} from '#lib/auth/account_action_specs.ts';
import {
	admin_session_revoke_all_action_spec,
	admin_token_revoke_all_action_spec
} from '#lib/auth/admin_action_specs.ts';
import {
	ERROR_CREDENTIAL_TYPE_REQUIRED,
	ERROR_ACCOUNT_NOT_FOUND
} from '#lib/http/error_schemas.ts';
import { create_rpc_endpoint } from '#lib/actions/action_rpc.ts';
import { rpc_action } from '#lib/actions/action_types.ts';
import type { RequestResponseActionSpec } from '#lib/actions/action_spec.ts';
import {
	create_realtime_closer,
	queue_connection_close,
	type ConnectionCloser,
	type ConnectionCloseTarget
} from '#lib/actions/connection_closer.ts';
import { register_action_ws } from '#lib/actions/register_action_ws.ts';
import { noop_notification_sender } from '#lib/actions/notification_sender.ts';
import { ConnectionRegistry } from '#lib/actions/connection_registry.ts';
import {
	WS_CLOSE_PERMISSION_REVOKED,
	WS_CLOSE_PERMISSION_REVOKED_REASON,
	WS_CLOSE_SESSION_REVOKED,
	WS_CLOSE_SESSION_REVOKED_REASON
} from '#lib/actions/transports.ts';
import { require_audit_sse } from '#lib/server/app_server.ts';
import { create_test_app, type TestApp } from '#lib/testing/test_app.ts';
import { create_test_request_headers } from '#lib/testing/test_origin.ts';
import { DEFAULT_TEST_PASSWORD } from '#lib/testing/test_credentials.ts';
import { create_test_account_with_actor } from '#lib/testing/db_entities.ts';
import { rpc_call_for_spec, rpc_call } from '#lib/testing/rpc_helpers.ts';
import { find_auth_route } from '#lib/testing/integration_helpers.ts';
import { install_audit_drift_guard } from '#lib/testing/audit_drift_guard.ts';
import { create_audit_emitter, get_audit_write_failures } from '#lib/auth/audit_emitter.ts';
import {
	assert_close_call,
	create_recording_closer
} from '#lib/testing/connection_closer_helpers.ts';
import { create_fake_ws, create_stub_upgrade, type FakeWs } from '#lib/testing/ws_round_trip.ts';
import { query_account_by_id, query_actor_by_id } from '#lib/auth/account_queries.ts';
import { build_request_context, REQUEST_CONTEXT_KEY } from '#lib/auth/request_context.ts';
import { query_session_revoke_all_for_account } from '#lib/auth/session_queries.ts';
import { RESOLVED_AUTH_KEY } from '#lib/hono_context.ts';
import { JSONRPC_ERROR_CODES } from '#lib/http/jsonrpc_errors.ts';
import { Db, no_nested_transaction } from '#lib/db/db.ts';
import type { AppServerContext } from '#lib/server/app_server_context.ts';
import { prefix_route_specs, type RouteSpec } from '#lib/http/route_spec.ts';
import { create_role_registry, ROLE_ADMIN } from '#lib/auth/role_schema.ts';
import { GRANT_PATH_ADMIN, GRANT_PATH_SELF_SERVICE } from '#lib/auth/grant_path_schema.ts';
import { query_create_role_grant } from '#lib/auth/role_grant_queries.ts';
import type { AuditLogEvent } from '#lib/auth/audit_log_schema.ts';
import type { SseNotification, SseStream } from '#lib/realtime/sse.ts';

import { create_mock_stream } from '../realtime/sse_test_helpers.ts';
import { describe_db } from '../db_fixture.ts';
import { create_gated_db, type GatedDb } from '../gated_db.ts';
import { create_test_identity } from '../actions/connection_identity_helpers.ts';
import { expect_logged_error } from '#lib/testing/logged_errors.ts';
import { InboundBytesBudget } from '#lib/http/inbound_budget.ts';

const session_cookie_name = '__Host-test_session';
const RPC_PATH = '/api/rpc';
/** The role the mounted `self_service_role_set` toggles. */
const SELF_SERVICE_ROLE = 'helper';
/** An admin-grantable app role, grantable at a scope (builtin roles are global-only). */
const APP_ROLE = 'teacher';
const test_roles = create_role_registry([
	{ name: SELF_SERVICE_ROLE, grant_paths: [GRANT_PATH_SELF_SERVICE] },
	{ name: APP_ROLE, grant_paths: [GRANT_PATH_ADMIN] }
]);
const log = new Logger('test', { level: 'off' });

/** The blake3 hash of the keeper's bootstrapped session — the row its own list marks current. */
const current_session_hash = async (test_app: TestApp): Promise<string> => {
	const res = await rpc_call({
		app: test_app.app,
		path: RPC_PATH,
		method: 'account_session_list',
		headers: test_app.create_session_headers()
	});
	assert.ok(res.ok, 'account_session_list');
	const sessions = (res.result as { sessions: Array<{ id: string; is_current?: boolean }> })
		.sessions;
	const current = sessions.filter((s) => s.is_current === true);
	assert.strictEqual(current.length, 1, 'exactly one current session');
	return current[0]!.id;
};

/**
 * The account routes and the account, admin, role-grant-offer, and
 * self-service role actions, built from `ctx.deps` the way a consumer builds
 * them, with `closer` added to the backend's `connection_closer` so the test
 * sees every close the handlers make.
 */
const make_create_route_specs =
	(closer: ConnectionCloser, options: { max_sessions?: number; max_tokens?: number } = {}) =>
	(ctx: AppServerContext): Array<RouteSpec> => {
		ctx.deps.connection_closer.add(closer);
		return [
			...prefix_route_specs(
				'/api/account',
				create_account_route_specs(ctx.deps, {
					session_cookie_name,
					login_ip_rate_limiter: ctx.login_ip_rate_limiter,
					login_account_rate_limiter: ctx.login_account_rate_limiter,
					login_success_rate_limiter: ctx.login_success_rate_limiter,
					login_fail_floor_ms: 0,
					max_sessions: options.max_sessions
				})
			),
			...create_rpc_endpoint({
				record_role_snapshot_refusal: null,
				notification_sender: ctx.deps.notification_sender,
				action_ip_rate_limiter: null,
				action_account_rate_limiter: null,
				action_mutation_rate_limiter: null,
				action_method_rate_limiters: new Map(),
				path: RPC_PATH,
				actions: [
					...create_account_actions(ctx.deps, { max_tokens: options.max_tokens }),
					...create_admin_actions(ctx.deps, { login_account_rate_limiter: null }),
					...create_role_grant_offer_actions(ctx.deps, { roles: test_roles }),
					...create_self_service_role_actions(ctx.deps, { roles: test_roles })
				],
				log: ctx.deps.log
			})
		];
	};

describe_db('connection_closer wiring', (get_db) => {
	// Audit-drift guard — fails any test whose audit emits land an
	// undeclared metadata field or an unknown event_type (production
	// validation in `query_audit_log` is fail-open; without this we'd
	// silently swallow the same regressions). See
	// `testing/audit_drift_guard.ts`. `await_pending_effects: true` on
	// the test app guarantees fire-and-forget audit writes have completed
	// by response time, so the after-each check observes final state. The
	// same flush runs the post-commit queue, so every close a handler queued
	// has run by the time its response is in hand.
	install_audit_drift_guard();

	describe('account_actions (self-service)', () => {
		test('account_session_revoke closes the session socket on success', async () => {
			const { closer, calls } = create_recording_closer();
			const audit_events: Array<AuditLogEvent> = [];
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs: make_create_route_specs(closer),
				db: get_db(),
				audit_factory: (params) =>
					create_audit_emitter({ ...params, on_audit_event: (e) => audit_events.push(e) })
			});

			// Discover the active session's id (= blake3 hash) via the
			// account_session_list RPC — that's the public surface a real
			// caller would use to know what to pass to session_revoke. The
			// raw session token isn't exposed by the test fixture; the
			// signed cookie value isn't the token.
			const list_res = await rpc_call({
				app: test_app.app,
				path: RPC_PATH,
				method: 'account_session_list',
				headers: test_app.create_session_headers()
			});
			assert.strictEqual(list_res.ok, true);
			const listed = list_res.ok
				? (list_res.result as { sessions: Array<{ id: string }> })
				: { sessions: [] };
			assert.strictEqual(listed.sessions.length, 1, 'exactly one bootstrap session expected');
			const session_id = listed.sessions[0]!.id;

			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: account_session_revoke_action_spec,
				params: { session_id: session_id as never },
				headers: test_app.create_session_headers()
			});
			assert.strictEqual(res.ok, true);
			assert.strictEqual(calls.length, 1, 'connection_closer called exactly once');
			assert_close_call(calls[0], { kind: 'session', session_hash: session_id });

			// Audit emit fires fire-and-forget; with `await_pending_effects: true`,
			// it lands by response time.
			const session_revoke_audits = audit_events.filter((e) => e.event_type === 'session_revoke');
			assert.strictEqual(session_revoke_audits.length, 1);
			assert.strictEqual(session_revoke_audits[0]!.outcome, 'success');
			// Pin the metadata shape on success — `session_id` carries the
			// revoked hash, `credential_type` is the defense-in-depth field
			// from `docs/security.md` §Credential-channel gating. Without
			// these, a refactor dropping either field passes the count check
			// but breaks forensics.
			const meta = session_revoke_audits[0]!.metadata as {
				session_id?: string;
				credential_type?: string;
			};
			assert.strictEqual(meta.session_id, session_id);
			assert.strictEqual(meta.credential_type, 'session');

			await test_app.cleanup();
		});

		test('account_session_revoke does NOT close on failure (id mismatch)', async () => {
			const { closer, calls } = create_recording_closer();
			const audit_events: Array<AuditLogEvent> = [];
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs: make_create_route_specs(closer),
				db: get_db(),
				audit_factory: (params) =>
					create_audit_emitter({ ...params, on_audit_event: (e) => audit_events.push(e) })
			});
			// blake3 hash format but not a real session
			const bogus_hash = s.parse_or_throw(SessionId, 'a'.repeat(64));
			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: account_session_revoke_action_spec,
				params: { session_id: bogus_hash },
				headers: test_app.create_session_headers()
			});
			assert.strictEqual(res.ok, true);
			if (res.ok) assert.strictEqual(res.result.revoked, false);
			assert.strictEqual(
				calls.length,
				0,
				'closer must NOT fire on failed revoke — attacker-guessable ids'
			);
			// Pin the failure-outcome audit row — without it, a regression dropping
			// BOTH the close AND the failure audit would slip past the close-
			// only assertion above. The attacker-supplied `session_id` echoes back
			// into metadata so forensics can spot enumeration attempts.
			const failure_audits = audit_events.filter(
				(e) => e.event_type === 'session_revoke' && e.outcome === 'failure'
			);
			assert.strictEqual(failure_audits.length, 1);
			const meta = failure_audits[0]!.metadata as { session_id?: string };
			assert.strictEqual(meta.session_id, bogus_hash);
			await test_app.cleanup();
		});

		test('account_session_revoke does NOT close on cross-account IDOR (real other-account session)', async () => {
			// Sibling to the id-mismatch test above. The mismatch case proves
			// `revoked: false` when the row is genuinely missing; this proves
			// the same when the row EXISTS but belongs to another account.
			// Both paths go through `query_session_revoke_for_account` and
			// rely on the `account_id` predicate in the SQL — a regression
			// that swapped to `query_session_revoke_by_hash_unscoped` (the
			// logout variant) would still return `revoked: true` on the
			// missing-row case here (because the row was genuinely absent)
			// but would now reveal a *real* session belonging to another
			// account. Only the cross-account variant catches that.
			const { closer, calls } = create_recording_closer();
			const audit_events: Array<AuditLogEvent> = [];
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs: make_create_route_specs(closer),
				db: get_db(),
				audit_factory: (params) =>
					create_audit_emitter({ ...params, on_audit_event: (e) => audit_events.push(e) })
			});
			const target = await test_app.create_account({ username: 'crossaccttarget' });
			// Discover the target's session id via the list RPC against the
			// target's own headers — same dance as the happy-path test above.
			const list_res = await rpc_call({
				app: test_app.app,
				path: RPC_PATH,
				method: 'account_session_list',
				headers: target.create_session_headers()
			});
			assert.strictEqual(list_res.ok, true);
			const listed = list_res.ok
				? (list_res.result as { sessions: Array<{ id: string }> })
				: { sessions: [] };
			assert.strictEqual(listed.sessions.length, 1, 'target has one session');
			const target_session_id = listed.sessions[0]!.id;
			// Reset call log — the list call doesn't close, but be defensive.
			calls.length = 0;

			// First account (bootstrap session) attempts to revoke the target's session.
			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: account_session_revoke_action_spec,
				params: { session_id: target_session_id as never },
				headers: test_app.create_session_headers()
			});
			assert.strictEqual(res.ok, true);
			if (res.ok) assert.strictEqual(res.result.revoked, false);
			assert.strictEqual(
				calls.length,
				0,
				'closer must NOT fire on cross-account revoke — IDOR via the closer would be a worse leak than the audit row'
			);

			// Target session is still alive — IDOR didn't bypass the guard at the SQL level either.
			const target_list_after = await rpc_call({
				app: test_app.app,
				path: RPC_PATH,
				method: 'account_session_list',
				headers: target.create_session_headers()
			});
			assert.strictEqual(target_list_after.ok, true);
			const target_listed_after = target_list_after.ok
				? (target_list_after.result as { sessions: Array<{ id: string }> })
				: { sessions: [] };
			assert.strictEqual(
				target_listed_after.sessions.length,
				1,
				'target session still alive after cross-account revoke attempt'
			);

			// Failure-outcome audit fires under the first account_id with the
			// probed session_id in metadata — matches the id-mismatch shape.
			const failure_audits = audit_events.filter(
				(e) => e.event_type === 'session_revoke' && e.outcome === 'failure'
			);
			assert.strictEqual(failure_audits.length, 1);
			const meta = failure_audits[0]!.metadata as { session_id?: string };
			assert.strictEqual(meta.session_id, target_session_id);
			assert.strictEqual(
				failure_audits[0]!.account_id,
				test_app.backend.account.id,
				'audit pins the calling account, not the target'
			);
			await test_app.cleanup();
		});

		test('account_session_revoke_all closes the account', async () => {
			// `count` is always ≥ 1 on this surface — the caller is using the
			// session they're revoking. The "count: 0, close still fires"
			// contract is admin-only (admin can target any account, including
			// ones with no live sessions); the self-service surface can't
			// reach the count-zero branch from the public API.
			const { closer, calls } = create_recording_closer();
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs: make_create_route_specs(closer),
				db: get_db()
			});
			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: account_session_revoke_all_action_spec,
				params: undefined,
				headers: test_app.create_session_headers()
			});
			assert.strictEqual(res.ok, true);
			if (res.ok)
				assert.strictEqual(res.result.count, 1, 'bootstrap session was the only active session');
			assert.strictEqual(calls.length, 1);
			assert_close_call(calls[0], { kind: 'account', account_id: test_app.backend.account.id });
			await test_app.cleanup();
		});

		test('account_token_revoke closes the token socket on success', async () => {
			const { closer, calls } = create_recording_closer();
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs: make_create_route_specs(closer),
				db: get_db()
			});
			// Create a fresh token via the RPC surface so we have its id —
			// the test_app fixture's `api_token` is the raw token string only.
			const create_res = await rpc_call({
				app: test_app.app,
				path: RPC_PATH,
				method: 'account_token_create',
				params: { name: 'closer_target', scope: { kind: 'full' }, lifetime: { kind: 'eternal' } },
				headers: test_app.create_session_headers()
			});
			assert.strictEqual(create_res.ok, true);
			const created = create_res.ok ? (create_res.result as { id: string }) : { id: '' };
			const token_id = created.id;
			// `account_token_create` must NOT fire the closer — it's a
			// creation, not a revocation. Without this pin, a copy-paste
			// refactor that wired the closer into the create handler would
			// pass the revoke assertion below (`calls.length === 1` after
			// the reset) but silently emit a spurious close call for every
			// new token. The reset below would mask the regression.
			assert.strictEqual(calls.length, 0, 'token_create must NOT fire the closer');
			// Reset call log so we only capture the revoke's close.
			calls.length = 0;

			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: account_token_revoke_action_spec,
				params: { token_id },
				headers: test_app.create_session_headers()
			});
			assert.strictEqual(res.ok, true);
			// Pin `revoked: true` on the success path — without this, a
			// regression where the query returned `false` but the handler
			// still fired the close would pass (`calls.length === 1`) silently.
			if (res.ok) assert.strictEqual(res.result.revoked, true);
			assert.strictEqual(calls.length, 1);
			assert_close_call(calls[0], { kind: 'token', api_token_id: token_id });
			await test_app.cleanup();
		});

		test('account_token_revoke does NOT close on failure (id mismatch)', async () => {
			const { closer, calls } = create_recording_closer();
			const audit_events: Array<AuditLogEvent> = [];
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs: make_create_route_specs(closer),
				db: get_db(),
				audit_factory: (params) =>
					create_audit_emitter({ ...params, on_audit_event: (e) => audit_events.push(e) })
			});
			const bogus_token = 'tok_aaaaaaaaaaaa';
			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: account_token_revoke_action_spec,
				params: { token_id: bogus_token },
				headers: test_app.create_session_headers()
			});
			assert.strictEqual(res.ok, true);
			if (res.ok) assert.strictEqual(res.result.revoked, false);
			assert.strictEqual(calls.length, 0);
			// Symmetric to the `account_session_revoke` failure-audit pin above —
			// a regression that dropped close AND failure audit together would
			// otherwise pass.
			const failure_audits = audit_events.filter(
				(e) => e.event_type === 'token_revoke' && e.outcome === 'failure'
			);
			assert.strictEqual(failure_audits.length, 1);
			const meta = failure_audits[0]!.metadata as { token_id?: string };
			assert.strictEqual(meta.token_id, bogus_token);
			await test_app.cleanup();
		});

		test('account_token_revoke does NOT close on cross-account IDOR (real other-account token)', async () => {
			// Sibling to the id-mismatch test above. Same reasoning as the
			// `account_session_revoke` cross-account variant: the mismatch
			// case proves `revoked: false` when the row is missing; this
			// proves it when the row EXISTS but belongs to another account.
			// A regression that swapped `query_revoke_api_token_for_account`
			// for an unscoped variant would still pass the missing-row case
			// but would silently leak (and revoke) real other-account tokens.
			const { closer, calls } = create_recording_closer();
			const audit_events: Array<AuditLogEvent> = [];
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs: make_create_route_specs(closer),
				db: get_db(),
				audit_factory: (params) =>
					create_audit_emitter({ ...params, on_audit_event: (e) => audit_events.push(e) })
			});
			const target = await test_app.create_account({ username: 'crossaccttoken' });
			// Create a token on the target account so we have a real id to probe.
			const create_res = await rpc_call({
				app: test_app.app,
				path: RPC_PATH,
				method: 'account_token_create',
				params: { name: 'target_owned', scope: { kind: 'full' }, lifetime: { kind: 'eternal' } },
				headers: target.create_session_headers()
			});
			assert.strictEqual(create_res.ok, true);
			const created = create_res.ok ? (create_res.result as { id: string }) : { id: '' };
			const target_token_id = created.id;
			calls.length = 0;

			// First account attempts to revoke the target's token.
			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: account_token_revoke_action_spec,
				params: { token_id: target_token_id },
				headers: test_app.create_session_headers()
			});
			assert.strictEqual(res.ok, true);
			if (res.ok) assert.strictEqual(res.result.revoked, false);
			assert.strictEqual(calls.length, 0, 'closer must NOT fire on cross-account token revoke');

			// Target's token is still listed — IDOR didn't bypass the guard.
			const target_list = await rpc_call({
				app: test_app.app,
				path: RPC_PATH,
				method: 'account_token_list',
				headers: target.create_session_headers()
			});
			assert.strictEqual(target_list.ok, true);
			const target_listed = target_list.ok
				? (target_list.result as { tokens: Array<{ id: string }> })
				: { tokens: [] };
			assert.ok(
				target_listed.tokens.some((t) => t.id === target_token_id),
				'target token still present after cross-account revoke attempt'
			);

			const failure_audits = audit_events.filter(
				(e) => e.event_type === 'token_revoke' && e.outcome === 'failure'
			);
			assert.strictEqual(failure_audits.length, 1);
			const meta = failure_audits[0]!.metadata as { token_id?: string };
			assert.strictEqual(meta.token_id, target_token_id);
			assert.strictEqual(
				failure_audits[0]!.account_id,
				test_app.backend.account.id,
				'audit pins the calling account, not the target'
			);
			await test_app.cleanup();
		});
	});

	describe('admin_actions (revoke-all)', () => {
		test('admin_session_revoke_all closes the target account', async () => {
			const { closer, calls } = create_recording_closer();
			const audit_events: Array<AuditLogEvent> = [];
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs: make_create_route_specs(closer),
				db: get_db(),
				audit_factory: (params) =>
					create_audit_emitter({ ...params, on_audit_event: (e) => audit_events.push(e) })
			});
			// Create a second account to revoke against
			const target = await test_app.create_account({ username: 'closertarget' });
			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: admin_session_revoke_all_action_spec,
				params: { account_id: target.account.id },
				headers: test_app.create_session_headers()
			});
			assert.strictEqual(res.ok, true);
			assert.strictEqual(calls.length, 1);
			// The audit success-shape assertions below pin the row's
			// `target_account_id` + `metadata.count` so a refactor that dropped
			// either would surface.
			assert_close_call(calls[0], { kind: 'account', account_id: target.account.id });
			const success_audits = audit_events.filter(
				(e) => e.event_type === 'session_revoke_all' && e.outcome === 'success'
			);
			assert.strictEqual(success_audits.length, 1);
			assert.strictEqual(success_audits[0]!.target_account_id, target.account.id);
			const success_meta = success_audits[0]!.metadata as { count?: number };
			assert.strictEqual(typeof success_meta.count, 'number');
			await test_app.cleanup();
		});

		test('admin_token_revoke_all closes the target account', async () => {
			const { closer, calls } = create_recording_closer();
			const audit_events: Array<AuditLogEvent> = [];
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs: make_create_route_specs(closer),
				db: get_db(),
				audit_factory: (params) =>
					create_audit_emitter({ ...params, on_audit_event: (e) => audit_events.push(e) })
			});
			const target = await test_app.create_account({ username: 'closertarget2' });
			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: admin_token_revoke_all_action_spec,
				params: { account_id: target.account.id },
				headers: test_app.create_session_headers()
			});
			assert.strictEqual(res.ok, true);
			assert.strictEqual(calls.length, 1);
			assert_close_call(calls[0], { kind: 'account', account_id: target.account.id });
			// Mirror the session-revoke-all success-shape assertions above —
			// pin `target_account_id` populated and `metadata.count` set.
			const success_audits = audit_events.filter(
				(e) => e.event_type === 'token_revoke_all' && e.outcome === 'success'
			);
			assert.strictEqual(success_audits.length, 1);
			assert.strictEqual(success_audits[0]!.target_account_id, target.account.id);
			const success_meta = success_audits[0]!.metadata as {
				count?: number;
				credential_type?: string;
			};
			assert.strictEqual(typeof success_meta.count, 'number');
			// Pin the asymmetry vs `session_revoke_all`: the `token_revoke_all`
			// schema in `audit_log_schema.ts` deliberately omits `credential_type`
			// because only the admin handler emits this event_type (no self-
			// service counterpart), and admin handlers don't carry credential_type
			// in metadata. A copy-paste refactor that added the field to the
			// emit site (mirroring `session_revoke_all`) would also need to widen
			// the schema, and this assertion catches the half-applied refactor.
			assert.strictEqual(
				'credential_type' in success_meta,
				false,
				'admin token_revoke_all does not carry credential_type by design'
			);
			await test_app.cleanup();
		});

		test('admin_session_revoke_all does NOT close on account-not-found 404', async () => {
			const { closer, calls } = create_recording_closer();
			const audit_events: Array<AuditLogEvent> = [];
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs: make_create_route_specs(closer),
				db: get_db(),
				audit_factory: (params) =>
					create_audit_emitter({ ...params, on_audit_event: (e) => audit_events.push(e) })
			});
			const bogus_id = '00000000-0000-0000-0000-000000000000';
			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: admin_session_revoke_all_action_spec,
				params: { account_id: bogus_id as never },
				headers: test_app.create_session_headers()
			});
			assert.strictEqual(res.ok, false);
			assert.strictEqual(res.status, 404);
			assert.strictEqual(
				calls.length,
				0,
				'closer must not fire on the not-found path — closes attacker-guessable ids otherwise'
			);
			// Forensics shape per `admin_actions.ts::session_revoke_all_handler`:
			// `target_account_id` is null (FK forces it) and the probed id is
			// preserved under `metadata.attempted_account_id`. Pins the
			// documented contract so a refactor that drops the metadata write
			// (or accidentally writes the bogus id into the FK column) trips here.
			const failure_audits = audit_events.filter(
				(e) => e.event_type === 'session_revoke_all' && e.outcome === 'failure'
			);
			assert.strictEqual(failure_audits.length, 1);
			assert.strictEqual(failure_audits[0]!.target_account_id, null);
			const meta = failure_audits[0]!.metadata as {
				reason?: string;
				attempted_account_id?: string;
			};
			assert.strictEqual(meta.attempted_account_id, bogus_id);
			assert.strictEqual(meta.reason, ERROR_ACCOUNT_NOT_FOUND);
			await test_app.cleanup();
		});

		test('admin_token_revoke_all does NOT close on account-not-found 404', async () => {
			// Symmetric to the `admin_session_revoke_all` not-found test above.
			// Both handlers in `admin_actions.ts` share the same shape — pre-revoke
			// account-existence check, failure audit with null `target_account_id`,
			// `attempted_account_id` metadata, then throw — so a regression on
			// one would slip past the other's test without this companion case.
			const { closer, calls } = create_recording_closer();
			const audit_events: Array<AuditLogEvent> = [];
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs: make_create_route_specs(closer),
				db: get_db(),
				audit_factory: (params) =>
					create_audit_emitter({ ...params, on_audit_event: (e) => audit_events.push(e) })
			});
			const bogus_id = '00000000-0000-0000-0000-000000000000';
			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: admin_token_revoke_all_action_spec,
				params: { account_id: bogus_id as never },
				headers: test_app.create_session_headers()
			});
			assert.strictEqual(res.ok, false);
			assert.strictEqual(res.status, 404);
			assert.strictEqual(calls.length, 0);
			const failure_audits = audit_events.filter(
				(e) => e.event_type === 'token_revoke_all' && e.outcome === 'failure'
			);
			assert.strictEqual(failure_audits.length, 1);
			assert.strictEqual(failure_audits[0]!.target_account_id, null);
			const meta = failure_audits[0]!.metadata as {
				reason?: string;
				attempted_account_id?: string;
			};
			assert.strictEqual(meta.attempted_account_id, bogus_id);
			assert.strictEqual(meta.reason, ERROR_ACCOUNT_NOT_FOUND);
			await test_app.cleanup();
		});

		test('admin_session_revoke_all closes the target account when count is zero', async () => {
			// Pins the close-fires-when-count-zero contract: a target account
			// that exists but has no active sessions still triggers the
			// close. The handler returns count: 0 and the closer records a single
			// account-wide call. Without this test, a refactor that gated the
			// close on `if (count > 0)` (a plausible micro-optimization) would
			// pass every other admin test in this file (each of which seeds at
			// least one session via the higher-level `create_account` helper).
			const { closer, calls } = create_recording_closer();
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs: make_create_route_specs(closer),
				db: get_db()
			});
			// Bare DB account — no session, no token, no role_grant.
			const target = await create_test_account_with_actor(get_db(), {
				username: 'nolivesessions'
			});
			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: admin_session_revoke_all_action_spec,
				params: { account_id: target.account.id },
				headers: test_app.create_session_headers()
			});
			assert.strictEqual(res.ok, true);
			if (res.ok) assert.strictEqual(res.result.count, 0);
			assert.strictEqual(calls.length, 1, 'close fires unconditionally on the success path');
			assert_close_call(calls[0], { kind: 'account', account_id: target.account.id });
			await test_app.cleanup();
		});

		test('admin_token_revoke_all closes the target account when count is zero', async () => {
			// Symmetric to the `admin_session_revoke_all` zero-count test above.
			const { closer, calls } = create_recording_closer();
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs: make_create_route_specs(closer),
				db: get_db()
			});
			const target = await create_test_account_with_actor(get_db(), {
				username: 'nolivetokens'
			});
			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: admin_token_revoke_all_action_spec,
				params: { account_id: target.account.id },
				headers: test_app.create_session_headers()
			});
			assert.strictEqual(res.ok, true);
			if (res.ok) assert.strictEqual(res.result.count, 0);
			assert.strictEqual(calls.length, 1);
			assert_close_call(calls[0], { kind: 'account', account_id: target.account.id });
			await test_app.cleanup();
		});
	});

	describe('REST routes (logout / password)', () => {
		test('logout closes the connections of the session it ends, and no other', async () => {
			const { closer, calls } = create_recording_closer();
			const audit_events: Array<AuditLogEvent> = [];
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs: make_create_route_specs(closer),
				db: get_db(),
				audit_factory: (params) =>
					create_audit_emitter({ ...params, on_audit_event: (e) => audit_events.push(e) })
			});
			const session_hash = await current_session_hash(test_app);
			const logout_route = find_auth_route(test_app.route_specs, '/logout', 'POST');
			assert.ok(logout_route, 'logout route registered');
			const res = await test_app.app.request(logout_route.path, {
				method: 'POST',
				headers: test_app.create_session_headers({ 'content-type': 'application/json' }),
				body: null
			});
			assert.strictEqual(res.status, 200);
			assert.strictEqual(calls.length, 1, 'closer fired once');
			// Logout ends one credential, its session, so it closes only that
			// session's connections — the account's other sessions, its API
			// tokens and the daemon token stay valid, and so do their
			// connections. The Rust `account_logout` closes the same target.
			assert_close_call(calls[0], { kind: 'session', session_hash });
			// The row names the session it ended (`metadata.session_id`, as a
			// `session_revoke` row does), which is what the audit listeners close
			// by — the scope `logout` declares in `audit_event_revocation_scopes`
			// — so the handler's close and theirs converge.
			const logout_audits = audit_events.filter((e) => e.event_type === 'logout');
			assert.strictEqual(logout_audits.length, 1, 'logout emits exactly one logout audit row');
			assert.deepStrictEqual(logout_audits[0]!.metadata, { session_id: session_hash });
			const stray_session_revoke = audit_events.filter((e) => e.event_type === 'session_revoke');
			assert.strictEqual(
				stray_session_revoke.length,
				0,
				'logout must NOT emit a session_revoke event — see audit_event_revocation_scopes'
			);
			await test_app.cleanup();
		});

		test("logout's audit row alone closes only its session's connections", async () => {
			// The handler's own close is turned off (an empty `RealtimeCloser`
			// on the account routes), so every close here is the revocation guard's, made
			// on the `logout` row the server announces after the commit — the
			// backstop for a logout emitted by code that holds no closer.
			const registry = new ConnectionRegistry({ log });
			const test_app = await create_test_app({
				session_cookie_name,
				db: get_db(),
				// mounting the audit stream registers the guard on the backend's closer
				app_options: { audit_log_sse: true },
				create_route_specs: (ctx) => {
					ctx.deps.connection_closer.add(registry);
					return [
						...prefix_route_specs(
							'/api/account',
							create_account_route_specs(
								// an empty fan-out — the handler's close reaches nothing
								{ ...ctx.deps, connection_closer: create_realtime_closer() },
								{
									session_cookie_name,
									login_ip_rate_limiter: ctx.login_ip_rate_limiter,
									login_account_rate_limiter: ctx.login_account_rate_limiter,
									login_success_rate_limiter: ctx.login_success_rate_limiter,
									login_fail_floor_ms: 0
								}
							)
						),
						...create_rpc_endpoint({
							record_role_snapshot_refusal: null,
							notification_sender: ctx.deps.notification_sender,
							action_ip_rate_limiter: null,
							action_account_rate_limiter: null,
							action_mutation_rate_limiter: null,
							action_method_rate_limiters: new Map(),
							path: RPC_PATH,
							actions: create_account_actions(ctx.deps),
							log: ctx.deps.log
						})
					];
				}
			});
			const account_id = test_app.backend.account.id;
			const session_hash = await current_session_hash(test_app);
			const open = (identity: Parameters<typeof create_test_identity>[0]): FakeWs => {
				const socket = create_fake_ws();
				registry.add_connection(socket.ws, create_test_identity(identity));
				return socket;
			};
			const logged_out = open({ account_id, session_hash });
			const other_session = open({ account_id, session_hash: 'other-session-hash' });
			const bearer = open({ account_id, api_token_id: 'tok_otherotherot' });
			const daemon = open({ account_id });

			const res = await test_app.app.request('/api/account/logout', {
				method: 'POST',
				headers: test_app.create_session_headers({ 'content-type': 'application/json' }),
				body: null
			});
			assert.strictEqual(res.status, 200);

			assert.deepStrictEqual(logged_out.closes, [
				{ code: WS_CLOSE_SESSION_REVOKED, reason: WS_CLOSE_SESSION_REVOKED_REASON }
			]);
			assert.deepStrictEqual(other_session.closes, [], "another session's socket stays open");
			assert.deepStrictEqual(bearer.closes, [], 'a bearer socket stays open');
			assert.deepStrictEqual(daemon.closes, [], 'a daemon-token socket stays open');
			await test_app.cleanup();
		});

		test('password change closes all account sockets', async () => {
			const { closer, calls } = create_recording_closer();
			const audit_events: Array<AuditLogEvent> = [];
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs: make_create_route_specs(closer),
				db: get_db(),
				audit_factory: (params) =>
					create_audit_emitter({ ...params, on_audit_event: (e) => audit_events.push(e) })
			});
			const password_route = find_auth_route(test_app.route_specs, '/password', 'POST');
			assert.ok(password_route, 'password route registered');
			const res = await test_app.app.request(password_route.path, {
				method: 'POST',
				headers: {
					...test_app.create_session_headers(),
					'Content-Type': 'application/json'
				},
				body: JSON.stringify({
					current_password: DEFAULT_TEST_PASSWORD,
					new_password: 'new-test-password-xyz'
				})
			});
			assert.strictEqual(res.status, 200);
			assert.strictEqual(calls.length, 1, 'closer fired once for the account-wide revoke');
			assert_close_call(calls[0], { kind: 'account', account_id: test_app.backend.account.id });
			// Pin the defense-in-depth `credential_type` field on the
			// success-path audit metadata (see `docs/security.md`
			// §Credential-channel gating). A refactor that drops the field
			// from `account_routes.ts::password` would silently break
			// forensic visibility into which credential channel performed
			// the password change.
			const success_audits = audit_events.filter(
				(e) => e.event_type === 'password_change' && e.outcome === 'success'
			);
			assert.strictEqual(success_audits.length, 1);
			const meta = success_audits[0]!.metadata as {
				credential_type?: string;
				sessions_revoked?: number;
				tokens_revoked?: number;
			};
			assert.strictEqual(meta.credential_type, 'session');
			// Pin the cascade counts on the audit row — the API response
			// already carries them in the handler return, but the audit log is
			// the forensic record. A regression that dropped either field from
			// the success-path metadata would silently lose visibility into
			// the revoke-all cascade scale at audit-review time (the API
			// surface assertion lives separately in password_change.test.ts).
			assert.strictEqual(typeof meta.sessions_revoked, 'number');
			assert.strictEqual(typeof meta.tokens_revoked, 'number');
			// Bootstrap session is the only revocation target on a fresh
			// test_app — pin the exact value so a regression that double-
			// counted or short-circuited the revoke trips here.
			assert.strictEqual(meta.sessions_revoked, 1);
			assert.strictEqual(meta.tokens_revoked, 1, 'bootstrap also mints an api_token');
			await test_app.cleanup();
		});

		test('logout rejects a bearer-only caller (no session) → 403 credential_type_required', async () => {
			// Logout is session-gated (`credential_types: ['session']`, see
			// docs/security.md §Credential-channel gating): a bearer / daemon
			// token holds no session to end, so the dispatcher refuses it before
			// the handler runs — no socket close, no phantom `logout` audit row,
			// no misleading 200. Pins that the closer never fires on a credential
			// the gate rejects (it can't reach the close path at all).
			const { closer, calls } = create_recording_closer();
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs: make_create_route_specs(closer),
				db: get_db()
			});
			const logout_route = find_auth_route(test_app.route_specs, '/logout', 'POST');
			assert.ok(logout_route, 'logout route registered');
			const res = await test_app.app.request(logout_route.path, {
				method: 'POST',
				headers: test_app.create_bearer_headers({ 'content-type': 'application/json' }),
				body: null
			});
			assert.strictEqual(res.status, 403);
			const body = (await res.json()) as {
				error?: string;
				required_credential_types?: Array<string>;
			};
			assert.strictEqual(body.error, ERROR_CREDENTIAL_TYPE_REQUIRED);
			assert.deepStrictEqual(body.required_credential_types, ['session']);
			assert.strictEqual(
				calls.length,
				0,
				'closer must not fire when the credential gate refuses the caller'
			);
			await test_app.cleanup();
		});

		test('password change does NOT close on wrong-password 401', async () => {
			const { closer, calls } = create_recording_closer();
			const audit_events: Array<AuditLogEvent> = [];
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs: make_create_route_specs(closer),
				db: get_db(),
				audit_factory: (params) =>
					create_audit_emitter({ ...params, on_audit_event: (e) => audit_events.push(e) })
			});
			const password_route = find_auth_route(test_app.route_specs, '/password', 'POST');
			assert.ok(password_route, 'password route registered');
			const res = await test_app.app.request(password_route.path, {
				method: 'POST',
				headers: {
					...test_app.create_session_headers(),
					'Content-Type': 'application/json'
				},
				body: JSON.stringify({
					current_password: 'wrong-password-xx',
					new_password: 'new-test-password-xyz'
				})
			});
			assert.strictEqual(res.status, 401);
			assert.strictEqual(calls.length, 0, 'closer must not fire on wrong-password failure');
			// Pin the failure audit so a regression that dropped both the
			// close AND the failure audit would surface here. `credential_type`
			// is the defense-in-depth field from `docs/security.md` §Credential-
			// channel gating — present on every outcome of `password_change`.
			const failure_audits = audit_events.filter(
				(e) => e.event_type === 'password_change' && e.outcome === 'failure'
			);
			assert.strictEqual(failure_audits.length, 1);
			const meta = failure_audits[0]!.metadata as { credential_type?: string };
			assert.strictEqual(meta.credential_type, 'session');
			await test_app.cleanup();
		});
	});

	describe('standard_rpc_actions bundle closes through deps.connection_closer', () => {
		// The per-factory tests above exercise `create_account_actions` and
		// `create_admin_actions` directly. The `create_standard_rpc_actions`
		// bundle hands its `deps` to all three sub-factories — admin + account
		// read `connection_closer` off it, role-grant-offer ignores it. A
		// refactor to per-sub-factory dep picks that forgot to thread
		// `connection_closer` would silently disable the closes for consumers
		// using the bundle. Two assertions — one account-side, one admin-side —
		// guard against asymmetric regressions where only one of the two
		// sub-factory threads breaks.
		test('account + admin handlers both fire the closer when wired via the bundle', async () => {
			const { closer, calls } = create_recording_closer();
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs: (ctx: AppServerContext): Array<RouteSpec> => {
					ctx.deps.connection_closer.add(closer);
					return [
						...prefix_route_specs(
							'/api/account',
							create_account_route_specs(ctx.deps, {
								session_cookie_name,
								login_ip_rate_limiter: ctx.login_ip_rate_limiter,
								login_account_rate_limiter: ctx.login_account_rate_limiter,
								login_success_rate_limiter: ctx.login_success_rate_limiter,
								login_fail_floor_ms: 0
							})
						),
						...create_rpc_endpoint({
							record_role_snapshot_refusal: null,
							notification_sender: ctx.deps.notification_sender,
							action_ip_rate_limiter: null,
							action_account_rate_limiter: null,
							action_mutation_rate_limiter: null,
							action_method_rate_limiters: new Map(),
							path: RPC_PATH,
							actions: create_standard_rpc_actions(ctx.deps, { login_account_rate_limiter: null }),
							log: ctx.deps.log
						})
					];
				},
				db: get_db()
			});

			// admin-side first — exercises the admin sub-factory's option
			// thread. Run before the account-side revoke because the latter
			// kills the bootstrap session this admin call authenticates with.
			// Catches the asymmetric regression where the admin sub-factory
			// drops `connection_closer` while the account side keeps it.
			const target = await test_app.create_account({ username: 'bundleadmintarget' });
			const admin_res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: admin_session_revoke_all_action_spec,
				params: { account_id: target.account.id },
				headers: test_app.create_session_headers()
			});
			assert.strictEqual(admin_res.ok, true);
			assert.strictEqual(
				calls.length,
				1,
				'standard bundle wired closer into admin_session_revoke_all'
			);
			assert_close_call(calls[0], { kind: 'account', account_id: target.account.id });

			// account-side: discover the bootstrap session id, then revoke
			// it. Sits after the admin call because revoking the bootstrap
			// session invalidates `create_session_headers()` for any
			// subsequent admin call.
			calls.length = 0;
			const list_res = await rpc_call({
				app: test_app.app,
				path: RPC_PATH,
				method: 'account_session_list',
				headers: test_app.create_session_headers()
			});
			assert.strictEqual(list_res.ok, true);
			const listed = list_res.ok
				? (list_res.result as { sessions: Array<{ id: string }> })
				: { sessions: [] };
			const session_id = listed.sessions[0]!.id;

			const account_res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: account_session_revoke_action_spec,
				params: { session_id: session_id as never },
				headers: test_app.create_session_headers()
			});
			assert.strictEqual(account_res.ok, true);
			assert.strictEqual(
				calls.length,
				1,
				'standard bundle wired closer into account_session_revoke'
			);
			assert_close_call(calls[0], { kind: 'session', session_hash: session_id });

			await test_app.cleanup();
		});
	});

	describe('every revocation site', () => {
		// Each site is driven four ways against one harness: the close lands
		// after the commit, a thrown handler closes nothing, a failed audit
		// write still closes, and the close reaches a real socket and a real
		// stream (asserted inside the first and third).

		/** One close, as its `ConnectionCloser` call saw the world. */
		interface ProbedClose {
			target: ConnectionCloseTarget;
			/** Transactions open on the request's `Db` when the close was called. */
			open_transactions: number;
			/** Whether a pool read, issued when the close was called, saw the revocation. */
			committed: Promise<boolean>;
		}

		/** The identity a site's connection opens under. */
		interface VictimIdentity {
			account_id: Uuid;
			session_hash?: string;
			api_token_id?: string;
			required_roles?: Array<string>;
		}

		/** A live connection of one identity, on both transports. */
		interface LiveConnection {
			ws: FakeWs;
			stream: SseStream<SseNotification> & { closed: boolean };
		}

		interface SiteHarness {
			test_app: TestApp;
			/** The raw pool — a read here is outside every request transaction. */
			db: Db;
			/** The gate the backend's `Db` runs through — its stall holds a pool write. */
			gated: GatedDb;
			closes: Array<ProbedClose>;
			/**
			 * Open a connection of `identity` on the real registry and the real
			 * audit stream registry. `required_roles` gates the socket's endpoint;
			 * the stream is gated on the audit stream's role (`audit_role`).
			 */
			connect: (identity: VictimIdentity) => LiveConnection;
			/** The role the audit stream registry is gated on. */
			audit_role: string;
			/** Failure injection, off until a test flips it. */
			failing: {
				/** The handler's next success `audit.emit` throws — the handler fails after its revoke. */
				emit: boolean;
				/**
				 * The audit INSERT rejects: a fail-open pool write is lost, and an
				 * in-transaction write fails the handler.
				 */
				audit_write: boolean;
				/** The probed close throws, after recording itself — one registry failing. */
				close: boolean;
			};
			/** What "the revocation committed" means for the site under test. */
			committed: { read: ((db: Db) => Promise<boolean>) | null };
		}

		const create_site_harness = async (
			db: Db,
			options: { max_sessions?: number; max_tokens?: number } = {}
		): Promise<SiteHarness> => {
			const gated: GatedDb = create_gated_db(db);
			const closes: Array<ProbedClose> = [];
			const failing = { emit: false, audit_write: false, close: false };
			const committed: SiteHarness['committed'] = { read: null };
			// the app's shutdown is the one legitimate caller of
			// `close_all_connections`; set ahead of each way the app is closed
			let shutting_down = false;
			const probe: ConnectionCloser = {
				close_connections: (target) => {
					closes.push({
						target,
						open_transactions: gated.open_transactions(),
						committed: committed.read ? committed.read(db) : Promise.resolve(false)
					});
					if (failing.close) throw new Error('injected close failure');
					return 0;
				},
				close_all_connections: () => {
					if (!shutting_down) throw new Error('a revocation never closes every connection');
					return 0;
				}
			};
			const registry = new ConnectionRegistry({ log });
			const test_app = await create_test_app({
				session_cookie_name,
				db: gated.db,
				// `create_app_server` adds the audit stream registry to the
				// backend's closer; the registry is added by hand below, the way
				// a `ws_endpoints` mount adds its own
				app_options: { audit_log_sse: true },
				create_route_specs: (ctx) => {
					ctx.deps.connection_closer.add(registry);
					return make_create_route_specs(probe, options)(ctx);
				},
				audit_factory: ({ db: pool, log: audit_log }) =>
					create_audit_emitter({
						// the emitter's own pool handle, so its INSERT can be failed
						// without touching the handlers' queries
						db: new Db({
							client: {
								query: (text, values) =>
									failing.audit_write && text.includes('INSERT INTO audit_log')
										? Promise.reject(new Error('audit write failed'))
										: pool.client.query(text, values)
							},
							transaction: (fn) => pool.transaction(fn)
						}),
						log: audit_log,
						emit_decorator: (inner) => (ctx, input) => {
							if (failing.emit && input.outcome !== 'failure') {
								throw new Error('injected handler failure');
							}
							// a success row inside a transaction is written through the
							// request's `db`, so its INSERT is failed there
							if (failing.audit_write && ctx.db.in_transaction) {
								const tx = ctx.db;
								return inner(
									{
										...ctx,
										db: new Db({
											client: {
												query: (text, values) =>
													text.includes('INSERT INTO audit_log')
														? Promise.reject(new Error('audit write failed'))
														: tx.client.query(text, values)
											},
											transaction: no_nested_transaction
										})
									},
									input
								);
							}
							return inner(ctx, input);
						}
					})
			});
			// `create_test_app` closes the app in an `onTestFinished` hook it
			// registered first, so this one, registered after it, runs ahead of
			// that close; a test closing it itself goes through `cleanup` below
			onTestFinished(() => {
				shutting_down = true;
			});
			const sse = require_audit_sse(test_app.server);
			return {
				test_app: {
					...test_app,
					cleanup: () => {
						shutting_down = true;
						return test_app.cleanup();
					}
				},
				db,
				gated,
				closes,
				failing,
				committed,
				audit_role: sse.required_role,
				connect: (identity) => {
					const ws = create_fake_ws();
					registry.add_connection(
						ws.ws,
						create_test_identity({
							session_hash: identity.session_hash ?? null,
							account_id: identity.account_id,
							api_token_id: identity.api_token_id ?? null,
							required_roles: identity.required_roles ?? []
						})
					);
					const stream = create_mock_stream<SseNotification>();
					sse.registry.subscribe(stream, {
						scope: identity.session_hash,
						groups: identity.api_token_id
							? [identity.account_id, identity.api_token_id]
							: [identity.account_id]
					});
					return { ws, stream };
				}
			};
		};

		const exists = async (db: Db, sql: string, params: Array<unknown>): Promise<boolean> =>
			(await db.query(sql, params)).length > 0;

		const session_ids = async (h: SiteHarness): Promise<Array<string>> => {
			const res = await rpc_call({
				app: h.test_app.app,
				path: RPC_PATH,
				method: 'account_session_list',
				headers: h.test_app.create_session_headers()
			});
			assert.strictEqual(res.ok, true);
			return res.ok
				? (res.result as { sessions: Array<{ id: string }> }).sessions.map((s) => s.id)
				: [];
		};

		const token_ids = async (h: SiteHarness): Promise<Array<string>> => {
			const res = await rpc_call({
				app: h.test_app.app,
				path: RPC_PATH,
				method: 'account_token_list',
				headers: h.test_app.create_session_headers()
			});
			assert.strictEqual(res.ok, true);
			return res.ok
				? (res.result as { tokens: Array<{ id: string }> }).tokens.map((t) => t.id)
				: [];
		};

		const rpc = async (h: SiteHarness, method: string, params?: unknown): Promise<boolean> =>
			(
				await rpc_call({
					app: h.test_app.app,
					path: RPC_PATH,
					method,
					params,
					headers: h.test_app.create_session_headers()
				})
			).ok;

		/** What one site revokes and how to drive it. */
		interface Arranged {
			/** The connection identity the revocation must close. */
			victim: VictimIdentity;
			expected: ConnectionCloseTarget;
			/** True once the revocation is visible to a read through the pool. */
			committed: (db: Db) => Promise<boolean>;
			/** Make the revoking request; resolves whether it succeeded. */
			act: () => Promise<boolean>;
		}

		interface Site {
			name: string;
			max_sessions?: number;
			max_tokens?: number;
			/**
			 * The site writes no revocation audit row (a cap eviction), so the
			 * revocation guard has nothing to repeat: the handler's close is the
			 * only one.
			 */
			no_revocation_row?: boolean;
			arrange: (h: SiteHarness) => Promise<Arranged>;
		}

		const keeper_id = (h: SiteHarness): Uuid => h.test_app.backend.account.id;

		const no_sessions = (db: Db, account_id: Uuid): Promise<boolean> =>
			exists(db, 'SELECT 1 FROM auth_session WHERE account_id = $1', [account_id]).then((v) => !v);

		const no_tokens = (db: Db, account_id: Uuid): Promise<boolean> =>
			exists(db, 'SELECT 1 FROM api_token WHERE account_id = $1', [account_id]).then((v) => !v);

		/** The account's active global grant of `role`. */
		const global_grant = async (
			db: Db,
			account_id: Uuid,
			role: string
		): Promise<{ id: Uuid; actor_id: Uuid }> => {
			const [grant] = await db.query<{ id: Uuid; actor_id: Uuid }>(
				`SELECT rg.id, rg.actor_id FROM role_grant rg JOIN actor a ON a.id = rg.actor_id
				 WHERE a.account_id = $1 AND rg.role = $2 AND rg.scope_id IS NULL AND rg.revoked_at IS NULL`,
				[account_id, role]
			);
			assert.ok(grant, `the account holds a global ${role} grant`);
			return grant;
		};

		const grant_revoked = (db: Db, role_grant_id: Uuid): Promise<boolean> =>
			exists(db, 'SELECT 1 FROM role_grant WHERE id = $1 AND revoked_at IS NOT NULL', [
				role_grant_id
			]);

		const sites: Array<Site> = [
			{
				name: 'account_session_revoke',
				arrange: async (h) => {
					const [session_id] = await session_ids(h);
					assert.ok(session_id);
					return {
						victim: { account_id: keeper_id(h), session_hash: session_id },
						expected: { kind: 'session', session_hash: session_id },
						committed: async (db) =>
							!(await exists(db, 'SELECT 1 FROM auth_session WHERE id = $1', [session_id])),
						act: () => rpc(h, 'account_session_revoke', { session_id })
					};
				}
			},
			{
				name: 'account_session_revoke_all',
				arrange: async (h) => {
					const [session_id] = await session_ids(h);
					return {
						victim: { account_id: keeper_id(h), session_hash: session_id },
						expected: { kind: 'account', account_id: keeper_id(h) },
						committed: (db) => no_sessions(db, keeper_id(h)),
						act: () => rpc(h, 'account_session_revoke_all')
					};
				}
			},
			{
				name: 'account_token_revoke',
				arrange: async (h) => {
					const [token_id] = await token_ids(h);
					assert.ok(token_id);
					return {
						victim: { account_id: keeper_id(h), api_token_id: token_id },
						expected: { kind: 'token', api_token_id: token_id },
						committed: async (db) =>
							!(await exists(db, 'SELECT 1 FROM api_token WHERE id = $1', [token_id])),
						act: () => rpc(h, 'account_token_revoke', { token_id })
					};
				}
			},
			{
				// the token cap: minting one past it evicts the oldest, whose
				// connections must end with it
				name: 'account_token_create (cap eviction)',
				no_revocation_row: true,
				max_tokens: 1,
				arrange: async (h) => {
					const [evicted_id] = await token_ids(h);
					assert.ok(evicted_id);
					return {
						victim: { account_id: keeper_id(h), api_token_id: evicted_id },
						expected: { kind: 'token', api_token_id: evicted_id },
						committed: async (db) =>
							!(await exists(db, 'SELECT 1 FROM api_token WHERE id = $1', [evicted_id])),
						act: () =>
							rpc(h, 'account_token_create', {
								name: 'one past the cap',
								scope: { kind: 'full' },
								lifetime: { kind: 'eternal' }
							})
					};
				}
			},
			{
				name: 'admin_session_revoke_all',
				arrange: async (h) => {
					const target = await h.test_app.create_account({ username: 'site_target' });
					return {
						victim: { account_id: target.account.id, session_hash: 'target-session-hash' },
						expected: { kind: 'account', account_id: target.account.id },
						committed: (db) => no_sessions(db, target.account.id),
						act: () => rpc(h, 'admin_session_revoke_all', { account_id: target.account.id })
					};
				}
			},
			{
				name: 'admin_token_revoke_all',
				arrange: async (h) => {
					const target = await h.test_app.create_account({ username: 'site_target' });
					return {
						victim: { account_id: target.account.id, api_token_id: 'tok_targettarget' },
						expected: { kind: 'account', account_id: target.account.id },
						committed: (db) => no_tokens(db, target.account.id),
						act: () => rpc(h, 'admin_token_revoke_all', { account_id: target.account.id })
					};
				}
			},
			{
				name: 'account_delete',
				arrange: async (h) => {
					const target = await h.test_app.create_account({ username: 'site_target' });
					return {
						victim: { account_id: target.account.id, session_hash: 'target-session-hash' },
						expected: { kind: 'account', account_id: target.account.id },
						committed: (db) =>
							exists(db, 'SELECT 1 FROM account WHERE id = $1 AND deleted_at IS NOT NULL', [
								target.account.id
							]),
						act: () => rpc(h, 'account_delete', { account_id: target.account.id })
					};
				}
			},
			{
				name: 'account_purge',
				arrange: async (h) => {
					const target = await h.test_app.create_account({ username: 'site_target' });
					return {
						victim: { account_id: target.account.id, session_hash: 'target-session-hash' },
						expected: { kind: 'account', account_id: target.account.id },
						committed: async (db) =>
							!(await exists(db, 'SELECT 1 FROM account WHERE id = $1', [target.account.id])),
						// purge is gated to the daemon-token credential, which the
						// middleware discards beside an `Origin` header
						act: async () =>
							(
								await rpc_call({
									app: h.test_app.app,
									path: RPC_PATH,
									method: 'account_purge',
									params: { account_id: target.account.id, confirm: true },
									suppress_default_origin: true,
									headers: h.test_app.create_daemon_token_headers()
								})
							).ok
					};
				}
			},
			{
				name: 'POST /logout',
				arrange: async (h) => {
					const [session_id] = await session_ids(h);
					assert.ok(session_id);
					return {
						victim: { account_id: keeper_id(h), session_hash: session_id },
						// the session it ends, never the account: the sibling — another
						// session of the account — stays open
						expected: { kind: 'session', session_hash: session_id },
						committed: async (db) =>
							!(await exists(db, 'SELECT 1 FROM auth_session WHERE id = $1', [session_id])),
						act: async () =>
							(
								await h.test_app.app.request('/api/account/logout', {
									method: 'POST',
									headers: h.test_app.create_session_headers({
										'content-type': 'application/json'
									}),
									body: null
								})
							).ok
					};
				}
			},
			{
				name: 'POST /password',
				arrange: async (h) => {
					const [session_id] = await session_ids(h);
					return {
						victim: { account_id: keeper_id(h), session_hash: session_id },
						expected: { kind: 'account', account_id: keeper_id(h) },
						committed: async (db) =>
							(await no_sessions(db, keeper_id(h))) && (await no_tokens(db, keeper_id(h))),
						act: async () =>
							(
								await h.test_app.app.request('/api/account/password', {
									method: 'POST',
									headers: {
										...h.test_app.create_session_headers(),
										'Content-Type': 'application/json'
									},
									body: JSON.stringify({
										current_password: DEFAULT_TEST_PASSWORD,
										new_password: 'new-test-password-xyz'
									})
								})
							).ok
					};
				}
			},
			{
				// the session cap: a login past it evicts the oldest session, whose
				// connections must end with it
				name: 'POST /login (cap eviction)',
				no_revocation_row: true,
				max_sessions: 1,
				arrange: async (h) => {
					const [evicted_hash] = await session_ids(h);
					assert.ok(evicted_hash);
					return {
						victim: { account_id: keeper_id(h), session_hash: evicted_hash },
						expected: { kind: 'session', session_hash: evicted_hash },
						committed: async (db) =>
							!(await exists(db, 'SELECT 1 FROM auth_session WHERE id = $1', [evicted_hash])),
						act: async () =>
							(
								await h.test_app.app.request('/api/account/login', {
									method: 'POST',
									headers: create_test_request_headers({
										'Content-Type': 'application/json'
									}),
									body: JSON.stringify({ username: 'keeper', password: DEFAULT_TEST_PASSWORD })
								})
							).ok
					};
				}
			},
			{
				// an admin revoking another account's global `admin`: the role the
				// audit stream is gated on, so the account's streams end with its
				// role-gated sockets
				name: 'role_grant_revoke',
				arrange: async (h) => {
					const target = await h.test_app.create_account({
						username: 'site_target',
						roles: [ROLE_ADMIN]
					});
					const grant = await global_grant(h.db, target.account.id, ROLE_ADMIN);
					return {
						victim: {
							account_id: target.account.id,
							session_hash: 'target-session-hash',
							required_roles: [ROLE_ADMIN]
						},
						expected: { kind: 'role', account_id: target.account.id, role: ROLE_ADMIN },
						committed: (db) => grant_revoked(db, grant.id),
						act: () =>
							rpc(h, 'role_grant_revoke', { role_grant_id: grant.id, actor_id: grant.actor_id })
					};
				}
			},
			{
				// an admin revoking another account's global app role: a role the
				// audit stream is not gated on, so only the role-gated socket ends —
				// and the close names the revoked grant's role, not a fixed one
				name: 'role_grant_revoke (app role)',
				arrange: async (h) => {
					const target = await h.test_app.create_account({ username: 'site_target' });
					const grant = await query_create_role_grant(
						{ db: h.db },
						{ actor_id: target.actor.id, role: APP_ROLE, expires_at: null, granted_by: null }
					);
					return {
						victim: {
							account_id: target.account.id,
							session_hash: 'target-session-hash',
							required_roles: [APP_ROLE]
						},
						expected: { kind: 'role', account_id: target.account.id, role: APP_ROLE },
						committed: (db) => grant_revoked(db, grant.id),
						act: () =>
							rpc(h, 'role_grant_revoke', { role_grant_id: grant.id, actor_id: target.actor.id })
					};
				}
			},
			{
				// the caller disabling its own self-service role: a role the audit
				// stream is not gated on, so only the role-gated socket ends
				name: 'self_service_role_set (disable)',
				arrange: async (h) => {
					assert.strictEqual(
						await rpc(h, 'self_service_role_set', { role: SELF_SERVICE_ROLE, enabled: true }),
						true
					);
					const grant = await global_grant(h.db, keeper_id(h), SELF_SERVICE_ROLE);
					return {
						victim: {
							account_id: keeper_id(h),
							session_hash: 'keeper-session-hash',
							required_roles: [SELF_SERVICE_ROLE]
						},
						expected: { kind: 'role', account_id: keeper_id(h), role: SELF_SERVICE_ROLE },
						committed: (db) => grant_revoked(db, grant.id),
						act: () => rpc(h, 'self_service_role_set', { role: SELF_SERVICE_ROLE, enabled: false })
					};
				}
			}
		];

		/** Arrange a site and open its victim, a sibling under another credential, and a bystander. */
		const arrange_site = async (
			site: Site,
			db: Db
		): Promise<{
			h: SiteHarness;
			arranged: Arranged;
			victim: LiveConnection;
			sibling: LiveConnection;
			bystander: LiveConnection;
		}> => {
			const h = await create_site_harness(db, site);
			const arranged = await site.arrange(h);
			h.committed.read = arranged.committed;
			const bystander_account = await h.test_app.create_account({ username: 'site_bystander' });
			return {
				h,
				arranged,
				victim: h.connect(arranged.victim),
				// same account, a credential the site does not name
				sibling: h.connect({
					account_id: arranged.victim.account_id,
					session_hash: 'sibling-session-hash'
				}),
				bystander: h.connect({
					account_id: bystander_account.account.id,
					session_hash: 'bystander-session-hash'
				})
			};
		};

		const assert_closed = (connection: LiveConnection, label: string): void => {
			assert.deepStrictEqual(
				connection.ws.closes,
				[{ code: WS_CLOSE_SESSION_REVOKED, reason: WS_CLOSE_SESSION_REVOKED_REASON }],
				`${label}: the socket closed with the revocation code`
			);
			assert.ok(connection.stream.closed, `${label}: the stream closed`);
		};

		const assert_open = (connection: LiveConnection, label: string): void => {
			assert.deepStrictEqual(connection.ws.closes, [], `${label}: the socket stays open`);
			assert.ok(!connection.stream.closed, `${label}: the stream stays open`);
		};

		/**
		 * The close the site made, the connections it ended, and the ones it left.
		 *
		 * The probe is a member of the backend's closer, so the revocation guard
		 * the server registers on that closer repeats the handler's close when the
		 * audit row is announced: two closes of the same target, or the handler's
		 * alone when no row was announced (`only_handler`).
		 */
		const assert_site_closed = (
			h: SiteHarness,
			arranged: Arranged,
			connections: { victim: LiveConnection; sibling: LiveConnection; bystander: LiveConnection },
			only_handler = false
		): void => {
			const { closes } = h;
			if (only_handler) assert.strictEqual(closes.length, 1, 'the handler closed, alone');
			else assert.strictEqual(closes.length, 2, "the handler's close and the guard's repeat");
			for (const close of closes) {
				assert_close_call(close.target, arranged.expected);
			}
			const { expected } = arranged;
			if (expected.kind === 'role') {
				// the role-gated socket closes with the permission code, the
				// credential still good; the account's streams end only when the
				// stream's gate is the revoked role, the sibling's included, and
				// the sibling's ungated socket stays
				assert.deepStrictEqual(
					connections.victim.ws.closes,
					[{ code: WS_CLOSE_PERMISSION_REVOKED, reason: WS_CLOSE_PERMISSION_REVOKED_REASON }],
					'victim: the role-gated socket closed with the permission code'
				);
				const stream_gated = expected.role === h.audit_role;
				for (const [label, connection] of [
					['victim', connections.victim],
					['sibling', connections.sibling]
				] as const) {
					assert.strictEqual(
						connection.stream.closed,
						stream_gated,
						`${label}: the stream ${stream_gated ? 'closed' : 'stays open'}`
					);
				}
				assert.deepStrictEqual(connections.sibling.ws.closes, [], 'sibling: the socket stays open');
			} else {
				assert_closed(connections.victim, 'victim');
				// an account-wide close takes the sibling with it; a session- or
				// token-scoped one must not
				if (expected.kind === 'account') assert_closed(connections.sibling, 'sibling');
				else assert_open(connections.sibling, 'sibling');
			}
			assert_open(connections.bystander, 'bystander');
		};

		for (const site of sites) {
			describe(site.name, () => {
				test('closes after its transaction commits', async () => {
					const { h, arranged, ...connections } = await arrange_site(site, get_db());

					assert.strictEqual(await arranged.act(), true);

					assert_site_closed(h, arranged, connections, site.no_revocation_row);
					for (const close of h.closes) {
						assert.strictEqual(
							close.open_transactions,
							0,
							'the close ran with no transaction open — after the commit'
						);
						assert.strictEqual(
							await close.committed,
							true,
							'a pool read made when the close ran saw the revocation'
						);
					}
					await h.test_app.cleanup();
				});

				test('a handler that throws closes nothing', async () => {
					expect_logged_error('Error: injected handler failure');
					const { h, arranged, ...connections } = await arrange_site(site, get_db());

					h.failing.emit = true;
					assert.strictEqual(await arranged.act(), false, 'the request failed');
					h.failing.emit = false;

					assert.deepStrictEqual(h.closes, [], 'no close for a revocation that rolled back');
					assert.strictEqual(await arranged.committed(h.db), false, 'and nothing was revoked');
					assert_open(connections.victim, 'victim');
					assert_open(connections.sibling, 'sibling');
					assert_open(connections.bystander, 'bystander');
					await h.test_app.cleanup();
				});

				test('a failed commit still closes', async () => {
					expect_logged_error('injected commit failure');
					const { h, arranged, ...connections } = await arrange_site(site, get_db());

					const held = h.gated.hold_commit();
					const acting = arranged.act();
					await held.reached;
					held.fail(new Error('injected commit failure'));
					assert.strictEqual(await acting, false, 'the request failed');
					assert.strictEqual(await arranged.committed(h.db), false, 'and nothing was revoked');

					// a commit with no answer may have landed: the handler's close
					// runs anyway, alone — the audit row's announcement, which the
					// guard repeats it on, is discarded with every other effect
					assert_site_closed(h, arranged, connections, true);
					await h.test_app.cleanup();
				});

				test('a close that throws after the commit still answers and still closes the rest', async () => {
					expect_logged_error('Error: injected close failure');
					const { h, arranged, ...connections } = await arrange_site(site, get_db());

					h.failing.close = true;
					// one registry failing to close must not fail a revocation that
					// committed: the response, the audit row, and the other
					// transports' closes all still follow it
					assert.strictEqual(await arranged.act(), true, 'the committed revocation still answers');
					h.failing.close = false;

					assert.strictEqual(await arranged.committed(h.db), true, 'the revocation stands');
					assert_site_closed(h, arranged, connections, site.no_revocation_row);
					await h.test_app.cleanup();
				});

				test('a failed audit write rolls the revocation back and closes nothing', async () => {
					expect_logged_error('Error: audit write failed');
					const { h, arranged, ...connections } = await arrange_site(site, get_db());

					// the success row is written in the request transaction, so its
					// INSERT failing fails the handler and takes the revocation with it
					h.failing.audit_write = true;
					assert.strictEqual(await arranged.act(), false, 'the request failed');
					h.failing.audit_write = false;
					assert.strictEqual(get_audit_write_failures(), 0, 'no pool write was lost');

					assert.deepStrictEqual(h.closes, [], 'no close for a revocation that rolled back');
					assert.strictEqual(
						await arranged.committed(h.db),
						false,
						'the revocation rolled back with its row'
					);
					assert_open(connections.victim, 'victim');
					assert_open(connections.sibling, 'sibling');
					assert_open(connections.bystander, 'bystander');
					await h.test_app.cleanup();
				});
			});
		}

		test('a scoped role_grant_revoke closes nothing', async () => {
			// a role gate admits on global grants alone, so revoking a scoped grant
			// leaves a socket gated on the role open — here the account still
			// holds the role globally, so a close would take a connection the
			// gate still admits
			const h = await create_site_harness(get_db());
			const target = await h.test_app.create_account({ username: 'site_target' });
			const grant = (scope_id: Uuid | null) =>
				query_create_role_grant(
					{ db: h.db },
					{
						actor_id: target.actor.id,
						role: APP_ROLE,
						scope_kind: scope_id ? 'classroom' : null,
						scope_id,
						expires_at: null,
						granted_by: null
					}
				);
			await grant(null);
			const scoped = await grant(create_uuid());
			const victim = h.connect({
				account_id: target.account.id,
				session_hash: 'target-session-hash',
				required_roles: [APP_ROLE]
			});

			assert.strictEqual(
				await rpc(h, 'role_grant_revoke', { role_grant_id: scoped.id, actor_id: target.actor.id }),
				true
			);

			assert.strictEqual(await grant_revoked(h.db, scoped.id), true, 'the scoped grant is revoked');
			assert.deepStrictEqual(h.closes, [], 'no close for a scoped grant');
			assert_open(victim, 'victim');
			await h.test_app.cleanup();
		});
	});

	describe('a hand-mounted role-gated endpoint with no revocation guard', () => {
		// `create_app_server` registers the revocation guard only when it mounts
		// a WS endpoint or the audit stream, so an endpoint mounted with
		// `register_action_ws` beside it has no guard to close on a role row. The
		// registry joins `deps.connection_closer`, which is what the role revokes
		// close through themselves.
		test('a self-service disable closes the role-gated socket', async () => {
			const { closer, calls } = create_recording_closer();
			const test_app = await create_test_app({
				session_cookie_name,
				db: get_db(),
				create_route_specs: make_create_route_specs(closer)
			});
			const { deps } = test_app.backend;
			const account_id = test_app.backend.account.id;
			const call = async (method: string, params?: unknown): Promise<boolean> =>
				(
					await rpc_call({
						app: test_app.app,
						path: RPC_PATH,
						method,
						params,
						headers: test_app.create_session_headers()
					})
				).ok;
			assert.strictEqual(
				await call('self_service_role_set', { role: SELF_SERVICE_ROLE, enabled: true }),
				true
			);
			const sessions = await rpc_call({
				app: test_app.app,
				path: RPC_PATH,
				method: 'account_session_list',
				headers: test_app.create_session_headers()
			});
			assert.ok(sessions.ok);
			const session_hash = (sessions.result as { sessions: Array<{ id: string }> }).sessions[0]?.id;
			assert.ok(session_hash);

			const stub = create_stub_upgrade();
			register_action_ws({
				record_role_snapshot_refusal: null,
				inbound_budget: new InboundBytesBudget(),
				notification_sender: noop_notification_sender,
				action_ip_rate_limiter: null,
				action_account_rate_limiter: null,
				action_mutation_rate_limiter: null,
				action_method_rate_limiters: new Map(),
				path: '/ws',
				app: new Hono(),
				upgradeWebSocket: stub.upgradeWebSocket,
				allowed_origins: [],
				actions: create_account_actions(deps),
				db: deps.db,
				connection_closer: deps.connection_closer,
				request_tracker: null,
				required_roles: [SELF_SERVICE_ROLE],
				receive_timeout: null,
				log
			});
			// what the auth middleware leaves on the context for a role-gated upgrade
			const account = await query_account_by_id({ db: deps.db }, account_id);
			const actor = await query_actor_by_id({ db: deps.db }, test_app.backend.actor.id);
			assert.ok(account && actor);
			const request_context = await build_request_context({ db: deps.db }, account, actor);
			const vars: Record<string, unknown> = {
				[RESOLVED_AUTH_KEY]: {
					credential_type: 'session',
					account,
					session_hash,
					credential_deadline: null
				},
				[REQUEST_CONTEXT_KEY]: request_context
			};
			const events = await stub.get_create_events()({
				get: (key: string) => vars[key]
			} as unknown as Context);
			const socket = create_fake_ws();
			// typed `void` by Hono, but `register_action_ws` returns the admission's promise
			await (events.onOpen?.(new Event('open'), socket.ws) as Promise<void> | void);
			assert.deepStrictEqual(socket.closes, [], 'admitted');

			assert.strictEqual(
				await call('self_service_role_set', { role: SELF_SERVICE_ROLE, enabled: false }),
				true
			);

			assert.deepStrictEqual(socket.closes, [
				{ code: WS_CLOSE_PERMISSION_REVOKED, reason: WS_CLOSE_PERMISSION_REVOKED_REASON }
			]);
			// the handler's close alone — no guard repeated it
			assert.strictEqual(calls.length, 1);
			assert_close_call(calls[0], { kind: 'role', account_id, role: SELF_SERVICE_ROLE });
			await test_app.cleanup();
		});
	});

	describe('a committed revocation whose RPC response cannot be built', () => {
		// The RPC route runs with `transaction: false` — `perform_action` owns
		// the transaction and has committed by the time the response is
		// serialized. A throw there reaches the route wrapper, which reads a
		// throw as a rollback and discards the post-commit queue.
		const revoke_unserializable_spec = {
			method: 'revoke_unserializable',
			kind: 'request_response',
			initiator: 'frontend',
			auth: { account: 'required', actor: 'none' },
			side_effects: true,
			input: s.void,
			output: s.object({ n: s.bigint }),
			async: true,
			description: 'revoke every session of the caller, then return a value JSON cannot carry'
		} satisfies RequestResponseActionSpec;

		test('answers internal_error and still closes', async () => {
			expect_logged_error('action result is not serializable: revoke_unserializable');
			const { closer, calls } = create_recording_closer();
			const db = get_db();
			const test_app = await create_test_app({
				session_cookie_name,
				db,
				create_route_specs: (ctx) => {
					ctx.deps.connection_closer.add(closer);
					return create_rpc_endpoint({
						record_role_snapshot_refusal: null,
						notification_sender: ctx.deps.notification_sender,
						action_ip_rate_limiter: null,
						action_account_rate_limiter: null,
						action_mutation_rate_limiter: null,
						action_method_rate_limiters: new Map(),
						path: RPC_PATH,
						actions: [
							rpc_action(revoke_unserializable_spec, async (_input, action_ctx) => {
								const { id } = action_ctx.auth.account;
								await query_session_revoke_all_for_account(action_ctx, id);
								queue_connection_close(action_ctx, ctx.deps.connection_closer, {
									kind: 'account',
									account_id: id
								});
								return { n: 1n };
							})
						],
						log: ctx.deps.log
					});
				}
			});
			const account_id = test_app.backend.account.id;

			const res = await test_app.app.request(RPC_PATH, {
				method: 'POST',
				headers: test_app.create_session_headers({ 'Content-Type': 'application/json' }),
				body: JSON.stringify({
					jsonrpc: '2.0',
					id: 'unserializable',
					method: 'revoke_unserializable'
				})
			});

			// the revocation committed …
			const sessions = await db.query('SELECT 1 FROM auth_session WHERE account_id = $1', [
				account_id
			]);
			assert.deepStrictEqual(sessions, [], 'the sessions are gone');
			// … so its close must have run
			assert.strictEqual(calls.length, 1, 'the committed revocation closed');
			assert_close_call(calls[0], { kind: 'account', account_id });
			// and the caller is answered a JSON-RPC error, not a bare 500
			assert.strictEqual(res.status, 500);
			const body = (await res.json()) as { jsonrpc: string; id: string; error: { code: number } };
			assert.strictEqual(body.jsonrpc, '2.0');
			assert.strictEqual(body.id, 'unserializable');
			assert.strictEqual(body.error.code, JSONRPC_ERROR_CODES.internal_error);
			await test_app.cleanup();
		});
	});

	describe('the caps close nothing when they evict nothing', () => {
		test('a login under the session cap queues no close', async () => {
			const { closer, calls } = create_recording_closer();
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs: make_create_route_specs(closer),
				db: get_db()
			});
			const res = await test_app.app.request('/api/account/login', {
				method: 'POST',
				headers: create_test_request_headers({
					'Content-Type': 'application/json'
				}),
				body: JSON.stringify({ username: 'keeper', password: DEFAULT_TEST_PASSWORD })
			});
			assert.strictEqual(res.status, 200);
			assert.deepStrictEqual(calls, []);
			await test_app.cleanup();
		});
	});
});
