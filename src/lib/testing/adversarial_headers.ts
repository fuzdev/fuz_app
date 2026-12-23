import './assert_dev_env.ts';

/**
 * Adversarial header tests for the proxy, origin and bearer middleware stack.
 *
 * **Importing this module mocks query modules for every import after it in the
 * test file**; an earlier import keeps the real module. So keep
 * `describe_standard_adversarial_headers` in a test file of its own. The hoisted
 * `vi.mock` of `testing/middleware.ts` replaces `api_token_queries`, `account_queries`,
 * and `role_grant_queries`: the queries bearer auth calls become stubs, and any other
 * export of those modules throws on access.
 *
 * @module
 */

import { test, assert, describe } from 'vitest';
import { parse } from '@fuzdev/fuz_schema/schema.ts';

import { REST_FORBIDDEN_ORIGIN, type RestErrorDef } from '../http/error_schemas.ts';
import {
	create_test_middleware_stack_app,
	TEST_MIDDLEWARE_PATH,
	type TestMiddlewareStackOptions
} from './middleware.ts';
import { create_test_raw_api_token } from './entities.ts';

/**
 * A well-formed bearer value. It passes the `is_api_token_shaped` precheck, so
 * a `not_called` case that sends it was stopped by the origin check or the
 * browser-context discard, not by the token's shape.
 */
const ADVERSARIAL_BEARER_TOKEN = create_test_raw_api_token('adversarial');

// --- Adversarial header attack types and runner ---

/** A request's headers, and what the middleware stack must answer. */
export interface AdversarialHeaderCase {
	name: string;
	headers: Record<string, string>;
	expected_status: number;
	/** The error definition the JSON body must be — its code, and a body its schema accepts. Omitted, a refusal's body isn't checked. */
	expected_error?: RestErrorDef;
	/** Whether the stack must look the bearer token up (`query_validate_api_token`). */
	validate_expectation: 'called' | 'not_called';
}

// --- Standard adversarial header cases ---

/**
 * The standard adversarial header cases.
 *
 * A rogue `Referer` is not refused: the origin check (`verify_request_source`)
 * reads `Origin` only, and bearer auth discards a token sent beside a `Referer`, so
 * the request reaches the route unauthenticated.
 *
 * @param allowed_origin - an origin the stack's `allowed_origins` admits
 */
export const create_standard_adversarial_cases = (
	allowed_origin: string
): Array<AdversarialHeaderCase> => [
	{
		name: 'bearer token with Origin header is rejected before token validation',
		headers: {
			Authorization: `Bearer ${ADVERSARIAL_BEARER_TOKEN}`,
			Origin: 'https://attacker.com'
		},
		expected_status: 403,
		expected_error: REST_FORBIDDEN_ORIGIN,
		validate_expectation: 'not_called'
	},
	{
		name: 'bearer token with allowed Origin — bearer silently discarded (browser context)',
		headers: {
			Authorization: `Bearer ${ADVERSARIAL_BEARER_TOKEN}`,
			Origin: allowed_origin
		},
		expected_status: 200,
		validate_expectation: 'not_called'
	},
	{
		name: 'request with no auth headers passes through all middleware',
		headers: {},
		expected_status: 200,
		validate_expectation: 'not_called'
	},
	{
		name: 'empty Origin header is rejected by origin middleware before bearer auth (defense-in-depth)',
		headers: {
			Authorization: `Bearer ${ADVERSARIAL_BEARER_TOKEN}`,
			Origin: ''
		},
		expected_status: 403,
		expected_error: REST_FORBIDDEN_ORIGIN,
		validate_expectation: 'not_called'
	},
	{
		name: 'lowercase bearer scheme is recognized (case-insensitive per RFC 7235), soft-fails',
		headers: {
			Authorization: `bearer ${ADVERSARIAL_BEARER_TOKEN}`
		},
		expected_status: 200,
		validate_expectation: 'called'
	},
	{
		name: 'bearer token with rogue Referer (no Origin) passes origin check, bearer silently discarded (browser-context indicator)',
		headers: {
			Authorization: `Bearer ${ADVERSARIAL_BEARER_TOKEN}`,
			Referer: 'https://attacker.com/page'
		},
		expected_status: 200,
		validate_expectation: 'not_called'
	},
	{
		name: 'bearer token with allowed Referer (no Origin) — bearer silently discarded (browser context)',
		headers: {
			Authorization: `Bearer ${ADVERSARIAL_BEARER_TOKEN}`,
			Referer: `${allowed_origin}/page`
		},
		expected_status: 200,
		validate_expectation: 'not_called'
	}
];

// --- Convenience wrapper ---

/**
 * Registers a test for each of `create_standard_adversarial_cases` and
 * `extra_cases`, each over a fresh `create_test_middleware_stack_app`. Token
 * lookup is mocked to find nothing, so no case can authenticate.
 *
 * @param allowed_origin - an origin `options.allowed_origins` admits
 * @param extra_cases - cases run after the standard ones
 */
export const describe_standard_adversarial_headers = (
	suite_name: string,
	options: TestMiddlewareStackOptions,
	allowed_origin: string,
	extra_cases?: Array<AdversarialHeaderCase>
): void => {
	const cases = [...create_standard_adversarial_cases(allowed_origin), ...(extra_cases ?? [])];

	describe(suite_name, () => {
		for (const tc of cases) {
			test(tc.name, async () => {
				const { app, mock_validate } = create_test_middleware_stack_app(options);
				const res = await app.request(TEST_MIDDLEWARE_PATH, { headers: tc.headers });
				assert.strictEqual(res.status, tc.expected_status);
				const body = await res.json();
				if (tc.expected_error) {
					assert.strictEqual(body.error, tc.expected_error.code);
					assert.strictEqual(res.status, tc.expected_error.status);
					const parsed = parse(tc.expected_error.schema, body);
					assert.ok(parsed.ok, `error body fails its schema: ${JSON.stringify(body)}`);
				}
				if (tc.expected_status === 200) {
					assert.strictEqual(body.ok, true, 'expected ok to be true for 200 response');
					assert.strictEqual(body.account_id, null, 'expected account_id to be null (no auth)');
				}
				if (tc.validate_expectation === 'not_called') {
					assert.strictEqual(
						mock_validate.mock.calls.length,
						0,
						'validate should not have been called — middleware should short-circuit'
					);
				} else {
					assert.ok(
						mock_validate.mock.calls.length > 0,
						'validate should have been called — request reached token validation'
					);
				}
			});
		}
	});
};
