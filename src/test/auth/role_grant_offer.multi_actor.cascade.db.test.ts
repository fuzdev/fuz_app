/**
 * Multi-actor coverage — cascade inheritance.
 *
 * Audit envelopes for `role_grant_offer_retract`, `role_grant_offer_decline`,
 * `role_grant_offer_expire`, and the in-tx `role_grant_offer_supersede` event
 * inherit `to_actor_id` from the offer being terminated. Decline is the
 * exception — it routes back to the grantor, so both target columns
 * carry the grantor side regardless of `to_actor_id`.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';
import { Logger } from '@fuzdev/fuz_util/log.ts';

import { create_test_app } from '#lib/testing/test_app.ts';
import { ROLE_ADMIN } from '#lib/auth/role_schema.ts';
import {
	role_grant_offer_create_action_spec,
	role_grant_offer_decline_action_spec,
	role_grant_offer_retract_action_spec
} from '#lib/auth/role_grant_offer_action_specs.ts';
import {
	query_accept_offer,
	query_role_grant_offer_create
} from '#lib/auth/role_grant_offer_queries.ts';
import { cleanup_expired_role_grant_offers } from '#lib/auth/cleanup.ts';
import { create_audit_emitter } from '#lib/auth/audit_emitter.ts';
import { noop_connection_closer } from '#lib/actions/connection_closer.ts';
import type { AuditLogEvent } from '#lib/auth/audit_log_schema.ts';
import { rpc_call_for_spec } from '#lib/testing/rpc_helpers.ts';

import { describe_db } from '../auth_db_default.ts';
import {
	RPC_PATH,
	create_route_specs,
	session_cookie_name
} from './role_grant_offer_test_helpers.ts';
import { create_multi_actor_helpers } from './role_grant_offer.multi_actor.fixtures.ts';
import { offer_grantor_check_admit_all } from './offer_grantor_check_helpers.ts';

const log = new Logger('test', { level: 'off' });

describe_db('role_grant_offer.multi_actor — cascade', (get_db) => {
	const { build_app_with_audit } = create_multi_actor_helpers(get_db);

	describe('cascade inheritance', () => {
		test('actor-targeted retract carries the actor on the audit envelope', async () => {
			const events: Array<AuditLogEvent> = [];
			const test_app = await build_app_with_audit(events);
			const recipient = await test_app.create_account({ username: 'multi_actor_retract' });

			const create_res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: role_grant_offer_create_action_spec,
				params: {
					to_account_id: recipient.account.id,
					to_actor_id: recipient.actor.id,
					role: ROLE_ADMIN
				},
				headers: test_app.create_session_headers()
			});
			assert.ok(create_res.ok);

			events.length = 0;
			const retract_res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: role_grant_offer_retract_action_spec,
				params: { offer_id: create_res.result.offer.id },
				headers: test_app.create_session_headers()
			});
			assert.ok(retract_res.ok);

			const retract_event = events.find((e) => e.event_type === 'role_grant_offer_retract');
			assert.ok(retract_event);
			assert.strictEqual(retract_event.target_account_id, recipient.account.id);
			assert.strictEqual(retract_event.target_actor_id, recipient.actor.id);
		});

		test('actor-targeted decline still puts the grantor in both target columns', async () => {
			const events: Array<AuditLogEvent> = [];
			const test_app = await build_app_with_audit(events);
			const recipient = await test_app.create_account({ username: 'multi_actor_decline' });

			const create_res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: role_grant_offer_create_action_spec,
				params: {
					to_account_id: recipient.account.id,
					to_actor_id: recipient.actor.id,
					role: ROLE_ADMIN
				},
				headers: test_app.create_session_headers()
			});
			assert.ok(create_res.ok);

			events.length = 0;
			const decline_res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: role_grant_offer_decline_action_spec,
				params: { offer_id: create_res.result.offer.id },
				headers: recipient.create_session_headers()
			});
			assert.ok(decline_res.ok);

			const decline_event = events.find((e) => e.event_type === 'role_grant_offer_decline');
			assert.ok(decline_event);
			// Decline is *to* the offering actor — both target columns
			// carry the grantor side, regardless of `to_actor_id` semantics.
			assert.strictEqual(decline_event.target_account_id, test_app.backend.account.id);
			assert.strictEqual(decline_event.target_actor_id, test_app.backend.actor.id);
		});

		test('expired actor-targeted offer carries the actor on the role_grant_offer_expire envelope', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs,
				db: get_db()
			});
			const recipient = await test_app.create_account({ username: 'multi_actor_expire' });

			// Already-past actor-targeted offer — `query_role_grant_offer_create`
			// doesn't reject past `expires_at` at the query layer, so we can
			// shape the row without raw SQL.
			const { id: offer_id } = await query_role_grant_offer_create(
				{ db: get_db() },
				{
					from_actor_id: test_app.backend.actor.id,
					to_account_id: recipient.account.id,
					to_actor_id: recipient.actor.id,
					role: ROLE_ADMIN,
					expires_at: new Date(Date.now() - 60 * 1000)
				}
			);

			const captured: Array<AuditLogEvent> = [];
			const cleanup_log = new Logger('test_expire', { level: 'off' });
			const count = await cleanup_expired_role_grant_offers({
				db: get_db(),
				log: cleanup_log,
				// the offer sweep closes nothing
				connection_closer: noop_connection_closer,
				audit: create_audit_emitter({
					db: get_db(),
					log: cleanup_log,
					on_audit_event: (event) => {
						captured.push(event);
					}
				})
			});
			assert.ok(count >= 1);
			const expire_event = captured.find(
				(e) =>
					e.event_type === 'role_grant_offer_expire' &&
					(e.metadata as { offer_id?: string }).offer_id === offer_id
			);
			assert.ok(expire_event);
			assert.strictEqual(expire_event.target_account_id, recipient.account.id);
			assert.strictEqual(expire_event.target_actor_id, recipient.actor.id);
		});

		test('supersede cascade inherits to_actor_id when the sibling was actor-targeted', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs,
				db: get_db()
			});
			const recipient = await test_app.create_account({ username: 'multi_actor_supersede' });
			const grantor_b = await test_app.create_account({
				username: 'multi_actor_supersede_b',
				roles: [ROLE_ADMIN]
			});

			// Offer A — account-grain (no `to_actor_id`).
			const offer_a_res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: role_grant_offer_create_action_spec,
				params: { to_account_id: recipient.account.id, role: ROLE_ADMIN },
				headers: test_app.create_session_headers()
			});
			assert.ok(offer_a_res.ok);
			// Offer B — actor-targeted at the recipient's actor; from a
			// different grantor so the partial unique index allows both
			// to coexist.
			const offer_b_res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: role_grant_offer_create_action_spec,
				params: {
					to_account_id: recipient.account.id,
					to_actor_id: recipient.actor.id,
					role: ROLE_ADMIN
				},
				headers: grantor_b.create_session_headers()
			});
			assert.ok(offer_b_res.ok);

			// Accept A — supersedes B in-tx. Audit emission is in-tx,
			// not via fire-and-forget; assert against the DB.
			const accept_result = await get_db().transaction(async (tx) =>
				query_accept_offer(
					{ db: tx, log },
					{
						offer_id: offer_a_res.result.offer.id,
						to_account_id: recipient.account.id,
						actor_id: recipient.actor.id,
						ip: null
					},
					offer_grantor_check_admit_all
				)
			);
			assert.strictEqual(accept_result.superseded_offers.length, 1);
			const supersede_event = accept_result.audit_events.find(
				(e) => e.event_type === 'role_grant_offer_supersede'
			);
			assert.ok(supersede_event);
			assert.strictEqual(supersede_event.target_account_id, recipient.account.id);
			assert.strictEqual(supersede_event.target_actor_id, recipient.actor.id);
		});
	});
});
