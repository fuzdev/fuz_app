/**
 * `default_in_process_suite_options` lets an `extra_accounts` entry named
 * `non_admin_keeper` replace `NON_ADMIN_KEEPER_ACCOUNT` only when it is still
 * keeper-only: an entry lacking `ROLE_KEEPER` or carrying `ROLE_ADMIN` would
 * have the admin suite's keeper ≠ admin probe pass for the wrong reason, so
 * the helper refuses it when called.
 *
 * @module
 */

import { assert, test } from 'vitest';

import { create_health_route_spec } from '#lib/http/common_routes.ts';
import { ROLE_ADMIN, ROLE_KEEPER } from '#lib/auth/role_schema.ts';
import { default_in_process_suite_options } from '#lib/testing/cross_backend/in_process_setup.ts';
import {
	NON_ADMIN_KEEPER_ACCOUNT,
	type ExtraAccountSpec
} from '#lib/testing/cross_backend/setup.ts';

const options = (extra_accounts?: ReadonlyArray<ExtraAccountSpec>) =>
	default_in_process_suite_options({
		session_cookie_name: '__Host-test_session',
		create_route_specs: () => [create_health_route_spec()],
		extra_accounts
	});

const { username } = NON_ADMIN_KEEPER_ACCOUNT;

test('accepts no entry of its username, and a keeper-only one that replaces it', () => {
	options();
	options([{ username: 'other', roles: [ROLE_ADMIN] }]);
	options([{ username, roles: [ROLE_KEEPER] }]);
	options([{ username, password_value: 'its-own-password', roles: [ROLE_KEEPER, 'app_role'] }]);
});

test.each<[string, ReadonlyArray<string>]>([
	['lacks ROLE_KEEPER', []],
	['lacks ROLE_KEEPER, holding another role', ['app_role']],
	['carries ROLE_ADMIN', [ROLE_KEEPER, ROLE_ADMIN]],
	['carries ROLE_ADMIN without ROLE_KEEPER', [ROLE_ADMIN]]
])('refuses an entry of its username that %s', (_label, roles) => {
	assert.throws(
		() => options([{ username, roles }]),
		`extra_accounts entry '${username}' replaces NON_ADMIN_KEEPER_ACCOUNT`
	);
});
