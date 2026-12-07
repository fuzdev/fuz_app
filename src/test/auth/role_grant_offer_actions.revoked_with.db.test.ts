/**
 * `role_grant_revoke` — the `RoleSpec.revoked_with` cascade.
 *
 * An admin's revoke of an actor's global grant of an anchor role revokes, in
 * the same transaction, the actor's grants of every role declaring it, at any
 * scope: each its own `role_grant_revoke` row (`reason`
 * `role_grant_revoked_with`, `cause_id` the anchor grant) and its own
 * `role_grant_revoked` notification. A scoped anchor grant's revoke and a
 * self-service disable cascade nothing, and nothing outside the actor's
 * dependents moves. Twin of the Rust `fuz_auth` `tests/role_grant_offer.rs`
 * revoked-with cases.
 *
 * @module
 */

import { test, assert } from 'vitest';

import { create_test_app } from '#lib/testing/test_app.ts';
import { create_rpc_endpoint } from '#lib/actions/action_rpc.ts';
import { create_role_grant_offer_actions } from '#lib/auth/role_grant_offer_actions.ts';
import { create_self_service_role_actions } from '#lib/auth/self_service_role_actions.ts';
import { create_role_registry, ROLE_GRANT_REVOKED_WITH_REASON } from '#lib/auth/role_schema.ts';
import { create_scope_kind_registry } from '#lib/auth/scope_kind_schema.ts';
import { query_create_role_grant } from '#lib/auth/role_grant_queries.ts';
import { create_uuid, type Uuid } from '#lib/primitive_schemas.ts';
import { rpc_call } from '#lib/testing/rpc_helpers.ts';
import type { AppServerContext } from '#lib/server/app_server_context.ts';
import type { RouteSpec } from '#lib/http/route_spec.ts';

import { describe_db } from '../auth_db_default.ts';
import { create_capture_sender, type CapturedNotificationCall } from './notification_helpers.ts';
import { scope_exists_any } from './scope_kind_test_helpers.ts';

const session_cookie_name = '__Host-test_session';
const RPC_PATH = '/api/rpc';

const ANCHOR = 'participant';
const DEPENDENT = 'participant_lead';
const OTHER = 'bystander';

const roles = create_role_registry(
	[
		{ name: ANCHOR, grant_paths: ['admin', 'self_service'], applicable_scope_kinds: ['space'] },
		{
			name: DEPENDENT,
			grant_paths: ['admin'],
			applicable_scope_kinds: ['space'],
			revoked_with: ANCHOR
		},
		{ name: OTHER, grant_paths: ['admin'], applicable_scope_kinds: ['space'] }
	],
	{
		scope_kinds: create_scope_kind_registry({
			space: { description: 'a test scope', exists: scope_exists_any }
		})
	}
);

const create_route_specs =
	(calls: Array<CapturedNotificationCall>) =>
	(ctx: AppServerContext): Array<RouteSpec> => {
		ctx.deps.notification_sender.add(create_capture_sender(calls));
		return create_rpc_endpoint({
			record_role_snapshot_refusal: null,
			notification_sender: ctx.deps.notification_sender,
			action_ip_rate_limiter: null,
			action_account_rate_limiter: null,
			action_mutation_rate_limiter: null,
			action_method_rate_limiters: new Map(),
			path: RPC_PATH,
			actions: [
				...create_role_grant_offer_actions(ctx.deps, { roles }),
				...create_self_service_role_actions(ctx.deps, { roles })
			],
			log: ctx.deps.log
		});
	};

describe_db('role_grant_offer_actions.revoked_with', (get_db) => {
	const setup = async (username: string) => {
		const calls: Array<CapturedNotificationCall> = [];
		const test_app = await create_test_app({
			session_cookie_name,
			create_route_specs: create_route_specs(calls),
			db: get_db()
		});
		const target = await test_app.create_account({ username });
		const bystander = await test_app.create_account({ username: `${username}_other` });
		const grant = (actor_id: Uuid, role: string, scope_id: Uuid | null) =>
			query_create_role_grant(
				{ db: get_db() },
				{
					actor_id,
					role,
					scope_kind: scope_id ? 'space' : null,
					scope_id,
					granted_by: test_app.backend.actor.id
				}
			);
		const is_revoked = async (id: Uuid) =>
			(
				await get_db().query_one<{ revoked_at: string | null }>(
					`SELECT revoked_at FROM role_grant WHERE id = $1`,
					[id]
				)
			)?.revoked_at != null;
		const revoke = (actor_id: Uuid, role_grant_id: Uuid) =>
			rpc_call({
				app: test_app.app,
				path: RPC_PATH,
				method: 'role_grant_revoke',
				params: { actor_id, role_grant_id },
				headers: test_app.create_session_headers()
			});
		return { calls, test_app, target, bystander, grant, is_revoked, revoke };
	};

	test("an admin's revoke of a global anchor revokes the actor's dependents at every scope", async () => {
		const { calls, target, bystander, grant, is_revoked, revoke } =
			await setup('revoked_with_cascade');
		const space_a = create_uuid();
		const space_b = create_uuid();
		const anchor = await grant(target.actor.id, ANCHOR, null);
		const dependents = [
			await grant(target.actor.id, DEPENDENT, null),
			await grant(target.actor.id, DEPENDENT, space_a),
			await grant(target.actor.id, DEPENDENT, space_b)
		];
		// the cascade revokes in id order
		const ordered = [...dependents].sort((a, b) => (a.id < b.id ? -1 : 1));
		const unrelated = await grant(target.actor.id, OTHER, space_a);
		const scoped_anchor = await grant(target.actor.id, ANCHOR, space_a);
		const others_dependent = await grant(bystander.actor.id, DEPENDENT, space_a);

		const res = await revoke(target.actor.id, anchor.id);
		assert.ok(res.ok, JSON.stringify(res));

		assert.isTrue(await is_revoked(anchor.id));
		for (const d of dependents) assert.isTrue(await is_revoked(d.id));
		assert.isFalse(await is_revoked(unrelated.id), 'another role stays');
		assert.isFalse(await is_revoked(scoped_anchor.id), 'the anchor at a scope stays');
		assert.isFalse(await is_revoked(others_dependent.id), "another actor's dependent stays");

		const stamps = await get_db().query<{ revoked_by: string; revoked_reason: string }>(
			`SELECT revoked_by, revoked_reason FROM role_grant WHERE id = ANY($1)`,
			[dependents.map((d) => d.id)]
		);
		for (const s of stamps) assert.strictEqual(s.revoked_reason, ROLE_GRANT_REVOKED_WITH_REASON);

		const rows = await get_db().query<{
			target_actor_id: string;
			metadata: Record<string, unknown>;
		}>(
			`SELECT target_actor_id, metadata FROM audit_log
			 WHERE event_type = 'role_grant_revoke' AND outcome = 'success' AND target_actor_id = $1
			 ORDER BY seq`,
			[target.actor.id]
		);
		assert.strictEqual(rows.length, 1 + dependents.length);
		assert.deepEqual(rows[0]!.metadata, {
			role: ANCHOR,
			role_grant_id: anchor.id,
			scope_kind: null,
			scope_id: null
		});
		assert.deepEqual(
			rows.slice(1).map((r) => r.metadata),
			ordered.map((d) => ({
				role: DEPENDENT,
				role_grant_id: d.id,
				scope_kind: d.scope_id ? 'space' : null,
				scope_id: d.scope_id,
				reason: ROLE_GRANT_REVOKED_WITH_REASON,
				cause_id: anchor.id
			}))
		);

		const revoked_notes = calls.filter((c) => c.method === 'role_grant_revoked');
		assert.deepEqual(
			revoked_notes.map((c) => [
				c.account_id,
				(c.params as { role_grant_id: string; reason: string | null }).role_grant_id,
				(c.params as { reason: string | null }).reason
			]),
			[
				[target.account.id, anchor.id, null],
				...ordered.map((d) => [target.account.id, d.id, ROLE_GRANT_REVOKED_WITH_REASON])
			]
		);
	});

	test("a scoped anchor grant's revoke cascades nothing", async () => {
		const { target, grant, is_revoked, revoke } = await setup('revoked_with_scoped');
		const space = create_uuid();
		const scoped_anchor = await grant(target.actor.id, ANCHOR, space);
		const dependent = await grant(target.actor.id, DEPENDENT, space);
		const res = await revoke(target.actor.id, scoped_anchor.id);
		assert.ok(res.ok, JSON.stringify(res));
		assert.isTrue(await is_revoked(scoped_anchor.id));
		assert.isFalse(await is_revoked(dependent.id));
	});

	test('a self-service disable of the anchor cascades nothing', async () => {
		const { test_app, target, grant, is_revoked } = await setup('revoked_with_self');
		const enabled = await rpc_call({
			app: test_app.app,
			path: RPC_PATH,
			method: 'self_service_role_set',
			params: { role: ANCHOR, enabled: true },
			headers: target.create_session_headers()
		});
		assert.ok(enabled.ok, JSON.stringify(enabled));
		const dependent = await grant(target.actor.id, DEPENDENT, create_uuid());
		const disabled = await rpc_call({
			app: test_app.app,
			path: RPC_PATH,
			method: 'self_service_role_set',
			params: { role: ANCHOR, enabled: false },
			headers: target.create_session_headers()
		});
		assert.ok(disabled.ok, JSON.stringify(disabled));
		assert.isFalse(await is_revoked(dependent.id));
	});
});
