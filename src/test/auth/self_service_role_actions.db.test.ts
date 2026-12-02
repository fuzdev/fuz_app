/**
 * Integration tests for `self_service_role_set`.
 *
 * Covers happy path on both branches (`enabled: true` / `false`), idempotent
 * no-op on both branches, ineligible-role rejection, factory-time typo
 * detection, audit-row shapes (including the `self_service: true` metadata
 * flag), an invalid input's `-32602` issues, and unauthenticated rejection.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';
import { create_uuid } from '#lib/primitive_schemas.ts';

import { create_test_app } from '#lib/testing/test_app.ts';
import { create_rpc_endpoint } from '#lib/actions/action_rpc.ts';
import {
	create_role_registry,
	ROLE_ADMIN,
	ROLE_NAME_LENGTH_MESSAGE
} from '#lib/auth/role_schema.ts';
import { create_self_service_role_actions } from '#lib/auth/self_service_role_actions.ts';
import {
	ERROR_ROLE_NOT_SELF_SERVICE_ELIGIBLE,
	self_service_role_set_action_spec
} from '#lib/auth/self_service_role_action_specs.ts';
import { query_create_role_grant } from '#lib/auth/role_grant_queries.ts';
import { query_role_grant_offer_create } from '#lib/auth/role_grant_offer_queries.ts';
import { JSONRPC_ERROR_CODES } from '#lib/http/jsonrpc_errors.ts';
import { rpc_call, rpc_call_for_spec } from '#lib/testing/rpc_helpers.ts';
import { create_test_audit_emitter } from '#lib/testing/stubs.ts';
import { noop_connection_closer } from '#lib/actions/connection_closer.ts';
import type { AppServerContext } from '#lib/server/app_server_context.ts';
import type { RouteSpec } from '#lib/http/route_spec.ts';

import { describe_db } from '../auth_db_default.ts';
import {
	create_capture_sender,
	to_captured_supersedes,
	type CapturedNotificationCall
} from './notification_helpers.ts';
import { NAME_LENGTH_MAX } from '#lib/auth/name_schema.ts';

const session_cookie_name = '__Host-test_session';
const RPC_PATH = '/api/rpc';

const test_roles = create_role_registry([{ name: 'teacher', grant_paths: ['self_service'] }]);

const create_route_specs = (ctx: AppServerContext): Array<RouteSpec> => [
	...create_rpc_endpoint({
		notification_sender: ctx.deps.notification_sender,
		action_ip_rate_limiter: null,
		action_account_rate_limiter: null,
		action_mutation_rate_limiter: null,
		action_method_rate_limiters: new Map(),
		path: RPC_PATH,
		actions: create_self_service_role_actions(ctx.deps, {
			eligible_roles: ['teacher'],
			roles: test_roles
		}),
		log: ctx.deps.log
	})
];

describe_db('self_service_role_actions', (get_db) => {
	describe('factory validation', () => {
		test('throws when eligible_roles entry is not registered in roles', () => {
			assert.throws(
				() =>
					create_self_service_role_actions(
						{
							log: console as never,
							audit: create_test_audit_emitter(),
							connection_closer: noop_connection_closer
						},
						{ eligible_roles: ['nonexistent'], roles: test_roles }
					),
				/eligible_roles entry "nonexistent" is not registered/
			);
		});

		test('accepts eligible_roles when no roles registry is supplied', () => {
			// Without `roles`, no validation runs — a typo at startup goes
			// undetected. Documented as the tradeoff for callers without a
			// full role registry.
			assert.doesNotThrow(() =>
				create_self_service_role_actions(
					{
						log: console as never,
						audit: create_test_audit_emitter(),
						connection_closer: noop_connection_closer
					},
					{ eligible_roles: ['anything'] }
				)
			);
		});
	});

	describe('self_service_role_set — enabled:true (grant)', () => {
		test('new grant returns changed:true and writes role_grant_create audit row', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs,
				db: get_db()
			});
			const caller = await test_app.create_account({ username: 'set_grant_user' });

			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: self_service_role_set_action_spec,
				params: { role: 'teacher', enabled: true },
				headers: caller.create_session_headers()
			});
			assert.ok(res.ok, JSON.stringify(res));
			assert.strictEqual(res.result.ok, true);
			assert.strictEqual(res.result.enabled, true);
			assert.strictEqual(res.result.changed, true);

			const audit_rows = await get_db().query<{
				event_type: string;
				account_id: string | null;
				target_account_id: string | null;
				target_actor_id: string | null;
				metadata: Record<string, unknown> | null;
			}>(
				`SELECT event_type, account_id, target_account_id, target_actor_id, metadata
				 FROM audit_log
				 WHERE event_type = 'role_grant_create' AND account_id = $1
				 ORDER BY seq DESC LIMIT 1`,
				[caller.account.id]
			);
			assert.strictEqual(audit_rows.length, 1);
			assert.strictEqual(audit_rows[0]!.metadata?.role, 'teacher');
			assert.strictEqual(audit_rows[0]!.metadata?.self_service, true);
			assert.ok(audit_rows[0]!.metadata?.role_grant_id);
			// Self-service `role_grant_create` populates both target columns
			// (== actor_id, account_id) so the audit_log_schema rule
			// "role_grant_create always populates both target columns" holds
			// uniformly across admin, accept, and self-service paths.
			assert.strictEqual(audit_rows[0]!.target_account_id, caller.account.id);
			assert.strictEqual(audit_rows[0]!.target_actor_id, caller.actor.id);
		});

		test('idempotent re-grant returns changed:false and writes no extra audit row', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs,
				db: get_db()
			});
			const caller = await test_app.create_account({ username: 'set_regrant_user' });
			const headers = caller.create_session_headers();

			await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: self_service_role_set_action_spec,
				params: { role: 'teacher', enabled: true },
				headers
			});
			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: self_service_role_set_action_spec,
				params: { role: 'teacher', enabled: true },
				headers
			});
			assert.ok(res.ok);
			assert.strictEqual(res.result.enabled, true);
			assert.strictEqual(res.result.changed, false);

			const audit_rows = await get_db().query<{ event_type: string }>(
				`SELECT event_type FROM audit_log
				 WHERE event_type = 'role_grant_create' AND account_id = $1`,
				[caller.account.id]
			);
			assert.strictEqual(audit_rows.length, 1);
		});
	});

	describe('self_service_role_set — enabled:false (revoke)', () => {
		test('revoke after grant returns changed:true and writes role_grant_revoke audit row', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs,
				db: get_db()
			});
			const caller = await test_app.create_account({ username: 'set_revoke_user' });
			const headers = caller.create_session_headers();

			const grant = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: self_service_role_set_action_spec,
				params: { role: 'teacher', enabled: true },
				headers
			});
			assert.ok(grant.ok);

			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: self_service_role_set_action_spec,
				params: { role: 'teacher', enabled: false },
				headers
			});
			assert.ok(res.ok, JSON.stringify(res));
			assert.strictEqual(res.result.enabled, false);
			assert.strictEqual(res.result.changed, true);

			const audit_rows = await get_db().query<{
				event_type: string;
				target_account_id: string | null;
				target_actor_id: string | null;
				metadata: Record<string, unknown> | null;
			}>(
				`SELECT event_type, target_account_id, target_actor_id, metadata
				 FROM audit_log
				 WHERE event_type = 'role_grant_revoke' AND account_id = $1
				 ORDER BY seq DESC LIMIT 1`,
				[caller.account.id]
			);
			assert.strictEqual(audit_rows.length, 1);
			assert.strictEqual(audit_rows[0]!.metadata?.role, 'teacher');
			assert.strictEqual(audit_rows[0]!.metadata?.self_service, true);
			// Same actor-bound rule as the grant branch — target columns
			// populated even on self-service.
			assert.strictEqual(audit_rows[0]!.target_account_id, caller.account.id);
			assert.strictEqual(audit_rows[0]!.target_actor_id, caller.actor.id);
		});

		test('revoke supersedes a pending offer of the role, audits it, and tells both parties', async () => {
			// a role both offerable and self-service-eligible, so a pending offer
			// to the caller's account is a sibling of the self-granted role
			const calls: Array<CapturedNotificationCall> = [];
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs: (ctx) => {
					ctx.deps.notification_sender.add(create_capture_sender(calls));
					return create_route_specs(ctx);
				},
				db: get_db()
			});
			const caller = await test_app.create_account({ username: 'set_supersede_user' });
			const grantor = await test_app.create_account({ username: 'set_supersede_grantor' });
			const headers = caller.create_session_headers();
			const set = (enabled: boolean) =>
				rpc_call_for_spec({
					app: test_app.app,
					path: RPC_PATH,
					spec: self_service_role_set_action_spec,
					params: { role: 'teacher', enabled },
					headers
				});
			assert.ok((await set(true)).ok);
			const offer = await query_role_grant_offer_create(
				{ db: get_db() },
				{
					from_actor_id: grantor.actor.id,
					to_account_id: caller.account.id,
					role: 'teacher',
					expires_at: new Date(Date.now() + 60_000)
				}
			);

			const res = await set(false);
			assert.ok(res.ok, JSON.stringify(res));
			assert.strictEqual(res.result.changed, true);

			const revoke = await get_db().query_one<{ metadata: Record<string, unknown> | null }>(
				`SELECT metadata FROM audit_log
				 WHERE event_type = 'role_grant_revoke' AND account_id = $1
				 ORDER BY seq DESC LIMIT 1`,
				[caller.account.id]
			);
			assert.ok(revoke);
			const rows = await get_db().query<{
				outcome: string;
				actor_id: string | null;
				account_id: string | null;
				target_account_id: string | null;
				target_actor_id: string | null;
				metadata: Record<string, unknown> | null;
			}>(
				`SELECT outcome, actor_id, account_id, target_account_id, target_actor_id, metadata
				 FROM audit_log WHERE event_type = 'role_grant_offer_supersede'`
			);
			assert.strictEqual(rows.length, 1, JSON.stringify(rows));
			const row = rows[0]!;
			assert.strictEqual(row.outcome, 'success');
			assert.strictEqual(row.actor_id, caller.actor.id);
			assert.strictEqual(row.account_id, caller.account.id);
			assert.strictEqual(row.target_account_id, caller.account.id);
			assert.strictEqual(row.target_actor_id, null);
			assert.deepStrictEqual(row.metadata, {
				offer_id: offer.id,
				role: 'teacher',
				scope_id: null,
				reason: 'role_grant_revoked',
				cause_id: revoke.metadata?.role_grant_id
			});
			const after = await get_db().query_one<{ superseded_at: string | null }>(
				`SELECT superseded_at FROM role_grant_offer WHERE id = $1`,
				[offer.id]
			);
			assert.ok(after?.superseded_at, 'the offer is superseded');
			// the grantor, then the caller: its answer lists no offers, so its other
			// connections learn of the offer here
			assert.strictEqual(calls.length, 2, JSON.stringify(calls));
			const cause = {
				offer_id: offer.id,
				reason: 'role_grant_revoked',
				cause_id: String(revoke.metadata?.role_grant_id)
			};
			assert.deepStrictEqual(to_captured_supersedes(calls), [
				{ account_id: grantor.account.id, ...cause },
				{ account_id: caller.account.id, ...cause }
			]);
		});

		test("revoke supersedes the caller's outgoing pending offers, whatever their role, as the admin revoke does", async () => {
			// an offer records no authority, so one the caller made outlives the
			// grant it was made under unless the revoke ends it — every revoke ends
			// its revokee's outgoing offers, the self-service one included
			const calls: Array<CapturedNotificationCall> = [];
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs: (ctx) => {
					ctx.deps.notification_sender.add(create_capture_sender(calls));
					return create_route_specs(ctx);
				},
				db: get_db()
			});
			const caller = await test_app.create_account({ username: 'set_outgoing_user' });
			const recipient = await test_app.create_account({ username: 'set_outgoing_to' });
			const set = (enabled: boolean) =>
				rpc_call_for_spec({
					app: test_app.app,
					path: RPC_PATH,
					spec: self_service_role_set_action_spec,
					params: { role: 'teacher', enabled },
					headers: caller.create_session_headers()
				});
			assert.ok((await set(true)).ok);
			// another role than the revoked one: the rule is every outgoing offer
			const outgoing = await query_role_grant_offer_create(
				{ db: get_db() },
				{
					from_actor_id: caller.actor.id,
					to_account_id: recipient.account.id,
					role: ROLE_ADMIN,
					expires_at: new Date(Date.now() + 60_000)
				}
			);
			// another grantor's offer to the same recipient is the control
			const control = await query_role_grant_offer_create(
				{ db: get_db() },
				{
					from_actor_id: test_app.backend.actor.id,
					to_account_id: recipient.account.id,
					role: ROLE_ADMIN,
					expires_at: new Date(Date.now() + 60_000)
				}
			);

			const res = await set(false);
			assert.ok(res.ok, JSON.stringify(res));
			assert.strictEqual(res.result.changed, true);

			const revoke = await get_db().query_one<{ metadata: Record<string, unknown> | null }>(
				`SELECT metadata FROM audit_log
				 WHERE event_type = 'role_grant_revoke' AND account_id = $1
				 ORDER BY seq DESC LIMIT 1`,
				[caller.account.id]
			);
			const cause_id = revoke?.metadata?.role_grant_id;
			assert.ok(typeof cause_id === 'string');
			const rows = await get_db().query<{
				outcome: string;
				actor_id: string | null;
				account_id: string | null;
				target_account_id: string | null;
				target_actor_id: string | null;
				metadata: Record<string, unknown> | null;
			}>(
				`SELECT outcome, actor_id, account_id, target_account_id, target_actor_id, metadata
				 FROM audit_log WHERE event_type = 'role_grant_offer_supersede'`
			);
			assert.deepStrictEqual(rows, [
				{
					outcome: 'success',
					actor_id: caller.actor.id,
					account_id: caller.account.id,
					target_account_id: recipient.account.id,
					target_actor_id: null,
					metadata: {
						offer_id: outgoing.id,
						role: ROLE_ADMIN,
						scope_id: null,
						reason: 'role_grant_revoked',
						cause_id
					}
				}
			]);
			const state = await get_db().query<{ id: string; superseded: boolean }>(
				`SELECT id, superseded_at IS NOT NULL AS superseded FROM role_grant_offer
				 WHERE id = ANY($1) ORDER BY id`,
				[[outgoing.id, control.id]]
			);
			assert.deepStrictEqual(
				Object.fromEntries(state.map((r) => [r.id, r.superseded])),
				{ [outgoing.id]: true, [control.id]: false },
				'the outgoing offer ends; the control stays pending'
			);
			// both parties, the grantor (the caller) first
			const cause = { offer_id: outgoing.id, reason: 'role_grant_revoked', cause_id };
			assert.deepStrictEqual(to_captured_supersedes(calls), [
				{ account_id: caller.account.id, ...cause },
				{ account_id: recipient.account.id, ...cause }
			]);
		});

		test('revoke without prior grant returns changed:false and writes no audit row', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs,
				db: get_db()
			});
			const caller = await test_app.create_account({ username: 'set_idempotent_revoke' });

			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: self_service_role_set_action_spec,
				params: { role: 'teacher', enabled: false },
				headers: caller.create_session_headers()
			});
			assert.ok(res.ok);
			assert.strictEqual(res.result.enabled, false);
			assert.strictEqual(res.result.changed, false);

			const audit_rows = await get_db().query<{ event_type: string }>(
				`SELECT event_type FROM audit_log
				 WHERE event_type = 'role_grant_revoke' AND account_id = $1`,
				[caller.account.id]
			);
			assert.strictEqual(audit_rows.length, 0);
		});
	});

	describe('shared guards', () => {
		test('rejects ineligible role with role_not_self_service_eligible', async () => {
			// Eligibility check fires before the `enabled` branch, so testing
			// one direction is sufficient.
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs,
				db: get_db()
			});
			const caller = await test_app.create_account({ username: 'set_ineligible_user' });

			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: self_service_role_set_action_spec,
				params: { role: ROLE_ADMIN, enabled: true },
				headers: caller.create_session_headers()
			});
			assert.ok(!res.ok, JSON.stringify(res));
			assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.forbidden);
			assert.strictEqual(
				(res.error.data as { reason: string } | undefined)?.reason,
				ERROR_ROLE_NOT_SELF_SERVICE_ELIGIBLE
			);
		});

		test('an invalid input is refused with -32602 and, under DEV, fuz_schema issues', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs,
				db: get_db()
			});
			const caller = await test_app.create_account({ username: 'set_invalid_user' });
			const params = { role: 'A'.repeat(NAME_LENGTH_MAX + 1), enabled: 'yes', acting: 'x' };
			const res = await rpc_call({
				app: test_app.app,
				path: RPC_PATH,
				method: self_service_role_set_action_spec.method,
				params,
				headers: caller.create_session_headers()
			});
			assert.ok(!res.ok, JSON.stringify(res));
			assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.invalid_params);
			// the input's issues: `acting` off the UUID grammar reads as omitted to the
			// authorization phase, so validation is what refuses it; the role, too long
			// and off the grammar, gets the one length issue
			assert.deepStrictEqual(res.error.data, {
				issues: [
					{
						kind: 'max_length',
						path: ['role'],
						expected: `length <= ${NAME_LENGTH_MAX}`,
						received: 'string',
						message: `role: ${ROLE_NAME_LENGTH_MESSAGE}`
					},
					{
						kind: 'boolean',
						path: ['enabled'],
						expected: 'boolean',
						received: 'string',
						message: 'enabled: expected boolean, received string'
					},
					{
						kind: 'uuid',
						path: ['acting'],
						expected: 'uuid',
						received: 'string',
						message: 'acting: expected uuid, received string'
					}
				]
			});
		});

		test('unauthenticated call returns -32001', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs,
				db: get_db()
			});
			const res = await rpc_call({
				app: test_app.app,
				path: RPC_PATH,
				method: self_service_role_set_action_spec.method,
				params: { role: 'teacher', enabled: true }
			});
			assert.ok(!res.ok);
			assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.unauthenticated);
		});
	});

	describe('scope isolation', () => {
		// The handler hardcodes `scope_id: null` on grant + filters
		// `p.scope_id === null` on revoke, so self-service is strictly
		// global-scoped. A pre-existing scoped role_grant for the same role must
		// neither satisfy the "already enabled" check nor be touched by a
		// self-revoke. Guards a regression that would silently revoke a
		// caller's scope-bound role_grants.
		test('scoped role_grant neither satisfies enable nor is touched by disable', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs,
				db: get_db()
			});
			const caller = await test_app.create_account({ username: 'set_scope_isolation_user' });
			const headers = caller.create_session_headers();

			const classroom = create_uuid();
			await query_create_role_grant(
				{ db: get_db() },
				{
					actor_id: caller.actor.id,
					role: 'teacher',
					scope_kind: 'classroom',
					scope_id: classroom,
					granted_by: caller.actor.id
				}
			);

			const grant_res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: self_service_role_set_action_spec,
				params: { role: 'teacher', enabled: true },
				headers
			});
			assert.ok(grant_res.ok, JSON.stringify(grant_res));
			assert.strictEqual(grant_res.result.changed, true);

			const after_grant = await get_db().query<{ scope_id: string | null }>(
				`SELECT scope_id FROM role_grant
				 WHERE actor_id = $1 AND role = 'teacher' AND revoked_at IS NULL
				 ORDER BY scope_id NULLS FIRST`,
				[caller.actor.id]
			);
			assert.strictEqual(after_grant.length, 2);
			assert.strictEqual(after_grant[0]!.scope_id, null);
			assert.strictEqual(after_grant[1]!.scope_id, classroom);

			const revoke_res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: self_service_role_set_action_spec,
				params: { role: 'teacher', enabled: false },
				headers
			});
			assert.ok(revoke_res.ok, JSON.stringify(revoke_res));
			assert.strictEqual(revoke_res.result.changed, true);

			const after_revoke = await get_db().query<{ scope_id: string | null }>(
				`SELECT scope_id FROM role_grant
				 WHERE actor_id = $1 AND role = 'teacher' AND revoked_at IS NULL`,
				[caller.actor.id]
			);
			assert.strictEqual(after_revoke.length, 1);
			assert.strictEqual(after_revoke[0]!.scope_id, classroom);
		});
	});
});
