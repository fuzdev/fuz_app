import './assert_dev_env.ts';

/**
 * Granting a role in a test the way production does, by an offer and its accept over RPC,
 * with the audit events and notifications they bring.
 *
 * A test that only needs the grant to exist, such as one of revoking or isolation, can
 * insert the row with `create_test_role_grant_direct` (`testing/db_entities.ts`).
 *
 * @module
 */

import { assert } from 'vitest';
import type { Uuid } from '../primitive_schemas.ts';

import {
	role_grant_offer_accept_action_spec,
	role_grant_offer_create_action_spec
} from '../auth/role_grant_offer_action_specs.ts';
import type { TestAccount, TestApp } from './test_app.ts';
import type { TestFixture } from './cross_backend/setup.ts';
import { rpc_call_for_spec, type RpcCallArgs } from './rpc_helpers.ts';

export interface RoleGrantOfferAndAcceptArgs {
	app: RpcCallArgs['app'];
	rpc_path: string;
	/** Who makes the offer, on its own session. A `TestApp` or `TestFixture` is its keeper. */
	grantor: TestApp | TestAccount | TestFixture;
	recipient: TestAccount;
	role: string;
}

/**
 * Offer `role` to the recipient's account as the grantor, then accept as the recipient,
 * over RPC. The role grant is unscoped.
 *
 * @throws AssertionError when the endpoint refuses either call
 */
export const role_grant_offer_and_accept = async (
	args: RoleGrantOfferAndAcceptArgs
): Promise<{ offer_id: Uuid; role_grant_id: Uuid }> => {
	const create_res = await rpc_call_for_spec({
		app: args.app,
		path: args.rpc_path,
		spec: role_grant_offer_create_action_spec,
		params: { to_account_id: args.recipient.account.id, role: args.role },
		headers: args.grantor.create_session_headers()
	});
	assert.ok(
		create_res.ok,
		`role_grant_offer_create failed: ${create_res.ok ? '' : JSON.stringify(create_res.error)}`
	);
	const { offer } = create_res.result;
	const accept_res = await rpc_call_for_spec({
		app: args.app,
		path: args.rpc_path,
		spec: role_grant_offer_accept_action_spec,
		params: { offer_id: offer.id },
		headers: args.recipient.create_session_headers()
	});
	assert.ok(
		accept_res.ok,
		`role_grant_offer_accept failed: ${accept_res.ok ? '' : JSON.stringify(accept_res.error)}`
	);
	return { offer_id: offer.id, role_grant_id: accept_res.result.role_grant_id };
};
