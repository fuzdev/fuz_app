import '../assert_dev_env.ts';

/**
 * Role-grant fixtures for the cross-backend suites, made through the real offer and accept
 * actions: a pending offer, and an active grant. They send no `acting`, so each account they
 * call as must have one actor.
 *
 * @module
 */

import { assert } from 'vitest';

import { rpc_call } from '../rpc_helpers.ts';
import { ROLE_ADMIN } from '../../auth/role_schema.ts';
import { SPINE_RPC_PATH } from './spine_surface_constants.ts';
import type { TestAccount } from '../test_app.ts';
import type { TestFixture } from './setup.ts';

export interface RoleGrantFixtureOptions {
	/**
	 * The role to offer. `ROLE_ADMIN` is the one builtin admin-grantable role.
	 *
	 * @default ROLE_ADMIN
	 */
	readonly role?: string;
	/**
	 * The JSON-RPC endpoint path.
	 *
	 * @default SPINE_RPC_PATH
	 */
	readonly rpc_path?: string;
}

/**
 * Offer `options.role` at the global scope to `to_account_id`, asserting success. While the
 * same grantor's offer of the role to the account is pending, this returns that offer.
 *
 * @param grantor_headers - the grantor's session headers, the keeper's by default
 */
export const create_pending_role_grant_offer = async (
	fixture: TestFixture,
	to_account_id: string,
	grantor_headers: Record<string, string> = fixture.create_session_headers(),
	options: RoleGrantFixtureOptions = {}
): Promise<{ id: string }> => {
	const { role = ROLE_ADMIN, rpc_path = SPINE_RPC_PATH } = options;
	const res = await rpc_call({
		app: fixture.transport,
		path: rpc_path,
		method: 'role_grant_offer_create',
		params: { to_account_id, role },
		headers: grantor_headers
	});
	if (!res.ok) assert.fail(`offer create failed: ${JSON.stringify(res)}`);
	return (res.result as { offer: { id: string } }).offer;
};

/**
 * Give `recipient` an active global grant of `options.role`, through an offer from the
 * keeper and the recipient's accept.
 *
 * @returns the grant's id, the `role_grant_id` that `role_grant_revoke` takes. When the recipient already held the grant, that grant's id
 */
export const create_active_role_grant = async (
	fixture: TestFixture,
	recipient: TestAccount,
	options: RoleGrantFixtureOptions = {}
): Promise<string> => {
	const offer = await create_pending_role_grant_offer(
		fixture,
		recipient.account.id,
		fixture.create_session_headers(),
		options
	);
	const accepted = await rpc_call({
		app: fixture.transport,
		path: options.rpc_path ?? SPINE_RPC_PATH,
		method: 'role_grant_offer_accept',
		params: { offer_id: offer.id },
		headers: recipient.create_session_headers()
	});
	if (!accepted.ok) assert.fail(`accept failed: ${JSON.stringify(accepted)}`);
	return (accepted.result as { role_grant_id: string }).role_grant_id;
};
