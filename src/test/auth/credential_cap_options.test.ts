/**
 * The session and token caps are refused at construction unless `null` or a
 * positive safe integer: a cap below 1 can't hold the credential its own mint
 * answers with.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import { create_account_actions } from '#lib/auth/account_actions.ts';
import { create_account_route_specs } from '#lib/auth/account_routes.ts';
import { create_stub_app_deps } from '#lib/testing/stubs.ts';

const REFUSED = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1];

const create_route_specs_with = (max_sessions: number | null) =>
	create_account_route_specs(create_stub_app_deps(), {
		session_cookie_name: '__Host-test_session',
		login_ip_rate_limiter: null,
		login_account_rate_limiter: null,
		login_success_rate_limiter: null,
		login_fail_floor_ms: 1,
		max_sessions
	});

describe('create_account_actions max_tokens', () => {
	for (const max_tokens of REFUSED) {
		test(`refuses ${max_tokens}`, () => {
			assert.throws(
				() => create_account_actions(create_stub_app_deps(), { max_tokens }),
				/max_tokens must be null or a positive safe integer/
			);
		});
	}

	test('admits null, 1, and the default', () => {
		create_account_actions(create_stub_app_deps(), { max_tokens: null });
		create_account_actions(create_stub_app_deps(), { max_tokens: 1 });
		create_account_actions(create_stub_app_deps());
	});
});

describe('create_account_route_specs max_sessions', () => {
	for (const max_sessions of REFUSED) {
		test(`refuses ${max_sessions}`, () => {
			assert.throws(
				() => create_route_specs_with(max_sessions),
				/max_sessions must be null or a positive safe integer/
			);
		});
	}

	test('admits null and 1', () => {
		create_route_specs_with(null);
		create_route_specs_with(1);
	});
});
