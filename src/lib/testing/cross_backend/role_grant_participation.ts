import '../assert_dev_env.ts';

/**
 * Cross-backend parity suite for **role-gated participation conferral — the
 * success paths**. The imperative escape hatch beneath the declarative
 * `conformance_participation_cases.ts`: the multi-step flows that need a real
 * recipient account (so a static conformance row can't express them) — an
 * admin assigns the `participant` app-role, and an admin offers it through the
 * consent flow and the recipient accepts.
 *
 * Proves the two conferral *write* paths agree on both spines (TS spine binary
 * + Rust `testing_spine_stub`):
 *
 * - **immediate assign** — `role_grant_assign` of the admin-grantable
 *   `participant` role lands a grant and returns `{ok, role_grant_id}`;
 *   re-assigning the active grant is idempotent (same id).
 * - **consent flow** — `role_grant_offer_create` of `participant` (admin-only)
 *   → the recipient `role_grant_offer_accept`s → a role_grant lands.
 * - **offer replay** — re-accepting an accepted offer whose grant still
 *   stands answers `200` with the same `role_grant_id` and writes no audit
 *   row; once the grant is revoked, the replay is refused `invalid_request`
 *   with reason `role_grant_offer_terminal` (never the revoked grant's id).
 * - **no self-offer, in either case** — an admin offering to its own
 *   account is refused `invalid_params` with reason
 *   `role_grant_offer_self_target`, whether the id is sent lowercase or
 *   uppercase: both spines canonicalize the id before comparing it with the
 *   grantor's account.
 * - **scoped assign** — `role_grant_assign` of `participant` with a paired
 *   `scope_kind` + `scope_id` lands a scoped grant carrying both, read back
 *   through `admin_account_list`, distinct from the global grant. Its scope is
 *   a live one `create_scope` makes (a `space` cell by default): the grant
 *   verbs refuse a scope that doesn't exist.
 * - **an offer at a dead scope** — a scoped offer whose scope ended since
 *   (`delete_scope`, a `cell_delete` by default) is refused at accept with 404
 *   `role_grant_scope_not_found` and stays pending; and a revoke of another of
 *   its grantor's grants re-checks the grantor's outgoing offers, superseding
 *   it (`role_grant_offer_supersede`, reason `role_grant_revoked`, the revoked
 *   grant as cause) while one at a live scope stays — under the default
 *   admin-only offer policy, where the grantor's kept `admin` still admits it.
 *
 * The single-request gate/denial matrix (grantability refusal, admin-only
 * conferral, dispatcher admin gate, auth) lives in the declarative table
 * (`conformance_participation_cases.ts`) — keep new single-request assertions
 * there; this suite is only for flows the table cannot carry.
 *
 * The `participant` role is registered admin-grantable on both spines
 * (`spine_roles` / the Rust stub's `RoleRegistry`), so the suite is ungated;
 * every spine mounts the standard RPC surface it drives.
 * The role is the `role` option, `participant` by default: a backend without
 * it passes another admin-grantable role (`ROLE_ADMIN` for one with only the
 * builtins, which skips the scoped case — builtins are global-only).
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import { is_builtin_role, ROLE_ADMIN } from '../../auth/role_schema.ts';

import { rpc_call, type RpcCallResult } from '../rpc_helpers.ts';
import {
	ERROR_ROLE_GRANT_OFFER_SELF_TARGET,
	ERROR_ROLE_GRANT_OFFER_TERMINAL,
	ERROR_ROLE_GRANT_SCOPE_NOT_FOUND
} from '../../auth/role_grant_offer_action_specs.ts';
import type { RoleGrantOfferJson } from '../../auth/role_grant_offer_schema.ts';
import { JSONRPC_INVALID_PARAMS, JSONRPC_INVALID_REQUEST } from '../../http/jsonrpc.ts';
import { assert_audit_metadata_fields, list_audit_events } from './audit_cross_helpers.ts';
import { create_active_role_grant } from './role_grant_cross_helpers.ts';
import { test_if } from './capabilities.ts';
import {
	SPINE_PARTICIPANT_ROLE,
	SPINE_RPC_PATH,
	SPINE_SCOPE_KIND
} from './spine_surface_constants.ts';
import {
	create_spine_space_scope,
	delete_spine_space_scope,
	type CreateTestScope,
	type DeleteTestScope
} from './test_scope.ts';
import type { SetupTest } from './setup.ts';

/** Options for the role-gated-participation success-path parity suite. */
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
	 * A scope kind `role` applies to, for the scoped-assign case; `null` skips
	 * that case. Default `'space'` (the spine participant's), or `null` for a
	 * builtin role, which is global-only (a scoped builtin is refused
	 * `role_grant_builtin_scoped`).
	 */
	readonly scope_kind?: string | null;
	/**
	 * Makes a live scope of `scope_kind` for the scoped-assign case — the grant
	 * verbs refuse a scope that doesn't exist. Default
	 * `create_spine_space_scope` (a `space` cell, the spine's scope kind).
	 */
	readonly create_scope?: CreateTestScope;
	/**
	 * Ends a scope `create_scope` made, for the dead-scope accept case. Default
	 * `delete_spine_space_scope` when `create_scope` is the default; a backend
	 * passing its own `create_scope` and no `delete_scope` skips that case.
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
	const scope_kind =
		options.scope_kind === undefined
			? is_builtin_role(role)
				? null
				: SPINE_SCOPE_KIND
			: options.scope_kind;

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
			// bootstrap), so it clears the dispatcher admin gate; `participant` is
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
					'admin_account_list',
					{},
					fixture.create_session_headers()
				);
				assert.ok(listed.ok, `admin_account_list must succeed: ${JSON.stringify(listed)}`);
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
			}
		);

		test(`admin offers the ${role} app-role and the recipient accepts`, async () => {
			const fixture = await setup_test();
			const recipient = await fixture.create_account({ username: 'participation_offeree' });

			// Admin-only conferral via the consent flow: the keeper (admin) offers
			// the app-role, proving the widened grant-path gate admits it through
			// the offer path too.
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
			`an offer of ${role} at a scope ended since refuses at accept, and stays pending`,
			async () => {
				const fixture = await setup_test();
				const recipient = await fixture.create_account({ username: 'participation_dead_scope' });
				const scope_id = await create_scope(fixture);
				const created = await rpc(
					fixture.transport,
					'role_grant_offer_create',
					{ to_account_id: recipient.account.id, role, scope_kind, scope_id },
					fixture.create_session_headers()
				);
				assert.ok(created.ok, `offer create must succeed: ${JSON.stringify(created)}`);
				const offer_id = (created.result as { offer: { id: string } }).offer.id;

				await delete_scope!(fixture, scope_id);

				const accepted = await rpc(
					fixture.fresh_transport(),
					'role_grant_offer_accept',
					{ offer_id },
					recipient.create_session_headers()
				);
				assert.ok(!accepted.ok, `accept must refuse: ${JSON.stringify(accepted)}`);
				assert.strictEqual(accepted.status, 404);
				assert.deepStrictEqual(accepted.error.data, { reason: ERROR_ROLE_GRANT_SCOPE_NOT_FOUND });

				// still pending, unchanged: the recipient's incoming list and the
				// grantor's history carry it at its scope, with no terminal stamp
				const read_back = async (method: string, headers: Record<string, string>) => {
					const res = await rpc(fixture.fresh_transport(), method, {}, headers);
					assert.ok(res.ok, `${method}: ${JSON.stringify(res)}`);
					const offer = (res.result as { offers: Array<RoleGrantOfferJson> }).offers.find(
						(o) => o.id === offer_id
					);
					assert.ok(offer, `${method} carries the refused offer`);
					return offer;
				};
				for (const [method, headers] of [
					['role_grant_offer_list', recipient.create_session_headers()],
					['role_grant_offer_history', fixture.create_session_headers()]
				] as const) {
					const offer = await read_back(method, headers);
					assert.deepStrictEqual(
						{
							role: offer.role,
							scope_kind: offer.scope_kind,
							scope_id: offer.scope_id,
							accepted_at: offer.accepted_at,
							declined_at: offer.declined_at,
							retracted_at: offer.retracted_at,
							superseded_at: offer.superseded_at,
							resulting_role_grant_id: offer.resulting_role_grant_id
						},
						{
							role,
							scope_kind,
							scope_id,
							accepted_at: null,
							declined_at: null,
							retracted_at: null,
							superseded_at: null,
							resulting_role_grant_id: null
						},
						`${method}: the refused offer reads back pending at its scope`
					);
				}
			}
		);

		test_if(
			scope_kind !== null && delete_scope !== null,
			`a revoke supersedes the revokee's outgoing ${role} offer at a scope ended since`,
			async () => {
				const fixture = await setup_test();
				// The grantor holds `admin` (its offer authority, kept) and a global
				// `role` grant, the one revoked: what supersedes the dead-scope
				// offer is the revoke's re-check of the scope, not lost authority.
				const grantor = await fixture.create_account({ username: 'participation_grantor' });
				await create_active_role_grant(fixture, grantor, { role: ROLE_ADMIN, rpc_path });
				const revoked_grant_id = await create_active_role_grant(fixture, grantor, {
					role,
					rpc_path
				});
				const recipient = await fixture.create_account({ username: 'participation_dead_to' });
				const offer_at = async (scope_id: string): Promise<string> => {
					const created = await rpc(
						fixture.transport,
						'role_grant_offer_create',
						{ to_account_id: recipient.account.id, role, scope_kind, scope_id },
						grantor.create_session_headers()
					);
					assert.ok(created.ok, `offer create must succeed: ${JSON.stringify(created)}`);
					return (created.result as { offer: { id: string } }).offer.id;
				};
				const dead_scope_id = await create_scope(fixture);
				const live_scope_id = await create_scope(fixture);
				const dead_offer_id = await offer_at(dead_scope_id);
				const live_offer_id = await offer_at(live_scope_id);

				await delete_scope!(fixture, dead_scope_id);

				const revoked = await rpc(
					fixture.fresh_transport(),
					'role_grant_revoke',
					{ actor_id: grantor.actor.id, role_grant_id: revoked_grant_id },
					fixture.create_session_headers()
				);
				assert.ok(revoked.ok, `revoke must succeed: ${JSON.stringify(revoked)}`);

				const listed = await rpc(
					fixture.fresh_transport(),
					'role_grant_offer_list',
					{},
					recipient.create_session_headers()
				);
				assert.ok(listed.ok, JSON.stringify(listed));
				const pending = (listed.result as { offers: Array<{ id: string }> }).offers.map(
					(o) => o.id
				);
				assert.ok(!pending.includes(dead_offer_id), 'the dead-scope offer is superseded');
				assert.ok(pending.includes(live_offer_id), 'the live-scope offer stays pending');
				const history = await rpc(
					fixture.fresh_transport(),
					'role_grant_offer_history',
					{},
					grantor.create_session_headers()
				);
				assert.ok(history.ok, JSON.stringify(history));
				const by_id: Map<string, RoleGrantOfferJson> = new Map(
					(history.result as { offers: Array<RoleGrantOfferJson> }).offers.map((o) => [o.id, o])
				);
				const dead_row = by_id.get(dead_offer_id);
				assert.ok(dead_row, "the grantor's history lists the superseded offer");
				assert.strictEqual(dead_row.scope_id, dead_scope_id);
				assert.ok(dead_row.superseded_at !== null, 'stamped superseded');
				assert.strictEqual(dead_row.accepted_at, null);
				assert.strictEqual(by_id.get(live_offer_id)?.superseded_at, null);

				const rows = (
					await list_audit_events(fixture, { event_type: 'role_grant_offer_supersede' }, rpc_path)
				).filter((e) => {
					const offer_id = (e.metadata as { offer_id?: unknown } | null)?.offer_id;
					return offer_id === dead_offer_id || offer_id === live_offer_id;
				});
				assert.strictEqual(rows.length, 1, 'one role_grant_offer_supersede row, the dead offer');
				assert_audit_metadata_fields(fixture, rows[0]!.metadata, {
					offer_id: dead_offer_id,
					role,
					scope_id: dead_scope_id,
					reason: 'role_grant_revoked',
					cause_id: revoked_grant_id
				});
			}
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

		/**
		 * How many `event_type` audit rows the keeper can list, behind the drain
		 * barrier — without it a replay's late row could land after the count,
		 * and the no-new-row assertions would pass vacuously.
		 */
		const count_audit_rows = async (
			fixture: Awaited<ReturnType<SetupTest>>,
			event_type: string
		): Promise<number> => (await list_audit_events(fixture, { event_type }, rpc_path)).length;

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
