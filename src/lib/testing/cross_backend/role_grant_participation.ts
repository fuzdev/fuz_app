import '../assert_dev_env.ts';

/**
 * Cross-backend parity suite for the flows that confer a role: an admin's
 * immediate assign, global and scoped; an offer the recipient accepts, and that
 * accept replayed; the refusal of an offer to oneself; and a scope's teardown
 * ending the grants and offers at it.
 *
 * Only flows that need a real account or scope belong here. A gate or a denial
 * that one static request shows is a row of
 * `src/test/cross_backend/conformance_participation_cases.ts`.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import type { RoleRegistry } from '../../auth/role_schema.ts';

import { rpc_call, type RpcCallResult } from '../rpc_helpers.ts';
import {
	ERROR_ROLE_GRANT_OFFER_SELF_TARGET,
	ERROR_ROLE_GRANT_OFFER_TERMINAL
} from '../../auth/role_grant_offer_action_specs.ts';
import type { RoleGrantOfferJson } from '../../auth/role_grant_offer_schema.ts';
import { JSONRPC_INVALID_PARAMS, JSONRPC_INVALID_REQUEST } from '../../http/jsonrpc.ts';
import { assert_audit_metadata_fields, find_audit_events } from './audit_cross_helpers.ts';
import { test_if } from './capabilities.ts';
import {
	SPINE_PARTICIPANT_ROLE,
	SPINE_RPC_PATH,
	SPINE_SCOPE_KIND
} from './spine_surface_constants.ts';
import {
	create_spine_space_scope,
	delete_spine_space_scope,
	to_global_only_role_reason,
	type CreateTestScope,
	type DeleteTestScope
} from './test_scope.ts';
import type { SetupTest } from './setup.ts';

export interface RoleGrantParticipationCrossTestOptions {
	/** Per-test fixture producer (in-process or cross-process). */
	readonly setup_test: SetupTest;
	/** RPC endpoint path. Default `/api/rpc`. */
	readonly rpc_path?: string;
	/**
	 * The role conferred — one the backend's registry holds with the `admin`
	 * grant path. Default `SPINE_PARTICIPANT_ROLE`, the spine's own; a backend
	 * with only the builtin roles passes `ROLE_ADMIN`.
	 */
	readonly role?: string;
	/**
	 * A scope kind `role` applies to, for the two scoped cases: the scoped assign
	 * and the scope teardown. `null` skips both. Default `'space'`, or
	 * `null` when `role` applies at the global scope only
	 * (`to_global_only_role_reason`).
	 *
	 * The suite declares the skips of a default `null` itself. The skips of a
	 * `null` passed here go in the backend's `expected_skips`.
	 */
	readonly scope_kind?: string | null;
	/**
	 * The backend's role registry, which says whether `role` applies at the
	 * global scope only. Without it, only a builtin role counts as global-only.
	 */
	readonly roles?: RoleRegistry;
	/**
	 * Makes a live scope of `scope_kind` for the scoped cases, since the grant
	 * verbs refuse a scope that doesn't exist. Default `create_spine_space_scope`,
	 * a `space` cell made through `cell_create`.
	 */
	readonly create_scope?: CreateTestScope;
	/**
	 * Tears down a scope `create_scope` made, for the teardown case. Default
	 * `delete_spine_space_scope` when `create_scope` is the default. A backend
	 * passing its own `create_scope` and no `delete_scope` skips the teardown
	 * case.
	 */
	readonly delete_scope?: DeleteTestScope;
}

export const describe_role_grant_participation_cross_tests = (
	options: RoleGrantParticipationCrossTestOptions
): void => {
	const { setup_test } = options;
	const rpc_path = options.rpc_path ?? SPINE_RPC_PATH;
	const role = options.role ?? SPINE_PARTICIPANT_ROLE;
	const create_scope = options.create_scope ?? create_spine_space_scope(rpc_path);
	const delete_scope =
		options.delete_scope ??
		(options.create_scope === undefined ? delete_spine_space_scope(rpc_path) : null);
	// a global-only role skips the scoped cases, a skip the suite declares
	// itself, since the backend said it by its role and registry
	const global_only_reason =
		options.scope_kind === undefined ? to_global_only_role_reason(role, options.roles) : null;
	const scope_kind =
		options.scope_kind === undefined
			? global_only_reason === null
				? SPINE_SCOPE_KIND
				: null
			: options.scope_kind;
	const suite_reason = global_only_reason ?? undefined;

	const rpc = (
		transport: Parameters<typeof rpc_call>[0]['app'],
		method: string,
		params: unknown,
		headers: Record<string, string>
	): Promise<RpcCallResult> =>
		rpc_call({ app: transport, path: rpc_path, method, params, headers });

	describe('role-gated participation conferral (success paths)', () => {
		test(`admin assigns the ${role} app-role to a fresh account (idempotent)`, async () => {
			const fixture = await setup_test();
			const recipient = await fixture.create_account({ username: 'participation_assignee' });

			// The keeper holds ROLE_ADMIN (seeded by default, as a production
			// bootstrap), so it clears the dispatcher admin gate; `role` is
			// admin-grantable, so it clears the grant-path gate; the recipient is
			// single-actor, so the target actor resolves without `to_actor_id`.
			const first = await rpc(
				fixture.transport,
				'role_grant_assign',
				{ to_account_id: recipient.account.id, role },
				fixture.create_session_headers()
			);
			assert.ok(first.ok, `assign must succeed: ${JSON.stringify(first)}`);
			const assigned = first.result as { ok: boolean; role_grant_id: string };
			assert.strictEqual(assigned.ok, true);
			assert.ok(
				typeof assigned.role_grant_id === 'string' && assigned.role_grant_id.length > 0,
				'assign returns the new role_grant id'
			);

			// Idempotent — re-assigning the active grant returns the existing id.
			const second = await rpc(
				fixture.transport,
				'role_grant_assign',
				{ to_account_id: recipient.account.id, role },
				fixture.create_session_headers()
			);
			assert.ok(second.ok, `re-assign must succeed: ${JSON.stringify(second)}`);
			assert.strictEqual(
				(second.result as { role_grant_id: string }).role_grant_id,
				assigned.role_grant_id,
				're-assigning an active grant returns the existing role_grant id'
			);
		});

		test_if(
			scope_kind !== null,
			`admin assigns a scoped ${role} grant that round-trips scope_kind`,
			async () => {
				const fixture = await setup_test();
				const recipient = await fixture.create_account({ username: 'participation_scoped' });
				const scope_id = await create_scope(fixture);

				const scoped = await rpc(
					fixture.transport,
					'role_grant_assign',
					{
						to_account_id: recipient.account.id,
						role,
						scope_kind,
						scope_id
					},
					fixture.create_session_headers()
				);
				assert.ok(scoped.ok, `scoped assign must succeed: ${JSON.stringify(scoped)}`);
				const scoped_id = (scoped.result as { role_grant_id: string }).role_grant_id;

				const global = await rpc(
					fixture.transport,
					'role_grant_assign',
					{ to_account_id: recipient.account.id, role },
					fixture.create_session_headers()
				);
				assert.ok(global.ok, `global assign must succeed: ${JSON.stringify(global)}`);
				const global_id = (global.result as { role_grant_id: string }).role_grant_id;
				assert.notStrictEqual(global_id, scoped_id, 'the global grant is a distinct row');

				const listed = await rpc(
					fixture.transport,
					'admin_account_find',
					{},
					fixture.create_session_headers()
				);
				assert.ok(listed.ok, `admin_account_find must succeed: ${JSON.stringify(listed)}`);
				const entry = (
					listed.result as {
						accounts: Array<{
							account: { id: string };
							role_grants: Array<{
								id: string;
								role: string;
								scope_kind: string | null;
								scope_id: string | null;
							}>;
						}>;
					}
				).accounts.find((a) => a.account.id === recipient.account.id);
				assert.ok(entry, 'the recipient is listed');
				const by_id = new Map(entry.role_grants.map((g) => [g.id, g]));
				const scoped_row = by_id.get(scoped_id);
				assert.ok(scoped_row, 'the scoped grant is listed');
				assert.strictEqual(scoped_row.role, role);
				assert.strictEqual(scoped_row.scope_kind, scope_kind, 'scope_kind round-trips');
				assert.strictEqual(scoped_row.scope_id, scope_id, 'scope_id round-trips');
				const global_row = by_id.get(global_id);
				assert.ok(global_row, 'the global grant is listed');
				assert.strictEqual(global_row.scope_kind, null);
				assert.strictEqual(global_row.scope_id, null);
			},
			suite_reason
		);

		test(`admin offers the ${role} app-role and the recipient accepts`, async () => {
			const fixture = await setup_test();
			const recipient = await fixture.create_account({ username: 'participation_offeree' });

			const created = await rpc(
				fixture.transport,
				'role_grant_offer_create',
				{ to_account_id: recipient.account.id, role },
				fixture.create_session_headers()
			);
			assert.ok(created.ok, `offer create must succeed: ${JSON.stringify(created)}`);
			const offer_id = (created.result as { offer: { id: string } }).offer.id;

			// The recipient accepts → a role_grant lands.
			const accepted = await rpc(
				fixture.fresh_transport(),
				'role_grant_offer_accept',
				{ offer_id },
				recipient.create_session_headers()
			);
			assert.ok(accepted.ok, `accept must succeed: ${JSON.stringify(accepted)}`);
			assert.ok(
				typeof (accepted.result as { role_grant_id?: unknown }).role_grant_id === 'string',
				'accept lands a role_grant for the app-role'
			);
		});

		test_if(
			scope_kind !== null && delete_scope !== null,
			`a scope's delete revokes its ${role} grants and supersedes its offers (scope_destroyed)`,
			async () => {
				const fixture = await setup_test();
				const member = await fixture.create_account({ username: 'participation_torn_member' });
				const recipient = await fixture.create_account({ username: 'participation_torn_to' });
				const scope_id = await create_scope(fixture);
				const live_scope_id = await create_scope(fixture);
				const assign_at = async (at: string): Promise<string> => {
					const assigned = await rpc(
						fixture.transport,
						'role_grant_assign',
						{ to_account_id: member.account.id, role, scope_kind, scope_id: at },
						fixture.create_session_headers()
					);
					assert.ok(assigned.ok, `scoped assign must succeed: ${JSON.stringify(assigned)}`);
					return (assigned.result as { role_grant_id: string }).role_grant_id;
				};
				const offer_at = async (at: string): Promise<string> => {
					const created = await rpc(
						fixture.transport,
						'role_grant_offer_create',
						{ to_account_id: recipient.account.id, role, scope_kind, scope_id: at },
						fixture.create_session_headers()
					);
					assert.ok(created.ok, `offer create must succeed: ${JSON.stringify(created)}`);
					return (created.result as { offer: { id: string } }).offer.id;
				};
				const grant_id = await assign_at(scope_id);
				const live_grant_id = await assign_at(live_scope_id);
				const offer_id = await offer_at(scope_id);
				const live_offer_id = await offer_at(live_scope_id);

				await delete_scope!(fixture, scope_id);

				// the grant at the deleted scope is gone from the member's active
				// grants; the one at the live scope stays
				const listed = await rpc(
					fixture.fresh_transport(),
					'admin_account_find',
					{},
					fixture.create_session_headers()
				);
				assert.ok(listed.ok, `admin_account_find must succeed: ${JSON.stringify(listed)}`);
				const entry = (
					listed.result as {
						accounts: Array<{ account: { id: string }; role_grants: Array<{ id: string }> }>;
					}
				).accounts.find((a) => a.account.id === member.account.id);
				assert.ok(entry, 'the member is listed');
				const active = entry.role_grants.map((g) => g.id);
				assert.ok(!active.includes(grant_id), 'the grant at the deleted scope is revoked');
				assert.ok(active.includes(live_grant_id), 'the grant at the live scope stays');

				// the offer at the deleted scope is superseded; the live one stays pending
				const pending = await rpc(
					fixture.fresh_transport(),
					'role_grant_offer_find',
					{},
					recipient.create_session_headers()
				);
				assert.ok(pending.ok, JSON.stringify(pending));
				const pending_ids = (pending.result as { offers: Array<{ id: string }> }).offers.map(
					(o) => o.id
				);
				assert.ok(!pending_ids.includes(offer_id), 'the offer at the deleted scope ends');
				assert.ok(pending_ids.includes(live_offer_id), 'the offer at the live scope stays');
				const history = await rpc(
					fixture.fresh_transport(),
					'role_grant_offer_history',
					{},
					fixture.create_session_headers()
				);
				assert.ok(history.ok, JSON.stringify(history));
				const by_id: Map<string, RoleGrantOfferJson> = new Map(
					(history.result as { offers: Array<RoleGrantOfferJson> }).offers.map((o) => [o.id, o])
				);
				const torn_row = by_id.get(offer_id);
				assert.ok(torn_row, "the grantor's history lists the superseded offer");
				assert.ok(torn_row.superseded_at !== null, 'stamped superseded');
				assert.strictEqual(torn_row.accepted_at, null);
				assert.strictEqual(by_id.get(live_offer_id)?.superseded_at, null);

				// accepting the superseded offer is refused as terminal
				const accepted = await rpc(
					fixture.fresh_transport(),
					'role_grant_offer_accept',
					{ offer_id },
					recipient.create_session_headers()
				);
				assert.ok(!accepted.ok, `accept must refuse: ${JSON.stringify(accepted)}`);
				assert.strictEqual(accepted.status, 400);
				assert.strictEqual(accepted.error.code, JSONRPC_INVALID_REQUEST);
				assert.deepStrictEqual(accepted.error.data, { reason: ERROR_ROLE_GRANT_OFFER_TERMINAL });

				// one revoke row for the grant, one supersede row for the offer, both
				// scope_destroyed by the deleter; the live scope's rows none
				const revokes = (
					await find_audit_events(fixture, { event_type: 'role_grant_revoke' }, rpc_path)
				).filter((e) => {
					const id = (e.metadata as { role_grant_id?: unknown } | null)?.role_grant_id;
					return id === grant_id || id === live_grant_id;
				});
				assert.strictEqual(revokes.length, 1, 'one role_grant_revoke row, the torn-down grant');
				assert.strictEqual(revokes[0]!.actor_id, fixture.actor.id);
				assert.strictEqual(revokes[0]!.target_account_id, member.account.id);
				assert.strictEqual(revokes[0]!.target_actor_id, member.actor.id);
				assert_audit_metadata_fields(
					fixture,
					revokes[0]!.metadata,
					{ role, role_grant_id: grant_id, scope_kind, scope_id, reason: 'scope_destroyed' },
					['cause_id']
				);
				const supersedes = (
					await find_audit_events(fixture, { event_type: 'role_grant_offer_supersede' }, rpc_path)
				).filter((e) => {
					const id = (e.metadata as { offer_id?: unknown } | null)?.offer_id;
					return id === offer_id || id === live_offer_id;
				});
				assert.strictEqual(
					supersedes.length,
					1,
					'one role_grant_offer_supersede row, the torn-down offer'
				);
				assert.strictEqual(supersedes[0]!.target_account_id, recipient.account.id);
				assert_audit_metadata_fields(fixture, supersedes[0]!.metadata, {
					offer_id,
					role,
					scope_id,
					reason: 'scope_destroyed',
					cause_id: scope_id
				});
			},
			suite_reason
		);

		/** Offer `role` to `recipient` as the keeper and accept it; returns the ids. */
		const offer_and_accept = async (
			fixture: Awaited<ReturnType<SetupTest>>,
			recipient: Awaited<ReturnType<Awaited<ReturnType<SetupTest>>['create_account']>>
		): Promise<{ offer_id: string; role_grant_id: string }> => {
			const created = await rpc(
				fixture.transport,
				'role_grant_offer_create',
				{ to_account_id: recipient.account.id, role },
				fixture.create_session_headers()
			);
			assert.ok(created.ok, `offer create must succeed: ${JSON.stringify(created)}`);
			const offer_id = (created.result as { offer: { id: string } }).offer.id;
			const accepted = await rpc(
				fixture.fresh_transport(),
				'role_grant_offer_accept',
				{ offer_id },
				recipient.create_session_headers()
			);
			assert.ok(accepted.ok, `accept must succeed: ${JSON.stringify(accepted)}`);
			const { role_grant_id } = accepted.result as { role_grant_id: string };
			return { offer_id, role_grant_id };
		};

		/** How many `event_type` audit rows the keeper can list. */
		const count_audit_rows = async (
			fixture: Awaited<ReturnType<SetupTest>>,
			event_type: string
		): Promise<number> => (await find_audit_events(fixture, { event_type }, rpc_path)).length;

		test('re-accepting an accepted offer answers the same grant and writes no audit row', async () => {
			const fixture = await setup_test();
			const recipient = await fixture.create_account({ username: 'participation_replayer' });
			const { offer_id, role_grant_id } = await offer_and_accept(fixture, recipient);
			const accept_rows = await count_audit_rows(fixture, 'role_grant_offer_accept');
			const create_rows = await count_audit_rows(fixture, 'role_grant_create');
			assert.ok(accept_rows >= 1, 'the accept itself is audited');

			const replayed = await rpc(
				fixture.fresh_transport(),
				'role_grant_offer_accept',
				{ offer_id },
				recipient.create_session_headers()
			);

			assert.ok(replayed.ok, `a replay of a held grant must succeed: ${JSON.stringify(replayed)}`);
			assert.strictEqual(
				(replayed.result as { role_grant_id: string }).role_grant_id,
				role_grant_id,
				'a replay answers the grant the accept minted'
			);
			assert.strictEqual(
				await count_audit_rows(fixture, 'role_grant_offer_accept'),
				accept_rows,
				'a replay writes no role_grant_offer_accept row'
			);
			assert.strictEqual(
				await count_audit_rows(fixture, 'role_grant_create'),
				create_rows,
				'a replay writes no role_grant_create row'
			);
		});

		test('re-accepting an offer whose grant was revoked is refused as terminal', async () => {
			const fixture = await setup_test();
			const recipient = await fixture.create_account({ username: 'participation_revoked' });
			const { offer_id, role_grant_id } = await offer_and_accept(fixture, recipient);
			const revoked = await rpc(
				fixture.transport,
				'role_grant_revoke',
				{ actor_id: recipient.actor.id, role_grant_id },
				fixture.create_session_headers()
			);
			assert.ok(revoked.ok, `revoke must succeed: ${JSON.stringify(revoked)}`);

			const replayed = await rpc(
				fixture.fresh_transport(),
				'role_grant_offer_accept',
				{ offer_id },
				recipient.create_session_headers()
			);

			assert.ok(!replayed.ok, `a replay after revoke must be refused: ${JSON.stringify(replayed)}`);
			assert.strictEqual(replayed.status, 400);
			assert.strictEqual(replayed.error.code, JSONRPC_INVALID_REQUEST);
			assert.deepStrictEqual(replayed.error.data, { reason: ERROR_ROLE_GRANT_OFFER_TERMINAL });
		});

		test('an admin offering to its own account is refused, whatever the id case', async () => {
			const fixture = await setup_test();
			const own_id = fixture.account.id;
			for (const to_account_id of [own_id, own_id.toUpperCase()]) {
				const res = await rpc(
					fixture.transport,
					'role_grant_offer_create',
					{ to_account_id, role },
					fixture.create_session_headers()
				);
				assert.ok(
					!res.ok,
					`a self-offer must be refused (${to_account_id}): ${JSON.stringify(res)}`
				);
				assert.strictEqual(res.status, 400, to_account_id);
				assert.strictEqual(res.error.code, JSONRPC_INVALID_PARAMS, to_account_id);
				assert.deepStrictEqual(
					res.error.data,
					{ reason: ERROR_ROLE_GRANT_OFFER_SELF_TARGET },
					to_account_id
				);
			}
		});
	});
};
