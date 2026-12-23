import '../assert_dev_env.ts';

/**
 * Cross-backend parity suite for **action rate limiting over a real
 * WebSocket**, and its budget shared with HTTP RPC.
 *
 * The dispatcher charges an action's `rate_limit` class (`'ip'` / `'account'` /
 * `'both'` / `'mutation'`) on both transports, and a server holds one limiter per
 * axis, so a budget is per caller, not per transport. The suite runs against a
 * backend spawned with small caps (`ACTION_RATE_LIMIT_ENABLED_ENV`,
 * `ACTION_RATE_LIMIT_MAX_ATTEMPTS_ENV`).
 *
 * Every probe sends malformed params. Both spines charge a call after
 * authorization and ahead of params validation, so one under the cap answers
 * `invalid_params` and is still charged, a malformed `acting` selector included.
 *
 * - **Account axis** — `account_token_create` and `cell_create` (`'account'`) are
 *   refused past the cap over WS and over HTTP. Calls split between the two
 *   transports, or between the two methods, spend one budget.
 * - **Mutation axis** — `cell_update` (`'mutation'`) spends one budget across both
 *   transports, and leaves the same account's `'account'` budget untouched.
 * - **IP axis** — `peer/ping` (`'ip'`, public) is keyed by the client IP that
 *   `X-Forwarded-For` resolves to, on an HTTP call and on a WS upgrade alike. A
 *   second address has its own budget. IPv6 addresses share one by `/64`, which
 *   one case checks over HTTP.
 * - **A per-method budget** (when `method_max_attempts` is given) — on
 *   `ACTION_METHOD_RATE_LIMIT_METHOD`, below the class cap, and shared by WS, RPC
 *   `POST` and RPC `GET`. Its charged calls also spend the class budget, and its
 *   refused calls don't.
 *
 * Every HTTP refusal answers `429` with `Retry-After: ceil(data.retry_after)`,
 * as REST's 429 does, and every HTTP call under the cap carries no
 * `Retry-After`. A WS frame has no headers and carries `data.retry_after` alone.
 *
 * **Isolation.** The limiters are in memory and `_testing_reset` doesn't clear
 * them, so each case reads buckets no other case touches. The account and mutation
 * cases run on the fresh keeper the reset seeds. The IP-keyed cases each send
 * addresses of their own, fixed in this module, so a vitest retry of one starts
 * with its budget spent and fails.
 *
 * Cross-process only: the composition under test is the spawned binary's.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';

import { create_jsonrpc_request } from '../../http/jsonrpc_helpers.ts';
import {
	is_response_for,
	type JsonrpcErrorResponseFrame,
	type JsonrpcSuccessResponseFrame,
	type WsClient,
	WS_CROSS_PROCESS_TIMEOUT_MS
} from '../transports/ws_client.ts';
import type { SetupTest } from './setup.ts';
import { ACTION_METHOD_RATE_LIMIT_METHOD, SPINE_RPC_PATH } from './spine_surface_constants.ts';
import { open_session_ws, type WsEndpointTarget } from './ws_endpoint.ts';

// Wire literals are deliberate independent copies of the producers'
// constants (`JSONRPC_ERROR_CODES` on TS, the `JsonrpcError` taxonomy on
// Rust) — parity by test, so a renamed or renumbered code fails here.

/** JSON-RPC `invalid_params`. */
const CODE_INVALID_PARAMS = -32602;
/** JSON-RPC `rate_limited` — the spines' server-side throttle code. */
const CODE_RATE_LIMITED = -32006;

/** An `account`-classed action on both spines (session-only, side-effecting). */
const ACCOUNT_LIMITED_METHOD = 'account_token_create';
/** Unknown key — refused by both spines' strict params decode, on each method sent it here. */
const ACCOUNT_LIMITED_BAD_PARAMS = { not_a_param: true };
/**
 * A malformed `acting` selector — refused by both spines' dispatchers ahead of
 * the handler (TS's input schema, Rust's `check_acting_selector`).
 */
const ACCOUNT_LIMITED_BAD_ACTING = { acting: 'not-a-uuid' };

/**
 * An `account`-classed action outside the auth families. Actor-grain, so the
 * keeper's actor resolves before the throttle.
 */
const DISPATCHER_ACCOUNT_LIMITED_METHOD = 'cell_create';

/** A `mutation`-classed action, actor-grain like `cell_create`. */
const MUTATION_LIMITED_METHOD = 'cell_update';

/** The `ip`-classed public protocol action on both spines. */
const IP_LIMITED_METHOD = 'peer/ping';
/** Wrong-typed `nonce` — refused by both spines' params decode. */
const IP_LIMITED_BAD_PARAMS = { nonce: 'not_a_number' };

/**
 * RFC 5737 TEST-NET-2 (`198.51.100.0/24`) documentation addresses, spoofed
 * via `X-Forwarded-For` (both spines trust the loopback peer in this project).
 */
const XFF_IP_EXHAUSTED = '198.51.100.1';
const XFF_IP_FRESH = '198.51.100.2';
/**
 * RFC 3849 documentation addresses: two in one `/64` — the second differs past
 * bit 64 only — and one in the next `/64`.
 */
const XFF_V6_EXHAUSTED = '2001:db8:e3a:1::1';
const XFF_V6_SAME_64 = '2001:db8:e3a:1:8000::2';
const XFF_V6_OTHER_64 = '2001:db8:e3a:2::1';
/** TEST-NET-2 addresses for the per-method case alone. */
const XFF_METHOD_EXHAUSTED = '198.51.100.3';
const XFF_METHOD_FRESH = '198.51.100.4';
/** Unknown key — refused by both spines' strict `cell_get` decode. */
const METHOD_LIMITED_BAD_PARAMS = { not_a_param: true };

/** Generous per-response wait — the cases assert the server's answer, not a timeout. */
const RESPONSE_TIMEOUT_MS = 5000;

/** Options for `describe_ws_action_rate_limit_cross_tests`. */
export interface WsActionRateLimitCrossTestOptions extends WsEndpointTarget {
	/** Per-test fixture producer (`default_cross_process_setup(handle)`). */
	readonly setup_test: SetupTest;
	/** JSON-RPC endpoint path. Default `/api/rpc` (the spine convention). */
	readonly rpc_path?: string;
	/**
	 * The `max_attempts` every action limiter was started with
	 * (`action_rate_limit_max_attempts` on the backend config). At least 2 —
	 * the shared-bucket case splits the budget across the two transports.
	 */
	readonly max_attempts: number;
	/**
	 * The per-method budget on `ACTION_METHOD_RATE_LIMIT_METHOD`
	 * (`action_method_rate_limit_max_attempts` on the backend config), at least 2
	 * and below `max_attempts`, so the method budget is the one that refuses.
	 * Omit to skip the per-method case, for a backend with no such budget.
	 */
	readonly method_max_attempts?: number;
}

/**
 * A JSON-RPC outcome reduced to what the cases assert: the HTTP status and
 * `Retry-After` header (HTTP only, `null` over WS) and the error.
 */
interface RpcOutcome {
	readonly status: number | null;
	readonly retry_after_header: string | null;
	readonly code: number | null;
	readonly retry_after: unknown;
}

const outcome_from_frame = (
	response: Response | null,
	frame: Partial<JsonrpcSuccessResponseFrame & JsonrpcErrorResponseFrame> | undefined
): RpcOutcome => ({
	status: response?.status ?? null,
	retry_after_header: response?.headers.get('retry-after') ?? null,
	code: frame?.error?.code ?? null,
	retry_after: (frame?.error?.data as { retry_after?: unknown } | undefined)?.retry_after
});

/**
 * Register the action rate-limit cases. No capability gates one: the backend must
 * mount `account_token_create`, `cell_create`, `cell_update` and `peer/ping` over
 * both RPC and WS.
 *
 * @throws Error if `max_attempts` or `method_max_attempts` is outside the range its
 *   option states
 */
export const describe_ws_action_rate_limit_cross_tests = (
	options: WsActionRateLimitCrossTestOptions
): void => {
	const { setup_test, max_attempts, method_max_attempts } = options;
	const rpc_path = options.rpc_path ?? SPINE_RPC_PATH;
	assert(
		Number.isInteger(max_attempts) && max_attempts >= 2,
		'ws_action_rate_limit needs max_attempts >= 2 to split a budget across transports'
	);
	assert(
		method_max_attempts === undefined ||
			(Number.isInteger(method_max_attempts) &&
				method_max_attempts >= 2 &&
				method_max_attempts < max_attempts),
		'ws_action_rate_limit needs 2 <= method_max_attempts < max_attempts'
	);

	type Fixture = Awaited<ReturnType<typeof setup_test>>;

	let next_id = 1;

	/** POST one JSON-RPC call on a fresh (cookie-jar-free) transport. */
	const call_http = async (
		fixture: Fixture,
		method: string,
		params: unknown,
		headers: Record<string, string>
	): Promise<RpcOutcome> => {
		const res = await fixture.fresh_transport()(rpc_path, {
			method: 'POST',
			headers: { 'content-type': 'application/json', ...headers },
			body: JSON.stringify(create_jsonrpc_request(method, params as never, next_id++))
		});
		const body = (await res.json().catch(() => undefined)) as
			Partial<JsonrpcSuccessResponseFrame & JsonrpcErrorResponseFrame> | undefined;
		return outcome_from_frame(res, body);
	};

	/** `GET` one JSON-RPC read call on a fresh (cookie-jar-free) transport. */
	const call_http_get = async (
		fixture: Fixture,
		method: string,
		params: unknown,
		headers: Record<string, string>
	): Promise<RpcOutcome> => {
		const query = new URLSearchParams({
			method,
			id: String(next_id++),
			params: JSON.stringify(params)
		});
		const res = await fixture.fresh_transport()(`${rpc_path}?${query}`, { method: 'GET', headers });
		const body = (await res.json().catch(() => undefined)) as
			Partial<JsonrpcSuccessResponseFrame & JsonrpcErrorResponseFrame> | undefined;
		return outcome_from_frame(res, body);
	};

	/** Send one JSON-RPC call over an open socket and read its response. */
	const call_ws = async (ws: WsClient, method: string, params: unknown): Promise<RpcOutcome> => {
		const id = next_id++;
		await ws.send(create_jsonrpc_request(method, params as never, id));
		const frame = await ws.wait_for<JsonrpcSuccessResponseFrame | JsonrpcErrorResponseFrame>(
			is_response_for(id),
			RESPONSE_TIMEOUT_MS
		);
		return outcome_from_frame(null, frame);
	};

	/** Open a socket on the keeper's session, optionally behind a forwarded IP. */
	const open_ws = (fixture: Fixture, forwarded_for?: string): Promise<WsClient> =>
		open_session_ws(options, fixture, {
			admitted: false,
			headers: forwarded_for ? { 'x-forwarded-for': forwarded_for } : undefined,
			default_timeout_ms: WS_CROSS_PROCESS_TIMEOUT_MS
		});

	const assert_charged_not_limited = (outcome: RpcOutcome, label: string): void => {
		assert.strictEqual(
			outcome.code,
			CODE_INVALID_PARAMS,
			`${label}: expected invalid_params (charged, under the cap), got ${JSON.stringify(outcome)}`
		);
		if (outcome.status !== null) {
			assert.strictEqual(outcome.status, 400, `${label}: HTTP status`);
			assert.isNull(outcome.retry_after_header, `${label}: no Retry-After under the cap`);
		}
	};

	const assert_rate_limited = (outcome: RpcOutcome, label: string): void => {
		assert.strictEqual(
			outcome.code,
			CODE_RATE_LIMITED,
			`${label}: expected rate_limited, got ${JSON.stringify(outcome)}`
		);
		assert.ok(
			typeof outcome.retry_after === 'number' && outcome.retry_after > 0,
			`${label}: rate_limited carries a positive data.retry_after, got ${String(outcome.retry_after)}`
		);
		if (outcome.status !== null) {
			assert.strictEqual(outcome.status, 429, `${label}: HTTP status`);
			// the header REST's 429 carries, derived from the envelope's data
			assert.strictEqual(
				outcome.retry_after_header,
				String(Math.ceil(outcome.retry_after)),
				`${label}: Retry-After is ceil(data.retry_after)`
			);
		}
	};

	describe('action rate limiting (cross-process, real socket)', () => {
		test(`an account-limited action is refused on the WS call past the cap`, async () => {
			const fixture = await setup_test();
			const ws = await open_ws(fixture);
			try {
				for (let i = 1; i <= max_attempts; i++) {
					assert_charged_not_limited(
						await call_ws(ws, ACCOUNT_LIMITED_METHOD, ACCOUNT_LIMITED_BAD_PARAMS),
						`WS call ${i}`
					);
				}
				assert_rate_limited(
					await call_ws(ws, ACCOUNT_LIMITED_METHOD, ACCOUNT_LIMITED_BAD_PARAMS),
					`WS call ${max_attempts + 1}`
				);
			} finally {
				await ws.close();
			}
		});

		test('a malformed acting selector is charged: the throttle precedes params validation', async () => {
			const fixture = await setup_test();
			const session = fixture.create_session_headers();
			for (let i = 1; i <= max_attempts; i++) {
				assert_charged_not_limited(
					await call_http(fixture, ACCOUNT_LIMITED_METHOD, ACCOUNT_LIMITED_BAD_ACTING, session),
					`HTTP call ${i}`
				);
			}
			assert_rate_limited(
				await call_http(fixture, ACCOUNT_LIMITED_METHOD, ACCOUNT_LIMITED_BAD_ACTING, session),
				`HTTP call ${max_attempts + 1}`
			);
		});

		test('HTTP RPC and WS calls draw one account budget', async () => {
			const fixture = await setup_test();
			const session = fixture.create_session_headers();
			const http_calls = Math.floor(max_attempts / 2);
			for (let i = 1; i <= http_calls; i++) {
				assert_charged_not_limited(
					await call_http(fixture, ACCOUNT_LIMITED_METHOD, ACCOUNT_LIMITED_BAD_PARAMS, session),
					`HTTP call ${i}`
				);
			}
			const ws = await open_ws(fixture);
			try {
				for (let i = http_calls + 1; i <= max_attempts; i++) {
					assert_charged_not_limited(
						await call_ws(ws, ACCOUNT_LIMITED_METHOD, ACCOUNT_LIMITED_BAD_PARAMS),
						`WS call ${i}`
					);
				}
				assert_rate_limited(
					await call_ws(ws, ACCOUNT_LIMITED_METHOD, ACCOUNT_LIMITED_BAD_PARAMS),
					'WS call past the shared cap'
				);
			} finally {
				await ws.close();
			}
			assert_rate_limited(
				await call_http(fixture, ACCOUNT_LIMITED_METHOD, ACCOUNT_LIMITED_BAD_PARAMS, session),
				'HTTP call past the shared cap'
			);
		});

		test('an account-limited action is refused at the RPC dispatcher past the cap', async () => {
			const fixture = await setup_test();
			const session = fixture.create_session_headers();
			for (let i = 1; i <= max_attempts; i++) {
				assert_charged_not_limited(
					await call_http(
						fixture,
						DISPATCHER_ACCOUNT_LIMITED_METHOD,
						ACCOUNT_LIMITED_BAD_PARAMS,
						session
					),
					`HTTP call ${i}`
				);
			}
			assert_rate_limited(
				await call_http(
					fixture,
					DISPATCHER_ACCOUNT_LIMITED_METHOD,
					ACCOUNT_LIMITED_BAD_PARAMS,
					session
				),
				`HTTP call ${max_attempts + 1}`
			);
		});

		test('an account-limited action is refused at the WS dispatcher past the cap', async () => {
			const fixture = await setup_test();
			const ws = await open_ws(fixture);
			try {
				for (let i = 1; i <= max_attempts; i++) {
					assert_charged_not_limited(
						await call_ws(ws, DISPATCHER_ACCOUNT_LIMITED_METHOD, ACCOUNT_LIMITED_BAD_PARAMS),
						`WS call ${i}`
					);
				}
				assert_rate_limited(
					await call_ws(ws, DISPATCHER_ACCOUNT_LIMITED_METHOD, ACCOUNT_LIMITED_BAD_PARAMS),
					`WS call ${max_attempts + 1}`
				);
			} finally {
				await ws.close();
			}
		});

		test('the dispatchers draw one account budget across HTTP RPC and WS', async () => {
			const fixture = await setup_test();
			const session = fixture.create_session_headers();
			const http_calls = Math.floor(max_attempts / 2);
			for (let i = 1; i <= http_calls; i++) {
				assert_charged_not_limited(
					await call_http(
						fixture,
						DISPATCHER_ACCOUNT_LIMITED_METHOD,
						ACCOUNT_LIMITED_BAD_PARAMS,
						session
					),
					`HTTP call ${i}`
				);
			}
			const ws = await open_ws(fixture);
			try {
				for (let i = http_calls + 1; i <= max_attempts; i++) {
					assert_charged_not_limited(
						await call_ws(ws, DISPATCHER_ACCOUNT_LIMITED_METHOD, ACCOUNT_LIMITED_BAD_PARAMS),
						`WS call ${i}`
					);
				}
				assert_rate_limited(
					await call_ws(ws, DISPATCHER_ACCOUNT_LIMITED_METHOD, ACCOUNT_LIMITED_BAD_PARAMS),
					'WS call past the shared cap'
				);
			} finally {
				await ws.close();
			}
			assert_rate_limited(
				await call_http(
					fixture,
					DISPATCHER_ACCOUNT_LIMITED_METHOD,
					ACCOUNT_LIMITED_BAD_PARAMS,
					session
				),
				'HTTP call past the shared cap'
			);
		});

		test('two account-limited actions draw one account budget', async () => {
			const fixture = await setup_test();
			const session = fixture.create_session_headers();
			const first_calls = Math.floor(max_attempts / 2);
			for (let i = 1; i <= max_attempts; i++) {
				const method =
					i <= first_calls ? DISPATCHER_ACCOUNT_LIMITED_METHOD : ACCOUNT_LIMITED_METHOD;
				assert_charged_not_limited(
					await call_http(fixture, method, ACCOUNT_LIMITED_BAD_PARAMS, session),
					`HTTP ${method} call ${i}`
				);
			}
			for (const method of [DISPATCHER_ACCOUNT_LIMITED_METHOD, ACCOUNT_LIMITED_METHOD]) {
				assert_rate_limited(
					await call_http(fixture, method, ACCOUNT_LIMITED_BAD_PARAMS, session),
					`HTTP ${method} call past the shared cap`
				);
			}
		});

		test('a mutation-limited action draws its own budget, apart from the account one', async () => {
			const fixture = await setup_test();
			const session = fixture.create_session_headers();
			const http_calls = Math.floor(max_attempts / 2);
			for (let i = 1; i <= http_calls; i++) {
				assert_charged_not_limited(
					await call_http(fixture, MUTATION_LIMITED_METHOD, ACCOUNT_LIMITED_BAD_PARAMS, session),
					`HTTP mutation call ${i}`
				);
			}
			const ws = await open_ws(fixture);
			try {
				for (let i = http_calls + 1; i <= max_attempts; i++) {
					assert_charged_not_limited(
						await call_ws(ws, MUTATION_LIMITED_METHOD, ACCOUNT_LIMITED_BAD_PARAMS),
						`WS mutation call ${i}`
					);
				}
				assert_rate_limited(
					await call_ws(ws, MUTATION_LIMITED_METHOD, ACCOUNT_LIMITED_BAD_PARAMS),
					'WS mutation call past the cap'
				);
				// the account budget of the same account is untouched
				assert_charged_not_limited(
					await call_ws(ws, DISPATCHER_ACCOUNT_LIMITED_METHOD, ACCOUNT_LIMITED_BAD_PARAMS),
					'WS account-class call after the mutation budget is spent'
				);
			} finally {
				await ws.close();
			}
			assert_rate_limited(
				await call_http(fixture, MUTATION_LIMITED_METHOD, ACCOUNT_LIMITED_BAD_PARAMS, session),
				'HTTP mutation call past the cap'
			);
			assert_charged_not_limited(
				await call_http(
					fixture,
					DISPATCHER_ACCOUNT_LIMITED_METHOD,
					ACCOUNT_LIMITED_BAD_PARAMS,
					session
				),
				'HTTP account-class call after the mutation budget is spent'
			);
		});

		test('an IP-limited action is keyed by the forwarded client IP on both transports', async () => {
			const fixture = await setup_test();
			const exhausted = { 'x-forwarded-for': XFF_IP_EXHAUSTED };
			// anonymous HTTP — `peer/ping` is public, so only the IP axis applies
			for (let i = 1; i < max_attempts; i++) {
				assert_charged_not_limited(
					await call_http(fixture, IP_LIMITED_METHOD, IP_LIMITED_BAD_PARAMS, exhausted),
					`HTTP call ${i} from ${XFF_IP_EXHAUSTED}`
				);
			}
			const ws_exhausted = await open_ws(fixture, XFF_IP_EXHAUSTED);
			const ws_fresh = await open_ws(fixture, XFF_IP_FRESH);
			try {
				assert_charged_not_limited(
					await call_ws(ws_exhausted, IP_LIMITED_METHOD, IP_LIMITED_BAD_PARAMS),
					`WS call ${max_attempts} from ${XFF_IP_EXHAUSTED}`
				);
				assert_rate_limited(
					await call_ws(ws_exhausted, IP_LIMITED_METHOD, IP_LIMITED_BAD_PARAMS),
					`WS call past the cap from ${XFF_IP_EXHAUSTED}`
				);
				assert_rate_limited(
					await call_http(fixture, IP_LIMITED_METHOD, IP_LIMITED_BAD_PARAMS, exhausted),
					`HTTP call past the cap from ${XFF_IP_EXHAUSTED}`
				);
				// a second address has its own bucket, on both transports, even on
				// the same account's session
				assert_charged_not_limited(
					await call_ws(ws_fresh, IP_LIMITED_METHOD, IP_LIMITED_BAD_PARAMS),
					`WS call from ${XFF_IP_FRESH}`
				);
				assert_charged_not_limited(
					await call_http(fixture, IP_LIMITED_METHOD, IP_LIMITED_BAD_PARAMS, {
						'x-forwarded-for': XFF_IP_FRESH
					}),
					`HTTP call from ${XFF_IP_FRESH}`
				);
			} finally {
				await ws_exhausted.close();
				await ws_fresh.close();
			}
		});

		test.skipIf(method_max_attempts === undefined)(
			'a per-method budget stacks on its class budget across HTTP RPC and WS',
			async () => {
				const method_cap = method_max_attempts!;
				const fixture = await setup_test();
				const exhausted = { 'x-forwarded-for': XFF_METHOD_EXHAUSTED };
				const http_calls = Math.floor(method_cap / 2);
				for (let i = 1; i <= http_calls; i++) {
					assert_charged_not_limited(
						await call_http(
							fixture,
							ACTION_METHOD_RATE_LIMIT_METHOD,
							METHOD_LIMITED_BAD_PARAMS,
							exhausted
						),
						`HTTP call ${i} from ${XFF_METHOD_EXHAUSTED}`
					);
				}
				const ws = await open_ws(fixture, XFF_METHOD_EXHAUSTED);
				try {
					for (let i = http_calls + 1; i <= method_cap; i++) {
						assert_charged_not_limited(
							await call_ws(ws, ACTION_METHOD_RATE_LIMIT_METHOD, METHOD_LIMITED_BAD_PARAMS),
							`WS call ${i} from ${XFF_METHOD_EXHAUSTED}`
						);
					}
					assert_rate_limited(
						await call_ws(ws, ACTION_METHOD_RATE_LIMIT_METHOD, METHOD_LIMITED_BAD_PARAMS),
						'WS call past the method budget'
					);
				} finally {
					await ws.close();
				}
				assert_rate_limited(
					await call_http(
						fixture,
						ACTION_METHOD_RATE_LIMIT_METHOD,
						METHOD_LIMITED_BAD_PARAMS,
						exhausted
					),
					'HTTP call past the method budget'
				);
				assert_rate_limited(
					await call_http_get(
						fixture,
						ACTION_METHOD_RATE_LIMIT_METHOD,
						METHOD_LIMITED_BAD_PARAMS,
						exhausted
					),
					'HTTP GET call past the method budget'
				);
				// the class budget of the address holds the method's charged calls
				// and none of its refused ones: another ip method gets the rest
				for (let i = method_cap + 1; i <= max_attempts; i++) {
					assert_charged_not_limited(
						await call_http(fixture, IP_LIMITED_METHOD, IP_LIMITED_BAD_PARAMS, exhausted),
						`${IP_LIMITED_METHOD} call ${i} on the class budget`
					);
				}
				assert_rate_limited(
					await call_http(fixture, IP_LIMITED_METHOD, IP_LIMITED_BAD_PARAMS, exhausted),
					`${IP_LIMITED_METHOD} call past the class budget`
				);
				// another address has a method budget of its own
				assert_charged_not_limited(
					await call_http(fixture, ACTION_METHOD_RATE_LIMIT_METHOD, METHOD_LIMITED_BAD_PARAMS, {
						'x-forwarded-for': XFF_METHOD_FRESH
					}),
					`HTTP call from ${XFF_METHOD_FRESH}`
				);
			}
		);

		test('an IP-limited action buckets IPv6 clients by /64', async () => {
			const fixture = await setup_test();
			const call = (forwarded_for: string): Promise<RpcOutcome> =>
				call_http(fixture, IP_LIMITED_METHOD, IP_LIMITED_BAD_PARAMS, {
					'x-forwarded-for': forwarded_for
				});
			for (let i = 1; i <= max_attempts; i++) {
				assert_charged_not_limited(
					await call(XFF_V6_EXHAUSTED),
					`call ${i} from ${XFF_V6_EXHAUSTED}`
				);
			}
			assert_rate_limited(await call(XFF_V6_SAME_64), `a call from ${XFF_V6_SAME_64}, same /64`);
			assert_charged_not_limited(
				await call(XFF_V6_OTHER_64),
				`a call from ${XFF_V6_OTHER_64}, the next /64`
			);
		});
	});
};
