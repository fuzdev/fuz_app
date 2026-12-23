import '../assert_dev_env.ts';

/**
 * Cross-backend parity suite for the **role_grant_offer_accept enumeration
 * boundary**: the deliberate 403-vs-404 split on the accept path, and the
 * same 403 on the decline path.
 *
 * - **An id that names no offer → 404** `role_grant_offer_not_found`. An offer on
 *   another account answers the same, so a prober learns nothing. This suite sends
 *   only the id that names none; `testing/cross_backend/id_seeding.ts` sends another account's.
 * - **An offer on the caller's own account, targeted to a different actor (a sibling
 *   persona) → 403** `role_grant_offer_actor_mismatch`. It discloses nothing across
 *   accounts, and a 404 would hide a legitimate "not yours to decide, pick the right
 *   persona" (`docs/security.md` §Authorization).
 *
 * The mismatch needs an account with two actors. The keeper is the only fixture
 * account that can be seeded with more than one (`extra_actors`), and an account
 * can't offer to itself, so the keeper is the recipient and a separate admin account
 * (`OFFER_GRANTOR_USERNAME`) the grantor. `fixture.actor` is the offer's target, and
 * `fixture.extra_actors[0]` the sibling refused.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import { rpc_call, type RpcCallResult } from '../rpc_helpers.ts';
import { ROLE_ADMIN } from '../../auth/role_schema.ts';
import {
	ERROR_ROLE_GRANT_OFFER_ACTOR_MISMATCH,
	ERROR_ROLE_GRANT_OFFER_NOT_FOUND
} from '../../auth/role_grant_offer_action_specs.ts';
import { assert_iso8601_seconds } from './wire_shapes.ts';
import { SPINE_RPC_PATH } from './spine_surface_constants.ts';
import type { SetupTest } from './setup.ts';

/** A well-formed UUID that names no offer. */
const NIL_UUID = '00000000-0000-0000-0000-000000000000';

/**
 * Username of the account that makes the suite's offers. The setup must seed it with
 * `extra_accounts: [{username: OFFER_GRANTOR_USERNAME, roles: [ROLE_ADMIN]}]`.
 */
export const OFFER_GRANTOR_USERNAME = 'offer_grantor';

export interface RoleGrantOfferEnumerationCrossTestOptions {
	/**
	 * Per-test fixture producer. It must seed at least one of `extra_actors`, and the
	 * `OFFER_GRANTOR_USERNAME` account in `extra_accounts`.
	 */
	readonly setup_test: SetupTest;
	/**
	 * RPC endpoint path.
	 *
	 * @default SPINE_RPC_PATH
	 */
	readonly rpc_path?: string;
}

/** The `error.data.reason` of a failed RPC call, or `undefined`. */
const reason_of = (res: RpcCallResult): string | undefined =>
	res.ok
		? undefined
		: ((res.error.data as { reason?: unknown } | undefined)?.reason as string | undefined);

export const describe_role_grant_offer_enumeration_cross_tests = (
	options: RoleGrantOfferEnumerationCrossTestOptions
): void => {
	const { setup_test } = options;
	const rpc_path = options.rpc_path ?? SPINE_RPC_PATH;

	const rpc = (
		transport: Parameters<typeof rpc_call>[0]['app'],
		method: string,
		params: unknown,
		headers: Record<string, string>
	): Promise<RpcCallResult> =>
		rpc_call({ app: transport, path: rpc_path, method, params, headers });

	describe('role_grant_offer accept and decline enumeration (403 vs 404)', () => {
		test('actor-targeted offer: sibling-actor accept → 403 actor_mismatch; targeted actor accepts the SAME offer → 200', async () => {
			const fixture = await setup_test();
			const sibling = fixture.extra_actors[0];
			assert.ok(
				sibling,
				'suite requires the keeper seeded with an extra actor — pass extra_actors in the entrypoint'
			);
			// actor A is the offer's target, actor B (the sibling) the one refused
			const target_actor = fixture.actor;

			const grantor = fixture.extra_accounts[OFFER_GRANTOR_USERNAME];
			assert.ok(
				grantor,
				`suite requires an admin grantor seeded via extra_accounts['${OFFER_GRANTOR_USERNAME}']`
			);

			// Offer ROLE_ADMIN to the keeper's account, TARGETED at actor A.
			const created = await rpc(
				fixture.fresh_transport(),
				'role_grant_offer_create',
				{ to_account_id: fixture.account.id, to_actor_id: target_actor.id, role: ROLE_ADMIN },
				grantor.create_session_headers()
			);
			assert.ok(created.ok, `offer create must succeed: ${JSON.stringify(created)}`);
			const offer = (
				created.result as {
					offer: { id: string; created_at: string; expires_at: string };
				}
			).offer;
			// Byte-shape gate on the offer's server-minted timestamps — a
			// millisecond stamp parses the same but is a wire divergence.
			assert_iso8601_seconds(offer.created_at, 'offer.created_at');
			assert_iso8601_seconds(offer.expires_at, 'offer.expires_at');
			const offer_id = offer.id;

			// Sibling actor B (same account) tries to accept A's offer → 403
			// actor_mismatch. The offer stays pending (no mutation on the denial).
			const sibling_accept = await rpc(
				fixture.transport,
				'role_grant_offer_accept',
				{ offer_id, acting: sibling.id },
				fixture.create_session_headers()
			);
			assert.strictEqual(sibling_accept.status, 403, 'sibling-actor accept must be 403');
			assert.strictEqual(
				reason_of(sibling_accept),
				ERROR_ROLE_GRANT_OFFER_ACTOR_MISMATCH,
				'sibling-actor accept must carry the actor_mismatch reason (not a 404 mask)'
			);

			// Control: the TARGETED actor A accepts the very same offer → 200. Proves
			// the 403 above was a genuine wrong-actor signal, not a broken/unacceptable
			// offer (which would make the 403 vacuous).
			const target_accept = await rpc(
				fixture.transport,
				'role_grant_offer_accept',
				{ offer_id, acting: target_actor.id },
				fixture.create_session_headers()
			);
			assert.ok(
				target_accept.ok && target_accept.status === 200,
				`targeted-actor accept of the same offer must succeed: ${JSON.stringify(target_accept)}`
			);
		});

		test('actor-targeted offer: sibling-actor decline → 403 actor_mismatch, the offer stays acceptable by its target', async () => {
			const fixture = await setup_test();
			const sibling = fixture.extra_actors[0];
			assert.ok(
				sibling,
				'suite requires the keeper seeded with an extra actor — pass extra_actors in the entrypoint'
			);
			const target_actor = fixture.actor;
			const grantor = fixture.extra_accounts[OFFER_GRANTOR_USERNAME];
			assert.ok(
				grantor,
				`suite requires an admin grantor seeded via extra_accounts['${OFFER_GRANTOR_USERNAME}']`
			);

			const created = await rpc(
				fixture.fresh_transport(),
				'role_grant_offer_create',
				{ to_account_id: fixture.account.id, to_actor_id: target_actor.id, role: ROLE_ADMIN },
				grantor.create_session_headers()
			);
			assert.ok(created.ok, `offer create must succeed: ${JSON.stringify(created)}`);
			const offer_id = (created.result as { offer: { id: string } }).offer.id;

			// Sibling actor B declines A's offer → 403, as its accept is refused:
			// a decline is a decision only the target may make.
			const sibling_decline = await rpc(
				fixture.transport,
				'role_grant_offer_decline',
				{ offer_id, acting: sibling.id },
				fixture.create_session_headers()
			);
			assert.strictEqual(sibling_decline.status, 403, 'sibling-actor decline must be 403');
			assert.strictEqual(
				reason_of(sibling_decline),
				ERROR_ROLE_GRANT_OFFER_ACTOR_MISMATCH,
				'sibling-actor decline must carry the actor_mismatch reason (not a 404 mask)'
			);

			// The refusal left the offer pending: its target still accepts it.
			const target_accept = await rpc(
				fixture.transport,
				'role_grant_offer_accept',
				{ offer_id, acting: target_actor.id },
				fixture.create_session_headers()
			);
			assert.ok(
				target_accept.ok && target_accept.status === 200,
				`targeted-actor accept after the refused decline must succeed: ${JSON.stringify(target_accept)}`
			);
		});

		test('a nonexistent offer → 404 not_found (the cross-principal mask, distinct from the intra-account 403)', async () => {
			const fixture = await setup_test();
			// A valid `acting` (the keeper's own actor) so resolution passes and the
			// handler reaches the offer lookup — which finds nothing → 404.
			const res = await rpc(
				fixture.transport,
				'role_grant_offer_accept',
				{ offer_id: NIL_UUID, acting: fixture.actor.id },
				fixture.create_session_headers()
			);
			assert.strictEqual(res.status, 404, 'a nonexistent offer must be 404');
			assert.strictEqual(
				reason_of(res),
				ERROR_ROLE_GRANT_OFFER_NOT_FOUND,
				'a nonexistent offer must carry the not_found reason'
			);
		});
	});
};
