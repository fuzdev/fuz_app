import '../assert_dev_env.ts';

/**
 * Cross-backend parity suite for what a narrowed API token gets outside RPC:
 * **no surface but RPC admits it**. The cases are HTTP routes. The WebSocket
 * upgrade's denial is `transport_composition.ts`'s.
 *
 * - **The bare-hash fact read** refuses it with a 403 whose flat body is compared
 *   whole: `error`, and `required_scope: 'surface:fact_bare'`. The scope gate
 *   answers ahead of the role gate, so a token whose account also lacks the role
 *   gets the same body, not `insufficient_permissions`.
 * - **The audit stream** takes sessions only on both spines, and that gate runs
 *   ahead of the scope gate. Any bearer is refused `credential_type_required`, so
 *   `surface:audit_stream` is unreachable on the default mount.
 * - **The account status read** answers a narrowed token as it answers an
 *   anonymous caller: a 401 with the same body, byte for byte.
 *
 * A spine that refused every bearer would pass those cases, so three controls go
 * with them: a narrowed token reaches the RPC method it names, a full one gets
 * past the scope gate on the fact route, and a full one reads the account status.
 *
 * @module
 */

import { describe, assert } from 'vitest';

import {
	ERROR_CREDENTIAL_TYPE_REQUIRED,
	ERROR_TOKEN_SCOPE_REQUIRED
} from '../../http/error_schemas.ts';
import { requires, test_if } from './capabilities.ts';
import { cross_rpc_call } from './cross_rpc.ts';
import { mint_narrowed_api_token } from './narrowed_api_token.ts';
import type { RpcPathCapabilityGatedCrossSuiteOptions } from './setup.ts';
import type { FetchTransport } from '../transports/fetch_transport.ts';
import {
	SPINE_ACCOUNT_STATUS_PATH,
	SPINE_RPC_PATH,
	SPINE_SSE_PATH
} from './spine_surface_constants.ts';

/**
 * A well-formed hash that no fact has. The scope gate is a pre-authorization
 * guard, so it fires before the handler ever looks the hash up — but *params*
 * validation runs ahead of every auth gate (it is part of addressing the
 * route), so the value still has to parse.
 */
const ABSENT_FACT_HASH = `blake3:${'0'.repeat(64)}`;

/** The single RPC method the narrowed tokens in this suite admit. */
const ADMITTED_METHOD = 'account_verify';

/** Options for the token-scope surface parity suite. */
export interface TokenScopeSurfaceCrossTestOptions extends RpcPathCapabilityGatedCrossSuiteOptions {
	/** Audit-log SSE path. Default `/api/admin/audit/stream`. */
	readonly sse_path?: string;
}

/**
 * The flat denial body both spines must return, for a given surface. An
 * independent copy of `token_scope_denied_body`'s shape, whose Rust twin is
 * `fuz_auth`'s `token_scope_surface_denied_response`.
 */
const surface_denial_body = (surface: string): Record<string, unknown> => ({
	error: ERROR_TOKEN_SCOPE_REQUIRED,
	required_scope: `surface:${surface}`
});

/**
 * Assert a bearer GET is refused with the canonical surface denial.
 *
 * `origin: null` so the bearer credential isn't discarded as browser context,
 * and a fresh jar so no session cookie rides along and answers instead.
 */
const assert_surface_denied = async (
	fresh_transport: (options?: { readonly origin?: string | null }) => FetchTransport,
	path: string,
	token: string,
	surface: string
): Promise<void> => {
	const res = await fresh_transport({ origin: null })(path, {
		headers: { authorization: `Bearer ${token}` }
	});
	assert.strictEqual(res.status, 403, `${path} must refuse a narrowed token with 403`);
	const body: unknown = await res.json();
	assert.deepStrictEqual(
		body,
		surface_denial_body(surface),
		`${path} must return the canonical flat surface denial`
	);
};

/**
 * Assert a bearer GET is refused by the *channel* gate rather than the scope
 * gate — the shape a surface takes once it declares
 * `credential_types: ['session']`.
 *
 * Probe it with a narrowed token, which shows the channel gate runs first: the
 * scope gate would answer `token_scope_required`.
 */
const assert_channel_denied = async (
	fresh_transport: (options?: { readonly origin?: string | null }) => FetchTransport,
	path: string,
	token: string,
	credential_types: ReadonlyArray<string>
): Promise<void> => {
	const res = await fresh_transport({ origin: null })(path, {
		headers: { authorization: `Bearer ${token}` }
	});
	assert.strictEqual(res.status, 403, `${path} must refuse a bearer with 403`);
	const body: unknown = await res.json();
	assert.deepStrictEqual(
		body,
		{ error: ERROR_CREDENTIAL_TYPE_REQUIRED, required_credential_types: credential_types },
		`${path} must return the canonical flat credential-type denial`
	);
};

/**
 * Register the token-scope surface cases. The fact cases gate on
 * `capabilities.fact_serving_admin_hash`, the audit stream's on `sse`, and the
 * status read's on `account_status`. The RPC control always runs.
 */
export const describe_token_scope_surface_cross_tests = (
	options: TokenScopeSurfaceCrossTestOptions
): void => {
	const { setup_test, capabilities } = options;
	const rpc_path = options.rpc_path ?? SPINE_RPC_PATH;
	const sse_path = options.sse_path ?? SPINE_SSE_PATH;

	describe('token scope non-RPC surface parity', () => {
		test_if(true, 'a narrowed token still reaches the method it names', async () => {
			const fixture = await setup_test();
			const token = await mint_narrowed_api_token({
				app: fixture.transport,
				rpc_path,
				session_headers: fixture.create_session_headers(),
				methods: [ADMITTED_METHOD]
			});
			const res = await cross_rpc_call(
				fixture.fresh_transport({ origin: null }),
				rpc_path,
				ADMITTED_METHOD,
				undefined,
				{ authorization: `Bearer ${token}` }
			);
			assert.ok(res.ok, `admitted method must succeed: ${JSON.stringify(res.error)}`);
		});

		test_if(
			requires(capabilities, ['sse']),
			'the audit stream refuses a bearer at the channel gate (credential_types)',
			async () => {
				const fixture = await setup_test();
				const token = await mint_narrowed_api_token({
					app: fixture.transport,
					rpc_path,
					session_headers: fixture.create_session_headers(),
					methods: [ADMITTED_METHOD]
				});
				await assert_channel_denied(fixture.fresh_transport, sse_path, token, ['session']);
			}
		);

		test_if(
			requires(capabilities, ['fact_serving_admin_hash']),
			'a narrowed token is refused the bare-hash fact read (surface:fact_bare)',
			async () => {
				const fixture = await setup_test();
				const token = await mint_narrowed_api_token({
					app: fixture.transport,
					rpc_path,
					session_headers: fixture.create_session_headers(),
					methods: [ADMITTED_METHOD]
				});
				await assert_surface_denied(
					fixture.fresh_transport,
					`/api/facts/${ABSENT_FACT_HASH}`,
					token,
					'fact_bare'
				);
			}
		);

		// The control for the denial above. The expected answer is a 404 (no such
		// fact), but any answer other than the scope denial shows the token got past
		// the scope gate, so only that is asserted.
		test_if(
			requires(capabilities, ['fact_serving_admin_hash']),
			'a full token is not refused by the scope gate on the same route',
			async () => {
				const fixture = await setup_test();
				const res = await fixture.fresh_transport({ origin: null })(
					`/api/facts/${ABSENT_FACT_HASH}`,
					{ headers: fixture.create_bearer_headers() }
				);
				const body = (await res.json().catch(() => undefined)) as { error?: unknown } | undefined;
				assert.notStrictEqual(
					body?.error,
					ERROR_TOKEN_SCOPE_REQUIRED,
					'a full-authority bearer must not be refused on scope grounds'
				);
			}
		);

		test_if(
			requires(capabilities, ['account_status']),
			'a narrowed token reads the account status as the anonymous caller',
			async () => {
				const fixture = await setup_test();
				const token = await mint_narrowed_api_token({
					app: fixture.transport,
					rpc_path,
					session_headers: fixture.create_session_headers(),
					methods: [ADMITTED_METHOD]
				});
				const anonymous = await fixture.fresh_transport({ origin: null })(
					SPINE_ACCOUNT_STATUS_PATH,
					{}
				);
				const narrowed = await fixture.fresh_transport({ origin: null })(
					SPINE_ACCOUNT_STATUS_PATH,
					{
						headers: { authorization: `Bearer ${token}` }
					}
				);
				assert.strictEqual(anonymous.status, 401, 'anonymous status must be 401');
				assert.strictEqual(narrowed.status, 401, 'a narrowed token must read status as anonymous');
				assert.strictEqual(
					await narrowed.text(),
					await anonymous.text(),
					'the narrowed answer must be the anonymous one, byte for byte'
				);
				const full = await fixture.fresh_transport({ origin: null })(SPINE_ACCOUNT_STATUS_PATH, {
					headers: fixture.create_bearer_headers()
				});
				assert.strictEqual(full.status, 200, 'a full-scope bearer must read the account');
			}
		);

		// The bare-hash read is admin-only, so either gate could refuse this token.
		// `insufficient_permissions` would tell a credential that can't be admitted
		// which role the route wants. The keeper's token can't show the order, since
		// its account holds the role.
		test_if(
			requires(capabilities, ['fact_serving_admin_hash']),
			'scope outranks role — a narrowed token lacking the role hears about its scope',
			async () => {
				const fixture = await setup_test();
				const non_admin = await fixture.create_account({ username: 'scope_before_role' });
				const token = await mint_narrowed_api_token({
					app: fixture.fresh_transport(),
					rpc_path,
					session_headers: non_admin.create_session_headers(),
					methods: [ADMITTED_METHOD]
				});
				await assert_surface_denied(
					fixture.fresh_transport,
					`/api/facts/${ABSENT_FACT_HASH}`,
					token,
					'fact_bare'
				);
			}
		);
	});
};
