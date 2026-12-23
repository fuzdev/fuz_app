import '../assert_dev_env.ts';

/**
 * Cross-backend suite for the `_testing_*` backdoor actions (`TESTING_BACKDOOR_METHODS`):
 * the backend's declaration of which it mounts, and the credential gate on each.
 *
 * The backdoors are privileged actions of a test binary, such as a wipe of the auth tables, a
 * forged session row, or a dump of the live RPC registry. At runtime the daemon-token gate on
 * each spec's `auth` is the only authority check. They are off the declared surface, so
 * `describe_rpc_attack_surface_tests` never reaches them, and this suite fires them with
 * other credentials instead. `docs/security.md` §Test Backdoor Actions states the property.
 *
 * **The declaration.** `capabilities.testing_backdoors` says which the backend mounts, and this
 * suite checks it both ways. A known backdoor it leaves out must answer an anonymous call
 * `method_not_found` (404), which both spines answer ahead of the 401. A declared one must
 * answer 401, not `method_not_found`.
 *
 * **The gate.** Each declared backdoor, and each of `extra_methods`, is sent as:
 *
 * - **anonymous** → `401`
 * - **session** (the keeper's cookie) → `403` `credential_type_required`
 * - **bearer** (the keeper's API token, with no `Origin`, which would discard it) → the same
 *   `403`
 * - the keeper's **session on a WebSocket**, when `ws` is given → the same `forbidden` error,
 *   since each message runs the gates of an HTTP call. An anonymous upgrade is refused before
 *   any message, and a bearer socket isn't covered.
 *
 * The gate refuses before the input is validated and before the handler, so nothing a
 * backdoor would write is written.
 *
 * In-process, an app that mounts no backdoor declares none, and without `extra_methods` only
 * the declaration tests run. Cross-process, the per-test setup fires `_testing_reset`, so the
 * backend must mount that one.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import { ERROR_CREDENTIAL_TYPE_REQUIRED } from '../../http/error_schemas.ts';
import { JSONRPC_ERROR_CODES } from '../../http/jsonrpc_errors.ts';
import { rpc_call } from '../rpc_helpers.ts';
import { TESTING_METHOD_PREFIX } from '../surface_invariants.ts';
import type { FetchTransport } from '../transports/fetch_transport.ts';
import {
	is_response_for,
	type JsonrpcErrorResponseFrame,
	WS_CROSS_PROCESS_TIMEOUT_MS
} from '../transports/ws_client.ts';
import { requires, test_if } from './capabilities.ts';
import type { RpcPathCapabilityGatedCrossSuiteOptions, TestFixture } from './setup.ts';
import {
	SPINE_RPC_PATH,
	TESTING_BACKDOOR_METHODS,
	type TestingBackdoorMethod
} from './spine_surface_constants.ts';
import { open_session_ws, type WsEndpointTarget } from './ws_endpoint.ts';

/** A well-formed UUID that never names a real row. */
const NIL_UUID = '00000000-0000-0000-0000-000000000000';

/**
 * A valid params payload for each known backdoor, `undefined` for a void input, so that a
 * refusal rests on the credential alone. The rooms, sets and gate they name are ones no case
 * uses.
 *
 * Keyed by `TestingBackdoorMethod`, so a method added to `TESTING_BACKDOOR_METHODS` fails
 * typecheck here until it has its params.
 */
const BACKDOOR_PARAMS: Readonly<Record<TestingBackdoorMethod, unknown>> = {
	_testing_reset: {},
	_testing_drain_effects: undefined,
	_testing_mint_session: { account_id: NIL_UUID, expires_in_seconds: -60 },
	_testing_put_fact: { content: 'backdoor-probe' },
	_testing_flood_notifications: { count: 0, size: 0 },
	_testing_schema_snapshot: {},
	_testing_migration_tracker: undefined,
	_testing_db_invariants: undefined,
	_testing_action_manifest: undefined,
	_testing_origin_check: { patterns: 'http://localhost:*', origin: null },
	_testing_credential_read: { lines: [] },
	_testing_shorten_credential_expiry: {
		account_id: '00000000-0000-4000-8000-000000000000',
		seconds: 30
	},
	_testing_room_evict: {
		target: { kind: 'room', room_id: 'open:backdoor-probe' },
		reason: 'closed'
	},
	_testing_presence_evict: {
		target: { kind: 'set', set_id: 'open:backdoor-probe' },
		reason: 'closed'
	},
	_testing_presence_withdraw: {
		actor_id: '00000000-0000-4000-8000-000000000000',
		set_id: 'open:backdoor-probe'
	},
	_testing_presence_publish: { set_id: 'open:backdoor-probe', params: {} },
	_testing_gate: { gate: 'backdoor-probe', op: 'release' }
};

/** A backdoor the suite fires, with params its input schema accepts, so that a refusal rests on the credential alone. */
export interface TestingBackdoorProbe {
	readonly method: string;
	readonly params?: unknown;
}

/** A non-daemon principal, and the denial it must get from every backdoor. */
interface BackdoorPrincipal {
	readonly name: string;
	/** Expected HTTP status of the denial. */
	readonly status: number;
	/** Expected JSON-RPC `error.code`. */
	readonly code: number;
	/** Expected `error.data.reason`. Omitted, the reason isn't checked. */
	readonly reason?: string;
	readonly resolve: (fixture: TestFixture) => {
		readonly transport: FetchTransport;
		readonly headers: Record<string, string>;
		readonly suppress_default_origin?: boolean;
	};
}

const principals: ReadonlyArray<BackdoorPrincipal> = [
	{
		name: 'anonymous',
		status: 401,
		code: JSONRPC_ERROR_CODES.unauthenticated,
		// Fresh jar so the keeper cookie (cross-process) can't leak in.
		resolve: (f) => ({ transport: f.fresh_transport(), headers: {} })
	},
	{
		name: 'session',
		status: 403,
		code: JSONRPC_ERROR_CODES.forbidden,
		reason: ERROR_CREDENTIAL_TYPE_REQUIRED,
		resolve: (f) => ({ transport: f.transport, headers: f.create_session_headers() })
	},
	{
		name: 'bearer',
		status: 403,
		code: JSONRPC_ERROR_CODES.forbidden,
		reason: ERROR_CREDENTIAL_TYPE_REQUIRED,
		// Bearer is discarded in a browser context, so suppress Origin (empty
		// jar + no Origin) — the credential must actually resolve so the refusal
		// lands on the credential-type gate, not on bearer-discard (→ 401).
		resolve: (f) => ({
			transport: f.fresh_transport({ origin: null }),
			headers: f.create_bearer_headers(),
			suppress_default_origin: true
		})
	}
];

export interface TestingBackdoorCrossTestOptions extends RpcPathCapabilityGatedCrossSuiteOptions {
	/**
	 * The backend's WebSocket endpoint, when it serves its `_testing_*` actions there too. The
	 * session-socket cases run with it and `capabilities.ws`, and skip otherwise.
	 */
	readonly ws?: WsEndpointTarget;
	/**
	 * The backend's own daemon-token actions beyond `TESTING_BACKDOOR_METHODS`, fired with the
	 * same refused principals. Each name must start with `_testing_` and not be a known
	 * backdoor's.
	 */
	readonly extra_methods?: ReadonlyArray<TestingBackdoorProbe>;
}

/**
 * The probes the gate cases fire: the declared known backdoors, in `TESTING_BACKDOOR_METHODS`
 * order, then the extra ones.
 *
 * @throws Error on a declared method that isn't a known backdoor, an extra one that is or that doesn't start with `_testing_`, or a duplicate
 */
const resolve_backdoor_probes = (
	declared: ReadonlyArray<string>,
	extra_methods: ReadonlyArray<TestingBackdoorProbe>
): Array<TestingBackdoorProbe> => {
	const known: ReadonlySet<string> = new Set(TESTING_BACKDOOR_METHODS);
	const seen: Set<string> = new Set();
	for (const method of declared) {
		if (!known.has(method)) {
			throw new Error(
				`describe_testing_backdoor_cross_tests: capabilities.testing_backdoors declares ` +
					`'${method}', which is not in TESTING_BACKDOOR_METHODS — pass a consumer seam as extra_methods`
			);
		}
		if (seen.has(method)) {
			throw new Error(
				`describe_testing_backdoor_cross_tests: capabilities.testing_backdoors declares '${method}' twice`
			);
		}
		seen.add(method);
	}
	for (const { method } of extra_methods) {
		if (!method.startsWith(TESTING_METHOD_PREFIX) || known.has(method)) {
			throw new Error(
				`describe_testing_backdoor_cross_tests: extra method '${method}' must start with ` +
					`'${TESTING_METHOD_PREFIX}' and not be a known backdoor (declare those in capabilities.testing_backdoors)`
			);
		}
		if (seen.has(method)) {
			throw new Error(
				`describe_testing_backdoor_cross_tests: extra method '${method}' is listed twice`
			);
		}
		seen.add(method);
	}
	return [
		...TESTING_BACKDOOR_METHODS.filter((method) => declared.includes(method)).map((method) => ({
			method,
			params: BACKDOOR_PARAMS[method]
		})),
		...extra_methods
	];
};

/**
 * Register the backdoor suite: the declaration check of each known backdoor the backend
 * doesn't declare, then the refused-principal cases of each it does and of `extra_methods`.
 *
 * @throws Error at collection when `capabilities.testing_backdoors` names a method that isn't a known backdoor, an `extra_methods` name breaks its rule, or a method is listed twice
 */
export const describe_testing_backdoor_cross_tests = (
	options: TestingBackdoorCrossTestOptions
): void => {
	const { setup_test, capabilities, ws, extra_methods = [] } = options;
	const rpc_path = options.rpc_path ?? SPINE_RPC_PATH;
	const declared = capabilities.testing_backdoors;
	const probes = resolve_backdoor_probes(declared, extra_methods);

	const undeclared = TESTING_BACKDOOR_METHODS.filter((method) => !declared.includes(method));
	// vitest fails a describe holding no test, so a full declaration registers none
	if (undeclared.length > 0) {
		describe('testing backdoor declaration', () => {
			for (const method of undeclared) {
				test(`${method} is undeclared → method_not_found`, async () => {
					const fixture = await setup_test();
					const res = await rpc_call({
						app: fixture.fresh_transport(),
						path: rpc_path,
						method,
						params: BACKDOOR_PARAMS[method]
					});
					assert.ok(
						!res.ok,
						`${method}: undeclared in capabilities.testing_backdoors, but the call succeeded`
					);
					if (!res.ok) {
						assert.strictEqual(
							res.error.code,
							JSONRPC_ERROR_CODES.method_not_found,
							`${method}: undeclared in capabilities.testing_backdoors, but it answers ` +
								`${res.status} (${res.error.code}) — the backend mounts it, so declare it`
						);
					}
					assert.strictEqual(res.status, 404, `${method}: status`);
				});
			}
		});
	}

	// none declared and no extra seam: no rows, and vitest fails an empty describe
	if (probes.length === 0) return;

	describe('testing backdoor credential gate parity', () => {
		for (const { method, params } of probes) {
			for (const principal of principals) {
				test(`${method} rejects ${principal.name} → ${principal.status}`, async () => {
					const fixture = await setup_test();
					const { transport, headers, suppress_default_origin } = principal.resolve(fixture);
					const res = await rpc_call({
						app: transport,
						path: rpc_path,
						method,
						params,
						headers,
						...(suppress_default_origin && { suppress_default_origin: true })
					});
					const label = `${method} ${principal.name}`;
					assert.ok(
						!res.ok,
						`${label}: expected denial (${principal.status}) but the call succeeded`
					);
					// `!res.ok` narrows `res` to the error variant for `res.error`.
					if (!res.ok) {
						assert.notStrictEqual(
							res.error.code,
							JSONRPC_ERROR_CODES.method_not_found,
							`${label}: declared but not mounted — the backend answers method_not_found`
						);
						assert.strictEqual(res.status, principal.status, `${label}: status`);
						assert.strictEqual(res.error.code, principal.code, `${label}: error.code`);
						if (principal.reason !== undefined) {
							const reason = (res.error.data as { reason?: unknown } | undefined)?.reason;
							assert.strictEqual(reason, principal.reason, `${label}: error.data.reason`);
						}
					}
				});
			}
		}

		for (const { method, params } of probes) {
			test_if(
				requires(capabilities, ['ws'], ws !== undefined),
				`${method} over a session socket → forbidden ${ERROR_CREDENTIAL_TYPE_REQUIRED}`,
				async () => {
					const fixture = await setup_test();
					const client = await open_session_ws(ws!, fixture, {
						admitted: true,
						default_timeout_ms: WS_CROSS_PROCESS_TIMEOUT_MS
					});
					try {
						const id = `backdoor_${method}`;
						await client.send({ jsonrpc: '2.0', id, method, params });
						const frame = await client.wait_for<Partial<JsonrpcErrorResponseFrame>>(
							is_response_for(id)
						);
						const label = `${method} session socket`;
						assert.ok(
							frame.error,
							`${label}: expected a credential_type_required error but the call succeeded`
						);
						assert.strictEqual(frame.error.code, JSONRPC_ERROR_CODES.forbidden, `${label}: code`);
						const reason = (frame.error.data as { reason?: unknown } | undefined)?.reason;
						assert.strictEqual(
							reason,
							ERROR_CREDENTIAL_TYPE_REQUIRED,
							`${label}: error.data.reason`
						);
					} finally {
						await client.close();
					}
				}
			);
		}
	});
};
