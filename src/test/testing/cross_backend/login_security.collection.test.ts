/**
 * What `describe_login_security_cross_tests` refuses while it registers: a
 * session cap its burst of correct logins can't fill, only when that case runs.
 *
 * @module
 */

import { assert, test } from 'vitest';

import { default_login_ip_rate_limit } from '#lib/rate_limiter.ts';
import { describe_login_security_cross_tests } from '#lib/testing/cross_backend/login_security.ts';

import { probe_registration } from '../collection_test_helpers.ts';

const register = (concurrent_transactions: boolean): void =>
	describe_login_security_cross_tests({
		setup_test: () => Promise.reject(new Error('no backend')),
		max_sessions: default_login_ip_rate_limit.max_attempts * 2 + 1,
		concurrent_transactions
	});

const skipped = probe_registration('the burst case skipped', () => register(false));
const running = probe_registration('the burst case running', () => register(true));

test('a session cap the burst cannot fill registers when the burst case is skipped', () => {
	assert.isNull(skipped.error);
});

test('a session cap the burst cannot fill is refused when the burst case runs', () => {
	assert.include(running.error ?? '', 'must reach the session cap');
});
