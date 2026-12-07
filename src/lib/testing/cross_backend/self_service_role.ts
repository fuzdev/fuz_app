import '../assert_dev_env.ts';

/**
 * Cross-backend parity suite for `self_service_role_set` — an admin's revoke
 * sticks — and the `RoleSpec.revoked_with` cascade beside it.
 *
 * `self_service_role_set` is opt-in (not in the standard bundle); every spine
 * binary live-mounts it over the spine's roles but keeps it off the declared
 * surface (`create_spine_surface_spec`), as it does `actor_lookup`. The suite
 * holds the twins to one answer, one audit row and one rule:
 *
 * - **eligibility** — a registered role outside the eligible list
 *   (`SPINE_PARTICIPANT_ROLE`) is 403 `role_not_self_service_eligible`, `role
 *   not eligible for self-service`, and grants nothing;
 * - **an admin's revoke sticks** — after the keeper's `role_grant_revoke` of
 *   the account's self-enabled `SPINE_SELF_SERVICE_ROLE`, the enable is 403
 *   `role_self_service_revoked`, `role was revoked by an admin`, with a
 *   `role_grant_create` failure row and no grant;
 * - **an admin's `role_grant_assign` clears it** — a self disable then enable
 *   re-grants;
 * - **an accepted admin offer clears it** — the same;
 * - **the `revoked_with` cascade** — the keeper's revoke of a global
 *   `SPINE_PARTICIPANT_ROLE` grant revokes the actor's
 *   `SPINE_PARTICIPANT_LEAD_ROLE` grant with it: one `role_grant_revoke` row
 *   each, the dependent's with `reason` `role_grant_revoked_with` and the
 *   anchor as `cause_id`, and the pending offer of the dependent superseded
 *   with the dependent's revoke as its `cause_id`.
 *
 * Runs cross-process only, under `spine_suites.cross.test.ts`; the in-process
 * twins are `auth/self_service_role_actions.revoke_sticks.db.test.ts` and
 * `auth/role_grant_offer_actions.revoked_with.db.test.ts`. Ungated: every
 * spine mounts the toggle.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import { ROLE_GRANT_REVOKED_WITH_REASON } from '../../auth/role_schema.ts';
import {
	ERROR_ROLE_NOT_SELF_SERVICE_ELIGIBLE,
	ERROR_ROLE_SELF_SERVICE_REVOKED
} from '../../auth/self_service_role_action_specs.ts';
import { JSONRPC_ERROR_CODES } from '../../http/jsonrpc_errors.ts';
import type { TestAccount } from '../test_app.ts';
import { assert_audit_metadata_fields, list_audit_events } from './audit_cross_helpers.ts';
import { cross_rpc_call, error_reason, type RpcResult } from './cross_rpc.ts';
import {
	create_active_role_grant,
	create_pending_role_grant_offer
} from './role_grant_cross_helpers.ts';
import type { RpcPathCrossSuiteOptions, TestFixture } from './setup.ts';
import {
	SPINE_PARTICIPANT_LEAD_ROLE,
	SPINE_PARTICIPANT_ROLE,
	SPINE_RPC_PATH,
	SPINE_SELF_SERVICE_ROLE
} from './spine_surface_constants.ts';

/** Options for the self-service role parity suite — the standard RPC-path shape. */
export type SelfServiceRoleCrossTestOptions = RpcPathCrossSuiteOptions;

export const describe_self_service_role_cross_tests = (
	options: SelfServiceRoleCrossTestOptions
): void => {
	const { setup_test } = options;
	const rpc_path = options.rpc_path ?? SPINE_RPC_PATH;

	const call = (
		fixture: TestFixture,
		headers: Record<string, string>,
		method: string,
		params: unknown
	): Promise<RpcResult> =>
		cross_rpc_call(fixture.fresh_transport(), rpc_path, method, params, headers);

	const toggle = (fixture: TestFixture, account: TestAccount, enabled: boolean) =>
		call(fixture, account.create_session_headers(), 'self_service_role_set', {
			role: SPINE_SELF_SERVICE_ROLE,
			enabled
		});

	const assert_toggled = (res: RpcResult, enabled: boolean, changed: boolean): void => {
		assert.ok(res.ok, JSON.stringify(res.error));
		assert.deepStrictEqual(res.result, { ok: true, enabled, changed });
	};

	/** The account self-enables the role, and the keeper revokes that grant. */
	const admin_revokes_self_grant = async (
		fixture: TestFixture,
		account: TestAccount
	): Promise<void> => {
		assert_toggled(await toggle(fixture, account, true), true, true);
		// the grant's id, off the success row the toggle wrote
		const created = await list_audit_events(
			fixture,
			{ event_type: 'role_grant_create', outcome: 'success', account_id: account.account.id },
			rpc_path
		);
		const role_grant_id = created[0]?.metadata?.role_grant_id;
		assert.ok(typeof role_grant_id === 'string', 'the toggle audited its grant');
		const revoked = await call(fixture, fixture.create_session_headers(), 'role_grant_revoke', {
			actor_id: account.actor.id,
			role_grant_id
		});
		assert.ok(revoked.ok, JSON.stringify(revoked.error));
	};

	describe('self_service_role_set parity', () => {
		test('a registered role outside the eligible list is refused, and nothing is granted', async () => {
			const fixture = await setup_test();
			const account = await fixture.create_account({ username: 'ss_ineligible' });

			const res = await call(fixture, account.create_session_headers(), 'self_service_role_set', {
				role: SPINE_PARTICIPANT_ROLE,
				enabled: true
			});
			assert.strictEqual(res.status, 403);
			assert.strictEqual(res.error?.code, JSONRPC_ERROR_CODES.forbidden);
			assert.strictEqual(res.error?.message, 'role not eligible for self-service');
			assert.strictEqual(error_reason(res), ERROR_ROLE_NOT_SELF_SERVICE_ELIGIBLE);

			const created = await list_audit_events(
				fixture,
				{ event_type: 'role_grant_create', outcome: 'success', account_id: account.account.id },
				rpc_path
			);
			assert.strictEqual(created.length, 0, 'no grant written');
		});

		test("an admin's revoke sticks: the enable is refused and audited", async () => {
			const fixture = await setup_test();
			const account = await fixture.create_account({ username: 'ss_sticks_refused' });
			await admin_revokes_self_grant(fixture, account);

			const res = await toggle(fixture, account, true);
			assert.strictEqual(res.status, 403);
			assert.strictEqual(res.error?.code, JSONRPC_ERROR_CODES.forbidden);
			assert.strictEqual(res.error?.message, 'role was revoked by an admin');
			assert.strictEqual(error_reason(res), ERROR_ROLE_SELF_SERVICE_REVOKED);

			const failures = await list_audit_events(
				fixture,
				{ event_type: 'role_grant_create', outcome: 'failure', account_id: account.account.id },
				rpc_path
			);
			assert.strictEqual(failures.length, 1, 'one failure row');
			const row = failures[0]!;
			assert.strictEqual(row.actor_id, account.actor.id);
			assert.strictEqual(row.account_id, account.account.id);
			assert.strictEqual(row.target_account_id, account.account.id);
			assert.strictEqual(row.target_actor_id, account.actor.id);
			assert_audit_metadata_fields(fixture, row.metadata, {
				role: SPINE_SELF_SERVICE_ROLE,
				scope_kind: null,
				scope_id: null,
				self_service: true,
				reason: ERROR_ROLE_SELF_SERVICE_REVOKED
			});
			const successes = await list_audit_events(
				fixture,
				{ event_type: 'role_grant_create', outcome: 'success', account_id: account.account.id },
				rpc_path
			);
			assert.strictEqual(successes.length, 1, 'only the first enable granted');
		});

		test("an admin's role_grant_assign clears it", async () => {
			const fixture = await setup_test();
			const account = await fixture.create_account({ username: 'ss_sticks_assign' });
			await admin_revokes_self_grant(fixture, account);
			const assigned = await call(fixture, fixture.create_session_headers(), 'role_grant_assign', {
				to_account_id: account.account.id,
				role: SPINE_SELF_SERVICE_ROLE
			});
			assert.ok(assigned.ok, JSON.stringify(assigned.error));
			assert_toggled(await toggle(fixture, account, false), false, true);
			assert_toggled(await toggle(fixture, account, true), true, true);
		});

		test('an accepted admin offer clears it', async () => {
			const fixture = await setup_test();
			const account = await fixture.create_account({ username: 'ss_sticks_offer' });
			await admin_revokes_self_grant(fixture, account);
			await create_active_role_grant(fixture, account, {
				role: SPINE_SELF_SERVICE_ROLE,
				rpc_path
			});
			assert_toggled(await toggle(fixture, account, false), false, true);
			assert_toggled(await toggle(fixture, account, true), true, true);
		});
	});

	describe('revoked_with parity', () => {
		test("an admin's revoke of a global anchor revokes the dependent with it", async () => {
			const fixture = await setup_test();
			const account = await fixture.create_account({ username: 'ss_revoked_with' });
			const anchor_id = await create_active_role_grant(fixture, account, {
				role: SPINE_PARTICIPANT_ROLE,
				rpc_path
			});
			const dependent_id = await create_active_role_grant(fixture, account, {
				role: SPINE_PARTICIPANT_LEAD_ROLE,
				rpc_path
			});
			// a pending offer of the dependent keeps nothing alive: the cascade
			// supersedes the revokee's incoming siblings with each grant
			const sibling = await create_pending_role_grant_offer(
				fixture,
				account.account.id,
				fixture.create_session_headers(),
				{ role: SPINE_PARTICIPANT_LEAD_ROLE, rpc_path }
			);

			const revoked = await call(fixture, fixture.create_session_headers(), 'role_grant_revoke', {
				actor_id: account.actor.id,
				role_grant_id: anchor_id
			});
			assert.ok(revoked.ok, JSON.stringify(revoked.error));
			assert.deepStrictEqual(revoked.result, { ok: true, revoked: true });

			const rows = await list_audit_events(
				fixture,
				{ event_type: 'role_grant_revoke', outcome: 'success', account_id: account.account.id },
				rpc_path
			);
			const by_grant = new Map(rows.map((r) => [r.metadata?.role_grant_id, r]));
			const anchor_row = by_grant.get(anchor_id);
			const dependent_row = by_grant.get(dependent_id);
			assert.ok(anchor_row, 'the anchor revoke is audited');
			assert.ok(dependent_row, 'the dependent revoke is audited');
			assert.ok(dependent_row.seq > anchor_row.seq, 'the dependent after the anchor');
			assert_audit_metadata_fields(
				fixture,
				anchor_row.metadata,
				{
					role: SPINE_PARTICIPANT_ROLE,
					role_grant_id: anchor_id,
					scope_kind: null,
					scope_id: null
				},
				['reason', 'cause_id']
			);
			assert_audit_metadata_fields(fixture, dependent_row.metadata, {
				role: SPINE_PARTICIPANT_LEAD_ROLE,
				role_grant_id: dependent_id,
				scope_kind: null,
				scope_id: null,
				reason: ROLE_GRANT_REVOKED_WITH_REASON,
				cause_id: anchor_id
			});
			assert.strictEqual(dependent_row.actor_id, fixture.actor.id, 'revoked by the admin');
			assert.strictEqual(dependent_row.target_actor_id, account.actor.id);

			// the pending offer of the dependent ended with it, caused by its revoke
			const supersedes = await list_audit_events(
				fixture,
				{
					event_type: 'role_grant_offer_supersede',
					outcome: 'success',
					account_id: account.account.id
				},
				rpc_path
			);
			const supersede_row = supersedes.find((r) => r.metadata?.offer_id === sibling.id);
			assert.ok(supersede_row, 'the superseded offer is audited');
			assert_audit_metadata_fields(fixture, supersede_row.metadata, {
				offer_id: sibling.id,
				role: SPINE_PARTICIPANT_LEAD_ROLE,
				scope_id: null,
				reason: 'role_grant_revoked',
				cause_id: dependent_id
			});

			// the dependent is gone: revoking it again finds no grant
			const again = await call(fixture, fixture.create_session_headers(), 'role_grant_revoke', {
				actor_id: account.actor.id,
				role_grant_id: dependent_id
			});
			assert.strictEqual(again.status, 404);
		});
	});
};
