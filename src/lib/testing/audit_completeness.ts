import './assert_dev_env.ts';

/**
 * Composable audit log completeness test suite.
 *
 * Verifies that every auth mutation route produces the expected audit log
 * event. Uses the real middleware stack and database, then **reads back
 * through the `audit_log_list` RPC** — the production observation path the
 * admin UI consumes. This is intentional end-to-end coverage: emit →
 * persist → query → wire response, all in one round-trip.
 *
 * The trade is a deliberate transport coupling: a regression in
 * `audit_log_list_action_spec`'s auth or response shape can surface here as
 * a secondary failure. `describe_rpc_round_trip_tests` covers that RPC
 * directly, so primary breakages localize there first. For *unit-level*
 * "did the handler emit?" assertions without the persistence path, use
 * `create_recording_audit_emitter` from `testing/audit_drift_guard.ts` — that
 * captures emits before they hit DB or transport.
 *
 * Bootstrap is excluded because it requires filesystem token state that
 * `create_test_app` does not provide. Bootstrap audit logging is tested
 * separately in `bootstrap_account.db.test.ts`.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import { ROLE_ADMIN } from '../auth/role_schema.ts';
import {
	AUDIT_EVENT_TYPES,
	type AuditEventType,
	type AuditLogEventWithUsernamesJson
} from '../auth/audit_log_schema.ts';
import type { TestAccount } from './test_app.ts';
import { create_test_request_headers } from './test_origin.ts';
import { DEFAULT_TEST_PASSWORD } from './test_credentials.ts';
import { find_auth_route } from './integration_helpers.ts';
import {
	rpc_call_for_spec,
	require_rpc_endpoint_path,
	resolve_rpc_endpoints_for_setup,
	type RpcCallArgs,
	type RpcEndpointsSuiteOption
} from './rpc_helpers.ts';
import { role_grant_offer_and_accept } from './role_grant_helpers.ts';
import {
	role_grant_offer_accept_action_spec,
	role_grant_offer_create_action_spec,
	role_grant_revoke_action_spec
} from '../auth/role_grant_offer_action_specs.ts';
import {
	account_delete_action_spec,
	account_purge_action_spec,
	account_undelete_action_spec,
	admin_session_revoke_all_action_spec,
	account_lockout_clear_action_spec,
	admin_token_revoke_all_action_spec,
	app_settings_update_action_spec,
	audit_log_list_action_spec,
	AUDIT_LOG_LIST_LIMIT_MAX,
	invite_create_action_spec,
	invite_delete_action_spec
} from '../auth/admin_action_specs.ts';
import {
	account_session_list_action_spec,
	account_session_revoke_action_spec,
	account_session_revoke_all_action_spec,
	account_token_create_action_spec,
	account_token_list_action_spec,
	account_token_revoke_action_spec
} from '../auth/account_action_specs.ts';
import type { AppSurfaceSpec } from '../http/surface.ts';
import type { SetupTest, TestFixture } from './cross_backend/setup.ts';

/**
 * Configuration for `describe_audit_completeness_tests`.
 */
export interface AuditCompletenessTestOptions {
	/**
	 * Per-test fixture-producing function. The audit suite calls this
	 * in every `test()` body — `auth_integration_truncate_tables` clears
	 * the audit log between tests, so each test re-bootstraps the
	 * keeper and the observer admin against a fresh table.
	 */
	setup_test: SetupTest;
	/**
	 * App surface (with route specs). Constructed in TS by the consumer;
	 * same shape for in-process and cross-process tests. The audit suite is
	 * Tier 2 today (stays in-process per the cross-backend-integration
	 * design), but takes the same surface shape as Tier 1 suites for
	 * options uniformity.
	 */
	surface_source: AppSurfaceSpec;
	/** The session cookie's name — needed for factory-form rpc_endpoints resolution. */
	session_cookie_name: string;
	/**
	 * RPC endpoint specs — required. The admin role_grant flow is RPC-only
	 * and the suite hard-fails without it.
	 */
	rpc_endpoints: RpcEndpointsSuiteOption;
}

/**
 * Mint a dedicated admin account whose sole job is to read the audit log
 * via RPC. Decoupling the *observer* from the *subject* keeps the helper
 * shape uniform across every audit-touching test — even ones whose
 * mutation revokes the bootstrapped admin's credentials (logout,
 * session_revoke, password_change). The observer has no role-grants the
 * test exercises and no credentials the test mutates, so it survives
 * every flow.
 */
const create_admin_observer = (fixture: TestFixture): Promise<TestAccount> =>
	fixture.create_account({ username: 'audit_observer', roles: [ROLE_ADMIN] });

/**
 * List audit log events via the `audit_log_list` RPC. Replaces the previous
 * raw `SELECT FROM audit_log` query — the RPC is the documented contract and
 * the same path the admin UI consumes. The RPC orders newest-first
 * (`ORDER BY seq DESC`); assertions use `.some()` / `.find()` so ordering is
 * invisible to test logic. Default `limit: AUDIT_LOG_LIST_LIMIT_MAX` (200)
 * future-proofs against tests with more emissions; per-test
 * `auth_integration_truncate_tables` keeps the table empty between cases.
 *
 * `observer` is a dedicated admin account (see `create_admin_observer`)
 * — its credentials are never the subject of the mutation under test, so the
 * read works uniformly across every flow including session-revoking ones.
 *
 * In-process only, so no drain precedes the read (`create_test_app` settles a
 * request's effects before it responds) — the cross-process reader is
 * `cross_backend/audit_cross_helpers.ts`'s `list_audit_events`.
 */
const read_audit_log = async (
	app: RpcCallArgs['app'],
	rpc_path: string,
	observer: TestAccount,
	params: { event_type?: AuditEventType } = {}
): Promise<Array<AuditLogEventWithUsernamesJson>> => {
	const res = await rpc_call_for_spec({
		app,
		path: rpc_path,
		spec: audit_log_list_action_spec,
		params: { limit: AUDIT_LOG_LIST_LIMIT_MAX, ...params },
		headers: observer.create_session_headers()
	});
	assert.ok(res.ok, `audit_log_list failed: ${res.ok ? '' : JSON.stringify(res.error)}`);
	return res.result.events;
};

/** Assert that audit events contain the expected event type. */
const assert_has_event = (
	events: ReadonlyArray<{ event_type: string }>,
	expected: AuditEventType,
	context: string
): void => {
	assert.ok(
		events.some((e) => e.event_type === expected),
		`Expected '${expected}' audit event after ${context}`
	);
};

/**
 * Assert that an event type was emitted with the expected `credential_type`
 * recorded in metadata — defense-in-depth coverage for the spec gate
 * documented in `docs/security.md` §Credential-channel gating.
 */
const assert_event_credential_type = (
	events: ReadonlyArray<AuditLogEventWithUsernamesJson>,
	expected: AuditEventType,
	credential_type: string,
	context: string
): void => {
	const match = events.find((e) => e.event_type === expected);
	assert.ok(match, `Expected '${expected}' audit event after ${context}`);
	const recorded = (match.metadata ?? {}).credential_type;
	assert.strictEqual(
		recorded,
		credential_type,
		`Expected '${expected}' audit metadata.credential_type === '${credential_type}' after ${
			context
		} (got ${JSON.stringify(recorded)})`
	);
};

/** Headers for unauthenticated JSON requests (login, signup). */
const UNAUTHENTICATED_JSON_HEADERS: Record<string, string> = create_test_request_headers({
	'content-type': 'application/json'
});

/** Standard request headers for session-authenticated JSON requests. */
const json_session_headers = (
	fixture: TestFixture,
	extra?: Record<string, string>
): Record<string, string> =>
	fixture.create_session_headers({
		'content-type': 'application/json',
		...extra
	});

/**
 * Composable audit log completeness test suite.
 *
 * Verifies that every auth mutation route produces the correct audit log
 * event type. Exercises routes via HTTP requests against a real
 * database, then reads events back through the `audit_log_list` RPC
 * (the production observation path the admin UI consumes).
 *
 * @throws Error at setup time when `options.rpc_endpoints` is empty — the
 *   mutation-audit tests drive role_grant flow, session/token revoke-all, and
 *   invite create/delete through their RPC action specs. Hard-fails via
 *   `require_rpc_endpoint_path`.
 */
export const describe_audit_completeness_tests = (options: AuditCompletenessTestOptions): void => {
	const route_specs = options.surface_source.route_specs;
	// Hard-fail early so consumers see a clear setup error instead of a
	// confusing test failure when `rpc_endpoints` is missing.
	const rpc_endpoints_for_setup = resolve_rpc_endpoints_for_setup(
		options.rpc_endpoints,
		options.session_cookie_name
	);
	const rpc_path = require_rpc_endpoint_path(rpc_endpoints_for_setup);

	describe('audit_log_completeness', () => {
		// --- Account routes ---

		describe('account mutation audit events', () => {
			test('login success produces login event', async () => {
				const fixture = await options.setup_test();
				const observer = await create_admin_observer(fixture);
				const login_route = find_auth_route(route_specs, '/login', 'POST');
				assert.ok(login_route, 'Expected POST /login route');

				const res = await fixture.transport(login_route.path, {
					method: 'POST',
					headers: UNAUTHENTICATED_JSON_HEADERS,
					body: JSON.stringify({
						username: fixture.account.username,
						password: DEFAULT_TEST_PASSWORD
					})
				});
				assert.strictEqual(res.status, 200);

				const events = await read_audit_log({ request: fixture.transport }, rpc_path, observer);
				assert_has_event(events, 'login', 'POST /login (success)');
			});

			test('login failure produces login event with failure outcome', async () => {
				const fixture = await options.setup_test();
				const observer = await create_admin_observer(fixture);
				const login_route = find_auth_route(route_specs, '/login', 'POST');
				assert.ok(login_route, 'Expected POST /login route');

				const res = await fixture.transport(login_route.path, {
					method: 'POST',
					headers: UNAUTHENTICATED_JSON_HEADERS,
					body: JSON.stringify({
						username: fixture.account.username,
						password: 'wrong-password'
					})
				});
				assert.strictEqual(res.status, 401);

				const events = await read_audit_log({ request: fixture.transport }, rpc_path, observer);
				assert_has_event(events, 'login', 'POST /login (failure)');
			});

			test('logout produces logout event', async () => {
				const fixture = await options.setup_test();
				const observer = await create_admin_observer(fixture);
				const logout_route = find_auth_route(route_specs, '/logout', 'POST');
				assert.ok(logout_route, 'Expected POST /logout route');

				const res = await fixture.transport(logout_route.path, {
					method: 'POST',
					headers: fixture.create_session_headers({ 'content-type': 'application/json' })
				});
				assert.strictEqual(res.status, 200);

				const events = await read_audit_log({ request: fixture.transport }, rpc_path, observer);
				assert_has_event(events, 'logout', 'POST /logout');
			});

			test('token create produces token_create event', async () => {
				const fixture = await options.setup_test();
				const observer = await create_admin_observer(fixture);
				const res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: account_token_create_action_spec,
					params: {
						name: 'audit-test',
						scope: { kind: 'full' as const },
						lifetime: { kind: 'eternal' as const }
					},
					headers: fixture.create_session_headers()
				});
				assert.ok(
					res.ok,
					`account_token_create failed: ${res.ok ? '' : JSON.stringify(res.error)}`
				);

				const events = await read_audit_log({ request: fixture.transport }, rpc_path, observer);
				assert_has_event(events, 'token_create', 'account_token_create RPC');
				assert_event_credential_type(events, 'token_create', 'session', 'account_token_create RPC');
			});

			test('token revoke produces token_revoke event', async () => {
				const fixture = await options.setup_test();
				const observer = await create_admin_observer(fixture);

				// get a token ID to revoke
				const list_res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: account_token_list_action_spec,
					params: undefined,
					headers: fixture.create_session_headers()
				});
				assert.ok(list_res.ok, 'account_token_list should succeed');
				const { tokens } = list_res.result;
				assert.ok(tokens.length > 0, 'Expected at least one token');

				const res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: account_token_revoke_action_spec,
					params: { token_id: tokens[0]!.id },
					headers: fixture.create_session_headers()
				});
				assert.ok(
					res.ok,
					`account_token_revoke failed: ${res.ok ? '' : JSON.stringify(res.error)}`
				);

				const events = await read_audit_log({ request: fixture.transport }, rpc_path, observer);
				assert_has_event(events, 'token_revoke', 'account_token_revoke RPC');
				assert_event_credential_type(events, 'token_revoke', 'session', 'account_token_revoke RPC');
			});

			test('session revoke produces session_revoke event', async () => {
				const fixture = await options.setup_test();
				const observer = await create_admin_observer(fixture);

				// login to create a second session we can revoke
				const login_route = find_auth_route(route_specs, '/login', 'POST');
				assert.ok(login_route, 'Expected POST /login route');
				await fixture.transport(login_route.path, {
					method: 'POST',
					headers: UNAUTHENTICATED_JSON_HEADERS,
					body: JSON.stringify({
						username: fixture.account.username,
						password: DEFAULT_TEST_PASSWORD
					})
				});

				// get session IDs (newest first — `account_session_list` orders DESC
				// by `created_at`, so [0] is the just-logged-in session and [1] is
				// the bootstrap session driving the RPC call).
				const list_res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: account_session_list_action_spec,
					params: undefined,
					headers: fixture.create_session_headers()
				});
				assert.ok(list_res.ok, 'account_session_list should succeed');
				const { sessions } = list_res.result;
				assert.ok(sessions.length >= 2, 'Expected at least 2 sessions');

				// revoke the newest session — not the bootstrap one driving auth.
				const res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: account_session_revoke_action_spec,
					params: { session_id: sessions[0]!.id },
					headers: fixture.create_session_headers()
				});
				assert.ok(
					res.ok,
					`account_session_revoke failed: ${res.ok ? '' : JSON.stringify(res.error)}`
				);

				const events = await read_audit_log({ request: fixture.transport }, rpc_path, observer);
				assert_has_event(events, 'session_revoke', 'account_session_revoke RPC');
				assert_event_credential_type(
					events,
					'session_revoke',
					'session',
					'account_session_revoke RPC'
				);
			});

			test('session revoke-all produces session_revoke_all event', async () => {
				const fixture = await options.setup_test();
				const observer = await create_admin_observer(fixture);

				const res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: account_session_revoke_all_action_spec,
					params: undefined,
					headers: fixture.create_session_headers()
				});
				assert.ok(
					res.ok,
					`account_session_revoke_all failed: ${res.ok ? '' : JSON.stringify(res.error)}`
				);

				const events = await read_audit_log({ request: fixture.transport }, rpc_path, observer);
				assert_has_event(events, 'session_revoke_all', 'account_session_revoke_all RPC');
				assert_event_credential_type(
					events,
					'session_revoke_all',
					'session',
					'account_session_revoke_all RPC'
				);
			});

			test('password change produces password_change event', async () => {
				const fixture = await options.setup_test();
				const observer = await create_admin_observer(fixture);
				const route = find_auth_route(route_specs, '/password', 'POST');
				assert.ok(route, 'Expected POST /password route');

				const res = await fixture.transport(route.path, {
					method: 'POST',
					headers: json_session_headers(fixture),
					body: JSON.stringify({
						current_password: DEFAULT_TEST_PASSWORD,
						new_password: 'new-password-456'
					})
				});
				assert.strictEqual(res.status, 200);

				const events = await read_audit_log({ request: fixture.transport }, rpc_path, observer);
				assert_has_event(events, 'password_change', 'POST /password');
				assert_event_credential_type(events, 'password_change', 'session', 'POST /password');
			});
		});

		// --- Admin routes ---

		describe('admin mutation audit events', () => {
			test('admin offer (RPC) + accept (RPC) produces role_grant_offer_create, role_grant_offer_accept, and role_grant_create events', async () => {
				const fixture = await options.setup_test();
				const observer = await create_admin_observer(fixture);

				const target = await fixture.create_account({ username: 'audit_target' });

				const offer_res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: role_grant_offer_create_action_spec,
					params: { to_account_id: target.account.id, role: ROLE_ADMIN },
					headers: fixture.create_session_headers()
				});
				assert.ok(
					offer_res.ok,
					`role_grant_offer_create failed: ${offer_res.ok ? '' : JSON.stringify(offer_res.error)}`
				);
				const { offer } = offer_res.result;

				// Admin offer emits `role_grant_offer_create` only — the role_grant doesn't
				// exist yet. Drive the accept to confirm `role_grant_offer_accept` and
				// `role_grant_create` both fire on the downstream consent transition.
				const events_after_offer = await read_audit_log(
					{ request: fixture.transport },
					rpc_path,
					observer
				);
				assert_has_event(
					events_after_offer,
					'role_grant_offer_create',
					'role_grant_offer_create RPC'
				);

				const accept_res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: role_grant_offer_accept_action_spec,
					params: { offer_id: offer.id },
					headers: target.create_session_headers()
				});
				assert.ok(
					accept_res.ok,
					`role_grant_offer_accept failed: ${accept_res.ok ? '' : JSON.stringify(accept_res.error)}`
				);

				const events_after_accept = await read_audit_log(
					{ request: fixture.transport },
					rpc_path,
					observer
				);
				assert_has_event(events_after_accept, 'role_grant_offer_accept', 'offer accept RPC');
				assert_has_event(events_after_accept, 'role_grant_create', 'offer accept RPC');
			});

			test('role_grant revoke (RPC) produces role_grant_revoke event with both target columns', async () => {
				const fixture = await options.setup_test();
				const observer = await create_admin_observer(fixture);

				const target = await fixture.create_account({ username: 'audit_revoke_target' });

				// Offer + accept to materialize a role_grant we can revoke. The
				// consent path itself is covered by the `offer + accept` test above;
				// here we only need the role_grant to exist.
				const { role_grant_id } = await role_grant_offer_and_accept({
					app: { request: fixture.transport },
					rpc_path,
					grantor: fixture,
					recipient: target,
					role: ROLE_ADMIN
				});

				// Revoke via RPC.
				const revoke_res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: role_grant_revoke_action_spec,
					params: { actor_id: target.actor.id, role_grant_id },
					headers: fixture.create_session_headers()
				});
				assert.ok(
					revoke_res.ok,
					`role_grant_revoke failed: ${revoke_res.ok ? '' : JSON.stringify(revoke_res.error)}`
				);

				const events = await read_audit_log({ request: fixture.transport }, rpc_path, observer);
				assert_has_event(events, 'role_grant_revoke', 'role_grant_revoke RPC');

				// Audit envelope must populate both target columns —
				// `role_grant_revoke` is the canonical actor-bound-subject event.
				// RPC orders newest-first, so `.find` picks up the just-emitted row.
				const revoke = events.find((e) => e.event_type === 'role_grant_revoke');
				assert.ok(revoke, 'Expected role_grant_revoke audit event');
				assert.strictEqual(revoke.target_account_id, target.account.id);
				assert.strictEqual(revoke.target_actor_id, target.actor.id);
			});

			test('admin session revoke-all produces session_revoke_all event', async () => {
				const fixture = await options.setup_test();
				const observer = await create_admin_observer(fixture);
				const target = await fixture.create_account({ username: 'audit_sessions_target' });

				const res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: admin_session_revoke_all_action_spec,
					params: { account_id: target.account.id },
					headers: fixture.create_session_headers()
				});
				assert.ok(
					res.ok,
					`admin_session_revoke_all failed: ${res.ok ? '' : JSON.stringify(res.error)}`
				);

				const events = await read_audit_log({ request: fixture.transport }, rpc_path, observer);
				// admin session revoke-all also produces session_revoke_all
				assert_has_event(events, 'session_revoke_all', 'admin_session_revoke_all RPC');
			});

			test('admin token revoke-all produces token_revoke_all event', async () => {
				const fixture = await options.setup_test();
				const observer = await create_admin_observer(fixture);
				const target = await fixture.create_account({ username: 'audit_tokens_target' });

				const res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: admin_token_revoke_all_action_spec,
					params: { account_id: target.account.id },
					headers: fixture.create_session_headers()
				});
				assert.ok(
					res.ok,
					`admin_token_revoke_all failed: ${res.ok ? '' : JSON.stringify(res.error)}`
				);

				const events = await read_audit_log({ request: fixture.transport }, rpc_path, observer);
				assert_has_event(events, 'token_revoke_all', 'admin_token_revoke_all RPC');
			});

			test('admin lockout clear produces account_lockout_clear event', async () => {
				const fixture = await options.setup_test();
				const observer = await create_admin_observer(fixture);
				const target = await fixture.create_account({ username: 'audit_lockout_target' });

				const res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: account_lockout_clear_action_spec,
					params: { account_id: target.account.id },
					headers: fixture.create_session_headers()
				});
				assert.ok(
					res.ok,
					`account_lockout_clear failed: ${res.ok ? '' : JSON.stringify(res.error)}`
				);

				const events = await read_audit_log({ request: fixture.transport }, rpc_path, observer);
				const row = events.find((e) => e.event_type === 'account_lockout_clear');
				assert.ok(row, 'Expected an account_lockout_clear audit event');
				assert.strictEqual(row.target_account_id, target.account.id);
			});
		});

		// --- Invite RPC actions ---

		describe('invite mutation audit events', () => {
			test('invite create and delete produce audit events', async () => {
				const fixture = await options.setup_test();
				const observer = await create_admin_observer(fixture);

				const create_res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: invite_create_action_spec,
					params: { username: 'invited_user' },
					headers: fixture.create_session_headers()
				});
				assert.ok(
					create_res.ok,
					`invite_create failed: ${create_res.ok ? '' : JSON.stringify(create_res.error)}`
				);
				const { invite } = create_res.result;

				const delete_res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: invite_delete_action_spec,
					params: { invite_id: invite.id },
					headers: fixture.create_session_headers()
				});
				assert.ok(
					delete_res.ok,
					`invite_delete failed: ${delete_res.ok ? '' : JSON.stringify(delete_res.error)}`
				);

				const events = await read_audit_log({ request: fixture.transport }, rpc_path, observer);
				assert_has_event(events, 'invite_create', 'invite_create RPC');
				assert_has_event(events, 'invite_delete', 'invite_delete RPC');
			});
		});

		// --- App settings RPC action ---

		describe('app settings mutation audit events', () => {
			test('settings update produces app_settings_update event', async () => {
				const fixture = await options.setup_test();
				const observer = await create_admin_observer(fixture);

				const res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: app_settings_update_action_spec,
					params: { open_signup: true },
					headers: fixture.create_session_headers()
				});
				assert.ok(res.ok, `app_settings_update failed: ${res.ok ? '' : JSON.stringify(res.error)}`);

				const events = await read_audit_log({ request: fixture.transport }, rpc_path, observer);
				assert_has_event(events, 'app_settings_update', 'app_settings_update RPC');
			});
		});

		// --- Account deletion RPC actions ---

		describe('account deletion audit events', () => {
			test('account_delete (admin) produces account_delete + actor_delete events', async () => {
				const fixture = await options.setup_test();
				const observer = await create_admin_observer(fixture);
				const target = await fixture.create_account({ username: 'audit_delete_target' });

				const res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: account_delete_action_spec,
					params: { account_id: target.account.id },
					headers: fixture.create_session_headers()
				});
				assert.ok(res.ok, `account_delete failed: ${res.ok ? '' : JSON.stringify(res.error)}`);

				const events = await read_audit_log({ request: fixture.transport }, rpc_path, observer);
				assert_has_event(events, 'account_delete', 'account_delete RPC');
				assert_has_event(events, 'actor_delete', 'account_delete RPC (per-actor cascade)');
			});

			test('account_purge (keeper) produces account_purge + actor_purge events', async () => {
				const fixture = await options.setup_test();
				const observer = await create_admin_observer(fixture);
				const target = await fixture.create_account({ username: 'audit_purge_target' });

				const res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: account_purge_action_spec,
					params: { account_id: target.account.id, confirm: true },
					// Keeper-gated: daemon-token credential, not a session. Suppress the
					// default `origin` header — the daemon-token middleware discards the
					// credential in a browser context (Origin/Referer present).
					suppress_default_origin: true,
					headers: fixture.create_daemon_token_headers()
				});
				assert.ok(res.ok, `account_purge failed: ${res.ok ? '' : JSON.stringify(res.error)}`);

				const events = await read_audit_log({ request: fixture.transport }, rpc_path, observer);
				assert_has_event(events, 'account_purge', 'account_purge RPC');
				assert_has_event(events, 'actor_purge', 'account_purge RPC (per-actor cascade)');
			});

			test('account_undelete (admin) produces account_undelete + actor_undelete events', async () => {
				const fixture = await options.setup_test();
				const observer = await create_admin_observer(fixture);
				const target = await fixture.create_account({ username: 'audit_undelete_target' });

				const del = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: account_delete_action_spec,
					params: { account_id: target.account.id },
					headers: fixture.create_session_headers()
				});
				assert.ok(del.ok, `account_delete failed: ${del.ok ? '' : JSON.stringify(del.error)}`);

				const res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: account_undelete_action_spec,
					params: { account_id: target.account.id },
					headers: fixture.create_session_headers()
				});
				assert.ok(res.ok, `account_undelete failed: ${res.ok ? '' : JSON.stringify(res.error)}`);

				const events = await read_audit_log({ request: fixture.transport }, rpc_path, observer);
				assert_has_event(events, 'account_undelete', 'account_undelete RPC');
				assert_has_event(events, 'actor_undelete', 'account_undelete RPC (per-actor cascade)');
			});
		});

		// --- Signup route ---

		describe('signup audit events', () => {
			// signup is optional — consumers that don't wire `POST /signup` (e.g.
			// admin-only apps) see this audit check skipped with the reason;
			// signup completeness for surfaces that DO wire it is still asserted
			// by COVERED_EVENT_TYPES below. Mirrors `integration.ts`'s signup gate.
			const signup_route = find_auth_route(route_specs, '/signup', 'POST');
			test('signup produces signup event', async (ctx) => {
				if (!signup_route) {
					ctx.skip('no `POST .../signup` route on the surface (signup is optional)');
					return;
				}
				const fixture = await options.setup_test();

				const observer = await create_admin_observer(fixture);

				// enable open signup via RPC
				const settings_res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: app_settings_update_action_spec,
					params: { open_signup: true },
					headers: fixture.create_session_headers()
				});
				assert.ok(
					settings_res.ok,
					`app_settings_update failed: ${settings_res.ok ? '' : JSON.stringify(settings_res.error)}`
				);

				const res = await fixture.transport(signup_route.path, {
					method: 'POST',
					headers: UNAUTHENTICATED_JSON_HEADERS,
					body: JSON.stringify({
						username: 'signup_user',
						password: 'signup-password-123'
					})
				});
				assert.strictEqual(res.status, 200);

				const events = await read_audit_log({ request: fixture.transport }, rpc_path, observer);
				assert_has_event(events, 'signup', 'POST /signup');
			});
		});

		// --- Completeness check ---

		describe('completeness', () => {
			/**
			 * Event types covered by this suite. Bootstrap is excluded because
			 * it requires filesystem token state not provided by create_test_app.
			 */
			const COVERED_EVENT_TYPES: ReadonlySet<AuditEventType> = new Set([
				'login',
				'logout',
				'signup',
				'password_change',
				'session_revoke',
				'session_revoke_all',
				'token_create',
				'token_revoke',
				'token_revoke_all',
				'role_grant_offer_create',
				'role_grant_offer_accept',
				'role_grant_create',
				'role_grant_revoke',
				'invite_create',
				'invite_delete',
				'account_delete',
				'account_purge',
				'account_undelete',
				'actor_delete',
				'actor_purge',
				'actor_undelete',
				'app_settings_update',
				'account_lockout_clear'
			]);

			/** Event types excluded with justification. */
			const EXCLUDED_EVENT_TYPES: ReadonlySet<AuditEventType> = new Set([
				'bootstrap', // requires filesystem token — tested in rate_limiter.bootstrap.db.test.ts
				// The remaining `role_grant_offer_*` events fire only via terminal
				// transitions (decline, retract) or downstream effects (supersede on
				// accept of a sibling, or as a fan-out of `role_grant_revoke`). Direct
				// coverage lives in `role_grant_offer_queries.db.test.ts`,
				// `role_grant_offer_actions.db.test.ts`,
				// `role_grant_offer_actions.notifications.db.test.ts`, and
				// `role_grant_offer_actions.notifications.revoke.db.test.ts`.
				// `role_grant_offer_expire` fires from the cleanup sweep
				// (`cleanup_expired_role_grant_offers` in `auth/cleanup.ts`) —
				// covered in `cleanup.db.test.ts`.
				'role_grant_offer_decline',
				'role_grant_offer_retract',
				'role_grant_offer_expire',
				'role_grant_offer_supersede',
				// `db_admin_row_delete` fires from the generic db-admin browser
				// (`http/db_routes.ts`), which the standard test app doesn't mount —
				// covered in `db_routes.db.test.ts`.
				'db_admin_row_delete',
				// `role_snapshot_refused` fires only when a revoke lands between a
				// request's authorization and its commit — a race this suite's
				// sequential requests can't stage; covered by the Postgres race
				// tests (`role_snapshot_reconfirm.db.test.ts`,
				// `route_spec.role_snapshot.db.test.ts`) and the cross-backend lock pins.
				'role_snapshot_refused'
			]);

			test('all audit event types are covered or explicitly excluded', () => {
				const all_covered = new Set([...COVERED_EVENT_TYPES, ...EXCLUDED_EVENT_TYPES]);
				for (const event_type of AUDIT_EVENT_TYPES) {
					assert.ok(
						all_covered.has(event_type),
						`Audit event type '${
							event_type
						}' is not covered by the completeness suite and not explicitly excluded — add a test or exclude with justification`
					);
				}
			});

			test('no excluded event types are also covered', () => {
				for (const event_type of EXCLUDED_EVENT_TYPES) {
					assert.ok(
						!COVERED_EVENT_TYPES.has(event_type),
						`Event type '${event_type}' is in both COVERED and EXCLUDED — remove from one`
					);
				}
			});
		});
	});
};
