import '../assert_dev_env.ts';

/**
 * Mint a narrowed (method-scoped) api token through the production
 * `account_token_create` action, for suites that probe what a narrowed token is
 * refused.
 *
 * Minted rather than seeded, so a suite using it also shows that the mint
 * accepts a narrowed scope.
 *
 * @module
 */

import { account_token_create_action_spec } from '../../auth/account_action_specs.ts';
import { rpc_call_for_spec, type RpcCallApp } from '../rpc_helpers.ts';

export interface MintNarrowedApiTokenOptions {
	/** The transport the mint goes over. The call sends `TEST_ORIGIN`, which the backend must allow. */
	readonly app: RpcCallApp;
	/** The RPC endpoint path `account_token_create` is mounted on. */
	readonly rpc_path: string;
	/** Headers carrying a session of the account that will own the token; the mint takes no other credential. */
	readonly session_headers: Record<string, string>;
	/**
	 * The RPC methods the token admits. Any other RPC method refuses it, a public
	 * one included. What it reaches outside RPC is `auth/token_scope.ts`'s rule.
	 */
	readonly methods: ReadonlyArray<string>;
	/**
	 * The token's label.
	 *
	 * @default 'narrowed test token'
	 */
	readonly name?: string;
}

/**
 * Mint a narrowed api token that never expires.
 *
 * @returns the raw token, for an `Authorization: Bearer` header
 * @throws Error when the mint is refused, naming the status and error
 */
export const mint_narrowed_api_token = async (
	options: MintNarrowedApiTokenOptions
): Promise<string> => {
	const { app, rpc_path, session_headers, methods, name = 'narrowed test token' } = options;
	const res = await rpc_call_for_spec({
		app,
		path: rpc_path,
		spec: account_token_create_action_spec,
		params: {
			name,
			scope: { kind: 'methods', methods: [...methods] },
			lifetime: { kind: 'eternal' }
		},
		headers: session_headers
	});
	if (!res.ok) {
		throw new Error(
			`minting a narrowed api token failed with ${res.status}: ${JSON.stringify(res.error)}`
		);
	}
	return res.result.token;
};
