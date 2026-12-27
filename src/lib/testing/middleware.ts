import './assert_dev_env.ts';

/**
 * Table-driven middleware test helpers.
 *
 * Loading this module, directly or through `testing/adversarial_headers.ts`, mocks
 * `auth/api_token_queries.ts`, `auth/account_queries.ts` and
 * `auth/role_grant_queries.ts` for every import that comes after it in the test file.
 * An import above it keeps the real module, and one that loads `auth/bearer_auth.ts`
 * leaves the test apps running the real queries. The mocks hold only the queries stubbed
 * here, and reading any other export of those modules throws.
 *
 * @module
 */

import { vi, test, assert, describe } from 'vitest';
import { Hono } from 'hono';
import { Logger } from '@fuzdev/fuz_util/log.ts';
import { parse } from '@fuzdev/fuz_schema/schema.ts';

import { create_bearer_auth_middleware } from '../auth/bearer_auth.ts';
import { AUTH_MIDDLEWARE_PATH, ORIGIN_MIDDLEWARE_PATH } from '../auth/middleware.ts';
import { query_api_token_touch, query_validate_api_token } from '../auth/api_token_queries.ts';
import {
	query_account_by_id,
	query_actor_by_id,
	query_active_actors_by_account
} from '../auth/account_queries.ts';
import { query_role_grant_find_active_for_actor } from '../auth/role_grant_queries.ts';
import type { QueryDeps } from '../db/query_deps.ts';
import { create_proxy_middleware } from '../http/proxy.ts';
import { get_client_ip } from '../http/client_ip.ts';
import {
	verify_request_source,
	parse_allowed_origins,
	format_allowed_origins_error
} from '../http/origin.ts';
import { REQUEST_CONTEXT_KEY, type RequestContext } from '../auth/request_context.ts';
import {
	RESOLVED_AUTH_KEY,
	TEST_CONTEXT_PRESET,
	TEST_CONTEXT_PRESET_KEY
} from '../hono_context.ts';
import { get_resolved_auth } from '../auth/resolved_auth.ts';
import type { TokenScope } from '../auth/token_scope.ts';
import { create_test_resolved_auth } from './resolved_auth.ts';
import type { RestErrorDef } from '../http/error_schemas.ts';

// vitest hoists these above this module's own imports, so a `bearer_auth.ts` first loaded
// here gets the mocks
vi.mock('../auth/api_token_queries.js', () => ({
	query_validate_api_token: vi.fn(),
	query_api_token_touch: vi.fn()
}));

vi.mock('../auth/account_queries.js', () => ({
	query_account_by_id: vi.fn(),
	query_actor_by_id: vi.fn(),
	query_active_actors_by_account: vi.fn()
}));

vi.mock('../auth/role_grant_queries.js', () => ({
	query_role_grant_find_active_for_actor: vi.fn()
}));

// --- Types ---

/** A bearer auth case's request, what the mocked queries answer, and the expected response. */
export interface BearerAuthTestOptions {
	name: string;
	headers?: Record<string, string>;
	/**
	 * Resolves the request to a session of this context's account before bearer auth runs,
	 * and presets `REQUEST_CONTEXT_KEY` to it.
	 */
	pre_context?: RequestContext;
	/** What `query_validate_api_token` returns. */
	mock_validate_result?: unknown;
	/** What `query_account_by_id` returns. */
	mock_find_by_id_result?: unknown;
	/** What `query_actor_by_id` returns, which bearer auth never calls. */
	mock_find_actor_by_id_result?: unknown;
	/** What `query_role_grant_find_active_for_actor` returns, which bearer auth never calls. */
	mock_role_grants_result?: unknown;
	/** Expected HTTP status, or `'next'` if the middleware should call `next()`. */
	expected_status: number | 'next';
	/**
	 * The error definition the refusal must match: its status, its code, and a body its
	 * schema accepts. Ignored when `expected_status` is `'next'`.
	 */
	expected_error?: RestErrorDef;
}

/** A case of `describe_bearer_auth_cases`. */
export interface BearerAuthTestCase extends BearerAuthTestOptions {
	/** Whether the token must be looked up (`query_validate_api_token`). */
	validate_expectation: 'called' | 'not_called';
	/**
	 * If true, assert the request resolved to exactly the `api_token` arm of
	 * `ResolvedAuth` — its fields and no others.
	 */
	assert_account_set?: boolean;
	/** Expected `ResolvedAuth.account.id` when `assert_account_set` is true. */
	expected_account_id?: string;
	/** If set, assert the resolved `api_token_id` after a successful bearer auth. */
	expected_api_token_id?: string;
	/** If set, assert the resolved `scope` after a successful bearer auth. */
	expected_token_scope?: TokenScope;
	/**
	 * If set, assert the resolved `credential_deadline` after a successful
	 * bearer auth: `null` for none (an eternal token), or the milliseconds it
	 * should lie ahead, within a second.
	 */
	expected_credential_deadline_ms?: number | null;
	/** If true, assert the request still resolves to a session, as `pre_context` set it. */
	assert_context_preserved?: boolean;
	/** Called with the mocks after the other assertions. */
	assert_mocks?: (mocks: BearerAuthMocks) => void;
}

// --- Mock builders ---

/** The mocked queries, which every test app shares and each new one resets. */
export interface BearerAuthMocks {
	mock_validate: ReturnType<typeof vi.fn>;
	/** `query_api_token_touch`, called when a token authenticates. */
	mock_touch: ReturnType<typeof vi.fn>;
	mock_find_by_id: ReturnType<typeof vi.fn>;
	mock_find_actor_by_id: ReturnType<typeof vi.fn>;
	mock_find_actors_by_account: ReturnType<typeof vi.fn>;
	mock_find_active_for_actor: ReturnType<typeof vi.fn>;
}

const STUB_DEPS: QueryDeps = { db: {} as any };

/** Reset the module's mocked queries and set what each returns from `tc`. */
const create_bearer_auth_mocks = (tc: BearerAuthTestOptions): BearerAuthMocks => {
	const mock_validate = vi.mocked(query_validate_api_token);
	const mock_touch = vi.mocked(query_api_token_touch);
	const mock_find_by_id = vi.mocked(query_account_by_id);
	const mock_find_actor_by_id = vi.mocked(query_actor_by_id);
	const mock_find_actors_by_account = vi.mocked(query_active_actors_by_account);
	const mock_find_active_for_actor = vi.mocked(query_role_grant_find_active_for_actor);

	mock_validate
		.mockReset()
		.mockImplementation(() => Promise.resolve(tc.mock_validate_result) as any);
	mock_touch.mockReset().mockImplementation(() => Promise.resolve());
	mock_find_by_id
		.mockReset()
		.mockImplementation(() => Promise.resolve(tc.mock_find_by_id_result) as any);
	mock_find_actor_by_id
		.mockReset()
		.mockImplementation(() => Promise.resolve(tc.mock_find_actor_by_id_result) as any);
	mock_find_actors_by_account.mockReset().mockImplementation(() => {
		const actor = tc.mock_find_actor_by_id_result;
		return Promise.resolve(actor ? [actor] : []) as any;
	});
	mock_find_active_for_actor
		.mockReset()
		.mockImplementation(() => Promise.resolve(tc.mock_role_grants_result ?? []) as any);

	return {
		mock_validate,
		mock_touch,
		mock_find_by_id,
		mock_find_actor_by_id,
		mock_find_actors_by_account,
		mock_find_active_for_actor
	};
};

/** The client IP every request to a `create_bearer_auth_test_app` app has. */
export const TEST_CLIENT_IP = '127.0.0.1';

/**
 * Create a Hono app running `create_bearer_auth_middleware` over the mocked queries.
 *
 * `GET /api/test` answers `{ok, resolved_auth, request_context_set}`. `resolved_auth` is
 * the request's `ResolvedAuth`, `null` for none, with `credential_deadline` as the
 * milliseconds left. `request_context_set` is true only with a `pre_context`.
 *
 * @mutates the module's mocked queries - resets them and sets what they return from `tc`,
 *   for apps created earlier too
 */
export const create_bearer_auth_test_app = (
	tc: BearerAuthTestOptions
): { app: Hono; mocks: BearerAuthMocks } => {
	const mocks = create_bearer_auth_mocks(tc);

	const bearer_middleware = create_bearer_auth_middleware(
		STUB_DEPS,
		new Logger('test', { level: 'off' })
	);

	const app = new Hono();

	// production's bearer middleware never sets `REQUEST_CONTEXT_KEY` (`auth/CLAUDE.md`
	// Production-middleware invariant)
	if (tc.pre_context) {
		const pre_context = tc.pre_context;
		app.use('*', async (c, next) => {
			c.set(
				RESOLVED_AUTH_KEY,
				create_test_resolved_auth({
					credential_type: 'session',
					account: pre_context.account
				})
			);
			c.set(REQUEST_CONTEXT_KEY, pre_context);
			c.set(TEST_CONTEXT_PRESET_KEY, TEST_CONTEXT_PRESET);
			await next();
		});
	}

	// proxy middleware stub — sets a known client_ip
	app.use('*', async (c, next) => {
		c.set('client_ip', TEST_CLIENT_IP);
		await next();
	});

	app.use(AUTH_MIDDLEWARE_PATH, bearer_middleware);

	app.get('/api/test', (c) => {
		const auth = get_resolved_auth(c);
		const ctx = c.get(REQUEST_CONTEXT_KEY);
		return c.json({
			ok: true,
			// the deadline as how far ahead it lies, since the monotonic value
			// itself means nothing outside this process
			resolved_auth:
				auth === null
					? null
					: {
							...auth,
							credential_deadline:
								auth.credential_deadline === null
									? null
									: auth.credential_deadline - performance.now()
						},
			request_context_set: ctx != null
		});
	});

	return { app, mocks };
};

// --- Table-driven test runner ---

/** Register a `describe` with one test per bearer auth case. */
export const describe_bearer_auth_cases = (
	suite_name: string,
	cases: Array<BearerAuthTestCase>
): void => {
	describe(suite_name, () => {
		for (const tc of cases) {
			test(tc.name, async () => {
				const { app, mocks } = create_bearer_auth_test_app(tc);

				const res = await app.request('/api/test', {
					method: 'GET',
					headers: tc.headers
				});

				const body = await res.json();

				if (tc.expected_status === 'next') {
					assert.strictEqual(res.status, 200, `expected next() but got ${res.status}`);
				} else {
					assert.strictEqual(res.status, tc.expected_status);
					if (tc.expected_error) {
						assert.strictEqual(body.error, tc.expected_error.code);
						assert.strictEqual(res.status, tc.expected_error.status);
						const parsed = parse(tc.expected_error.schema, body);
						assert.ok(parsed.ok, `error body fails its schema: ${JSON.stringify(body)}`);
					}
				}

				if (tc.validate_expectation === 'not_called') {
					assert.strictEqual(
						mocks.mock_validate.mock.calls.length,
						0,
						'validate should not have been called'
					);
				} else {
					assert.ok(mocks.mock_validate.mock.calls.length > 0, 'validate should have been called');
				}

				const resolved: Record<string, unknown> | null = body.resolved_auth;

				if (tc.assert_account_set) {
					assert.ok(resolved, 'the request should resolve to a credential');
					assert.deepStrictEqual(
						Object.keys(resolved).sort(),
						['account', 'api_token_id', 'credential_deadline', 'credential_type', 'scope'],
						'the resolved credential should be the api_token arm, with no other fields'
					);
					assert.strictEqual(resolved.credential_type, 'api_token');
					if (tc.expected_account_id !== undefined) {
						assert.strictEqual(
							(resolved.account as { id?: unknown } | null)?.id,
							tc.expected_account_id,
							'account_id should match the validated api_token.account_id'
						);
					}
				}

				if (tc.expected_api_token_id !== undefined) {
					assert.strictEqual(
						resolved?.api_token_id,
						tc.expected_api_token_id,
						'api_token_id should match the validated api_token.id'
					);
				}

				if (tc.expected_token_scope !== undefined) {
					assert.deepStrictEqual(
						resolved?.scope,
						tc.expected_token_scope,
						'scope should be the scope the validated api_token carries'
					);
				}

				if (tc.expected_credential_deadline_ms !== undefined) {
					const ahead: unknown = resolved?.credential_deadline;
					if (tc.expected_credential_deadline_ms === null) {
						assert.strictEqual(
							ahead,
							null,
							'credential_deadline should be null for a token with no expiry'
						);
					} else {
						assert.ok(
							typeof ahead === 'number' &&
								ahead <= tc.expected_credential_deadline_ms &&
								ahead > tc.expected_credential_deadline_ms - 1000,
							`credential_deadline should lie ${tc.expected_credential_deadline_ms}ms ahead, got ${String(ahead)}`
						);
					}
				}

				if (tc.assert_context_preserved) {
					assert.ok(resolved, 'the pre-existing credential should be preserved');
					assert.strictEqual(
						resolved.credential_type,
						'session',
						'credential type should remain session'
					);
				}

				if (tc.assert_mocks) {
					tc.assert_mocks(mocks);
				}
			});
		}
	});
};

// --- Middleware stack test factory ---

/** Path used by the echo route in `create_test_middleware_stack_app`. */
export const TEST_MIDDLEWARE_PATH = '/api/test';

/** Options for `create_test_middleware_stack_app`. */
export interface TestMiddlewareStackOptions {
	/**
	 * Trusted proxy IPs.
	 *
	 * @default ['10.0.0.1']
	 */
	trusted_proxies?: ReadonlyArray<string>;
	/**
	 * Comma-separated allowed origin patterns.
	 *
	 * @default 'https://app.example.com'
	 */
	allowed_origins?: string;
	/**
	 * The connecting peer's IP, or a function returning it.
	 *
	 * @default the first of trusted_proxies
	 */
	connection_ip?: string | (() => string | undefined);
}

/** The app and the mocked queries of `create_test_middleware_stack_app`. */
export interface TestMiddlewareStackApp {
	app: Hono;
	mock_validate: ReturnType<typeof vi.fn>;
	mock_find_by_id: ReturnType<typeof vi.fn>;
	mock_find_actor_by_id: ReturnType<typeof vi.fn>;
	mock_find_actors_by_account: ReturnType<typeof vi.fn>;
	mock_find_active_for_actor: ReturnType<typeof vi.fn>;
}

/**
 * Create a Hono app running the real proxy, origin and bearer middleware over the mocked
 * queries.
 *
 * `GET` on `TEST_MIDDLEWARE_PATH` answers `{ok, client_ip, account_id}`, the id `null`
 * when nothing authenticated. The queries find nothing, so no token authenticates until
 * the test sets `mock_validate` and `mock_find_by_id`.
 *
 * @mutates the module's mocked queries - resets them, for apps created earlier too
 * @throws Error when `allowed_origins` is not a valid allowlist
 */
export const create_test_middleware_stack_app = (
	options?: TestMiddlewareStackOptions
): TestMiddlewareStackApp => {
	const trusted_proxies = options?.trusted_proxies ?? ['10.0.0.1'];
	const allowed_origins_str = options?.allowed_origins ?? 'https://app.example.com';

	const mock_validate = vi.mocked(query_validate_api_token);
	const mock_find_by_id = vi.mocked(query_account_by_id);
	const mock_find_actor_by_id = vi.mocked(query_actor_by_id);
	const mock_find_actors_by_account = vi.mocked(query_active_actors_by_account);
	const mock_find_active_for_actor = vi.mocked(query_role_grant_find_active_for_actor);

	mock_validate.mockReset().mockImplementation(() => Promise.resolve(undefined));
	vi.mocked(query_api_token_touch)
		.mockReset()
		.mockImplementation(() => Promise.resolve());
	mock_find_by_id.mockReset().mockImplementation(() => Promise.resolve(undefined));
	mock_find_actor_by_id.mockReset().mockImplementation(() => Promise.resolve(undefined));
	mock_find_actors_by_account.mockReset().mockImplementation(() => Promise.resolve([]));
	mock_find_active_for_actor.mockReset().mockImplementation(() => Promise.resolve([]));

	const get_connection_ip =
		typeof options?.connection_ip === 'function'
			? options.connection_ip
			: () => options?.connection_ip ?? trusted_proxies[0];

	const proxy_mw = create_proxy_middleware({
		trusted_proxies,
		get_connection_ip: get_connection_ip as any
	});

	const parsed_origins = parse_allowed_origins(allowed_origins_str);
	if (!parsed_origins.ok) {
		throw new Error(
			`create_test_middleware_stack_app: invalid allowed_origins: ${parsed_origins.errors.map(format_allowed_origins_error).join('; ')}`
		);
	}
	const origin_mw = verify_request_source(parsed_origins.origins);

	const bearer_mw = create_bearer_auth_middleware(STUB_DEPS, new Logger('test', { level: 'off' }));

	const app = new Hono();
	app.use('*', proxy_mw);
	app.use(ORIGIN_MIDDLEWARE_PATH, origin_mw);
	app.use(AUTH_MIDDLEWARE_PATH, bearer_mw);

	app.get(TEST_MIDDLEWARE_PATH, (c) => {
		return c.json({
			ok: true,
			client_ip: get_client_ip(c),
			account_id: get_resolved_auth(c)?.account.id ?? null
		});
	});

	return {
		app,
		mock_validate,
		mock_find_by_id,
		mock_find_actor_by_id,
		mock_find_actors_by_account,
		mock_find_active_for_actor
	};
};
