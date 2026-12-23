import '../assert_dev_env.ts';

/**
 * Cross-backend parity suite for the session cookie's `Set-Cookie` attributes:
 *
 * - a login sets `HttpOnly; Secure; SameSite=Strict; Path=/` and a positive
 *   integer `Max-Age`
 * - a login refused for a wrong password sets no session cookie
 * - a logout clears the cookie with `Max-Age=0` and the same flags
 *
 * Cross-process only: the logout case needs the cookie jar of a cross-process
 * `fresh_transport`, which the in-process one doesn't have. The property is
 * `docs/security.md` §Session Security, "Cookie attributes".
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import { DEFAULT_TEST_PASSWORD } from '../test_credentials.ts';
import {
	parse_set_cookie_line,
	set_cookie_attribute,
	set_cookie_max_age,
	type SetCookieLine
} from '../set_cookie.ts';
import type { SetupTest } from './setup.ts';
import { SPINE_ACCOUNT_LOGIN_PATH, SPINE_ACCOUNT_LOGOUT_PATH } from './spine_surface_constants.ts';

export interface CookieAttributesCrossTestOptions {
	/** Per-test fixture producer, cross-process only. */
	readonly setup_test: SetupTest;
	/**
	 * The spine's session cookie name (`handle.config.cookie_name`, e.g.
	 * `__Host-fuz_session`). A wrong one fails the login and logout cases as no
	 * session cookie set, and the failed-login case passes.
	 */
	readonly cookie_name: string;
	/**
	 * REST login route path.
	 *
	 * @default '/api/account/login'
	 */
	readonly login_path?: string;
	/**
	 * REST logout route path.
	 *
	 * @default '/api/account/logout'
	 */
	readonly logout_path?: string;
}

/**
 * The first `Set-Cookie` line that names the session cookie, or `undefined` when
 * none does. Reads `getSetCookie`, since `Headers.get` joins the lines into one.
 */
const find_session_cookie = (res: Response, cookie_name: string): SetCookieLine | undefined => {
	for (const line of res.headers.getSetCookie()) {
		const cookie = parse_set_cookie_line(line);
		if (cookie?.name === cookie_name) return cookie;
	}
	return undefined;
};

const assert_hardened_flags = (cookie: SetCookieLine, label: string): void => {
	assert.ok(
		set_cookie_attribute(cookie, 'httponly') !== undefined,
		`${label}: cookie must be HttpOnly (no JS read)`
	);
	assert.ok(
		set_cookie_attribute(cookie, 'secure') !== undefined,
		`${label}: cookie must be Secure (HTTPS-only)`
	);
	assert.strictEqual(
		set_cookie_attribute(cookie, 'samesite')?.toLowerCase(),
		'strict',
		`${label}: cookie must be SameSite=Strict (CSRF backstop)`
	);
	assert.strictEqual(
		set_cookie_attribute(cookie, 'path'),
		'/',
		`${label}: cookie Path must be '/'`
	);
};

export const describe_cookie_attributes_cross_tests = (
	options: CookieAttributesCrossTestOptions
): void => {
	const { setup_test, cookie_name } = options;
	const login_path = options.login_path ?? SPINE_ACCOUNT_LOGIN_PATH;
	const logout_path = options.logout_path ?? SPINE_ACCOUNT_LOGOUT_PATH;
	// Fresh-keeper-per-test wipes the DB between tests, so a literal username
	// never collides (see `setup.ts`). Each test mints it fresh.
	const username = 'cookie_attr_user';

	describe('session cookie attribute parity', () => {
		test('successful login sets a hardened session cookie (HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age>0)', async () => {
			const fixture = await setup_test();
			await fixture.create_account({ username, password_value: DEFAULT_TEST_PASSWORD });

			// Fresh transport so no pre-existing cookie rides along; the default
			// Origin (= base_url) is allowlisted, so the login clears the Origin gate.
			const res = await fixture.fresh_transport()(login_path, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ username, password: DEFAULT_TEST_PASSWORD })
			});
			assert.strictEqual(res.status, 200, 'valid credentials must log in');

			const cookie = find_session_cookie(res, cookie_name);
			assert.ok(cookie, `login must Set-Cookie the '${cookie_name}' session cookie`);
			assert.ok(cookie.value.length > 0, 'the session cookie must carry a signed value');
			assert_hardened_flags(cookie, 'login Set-Cookie');
			const max_age = set_cookie_max_age(cookie);
			assert.ok(
				max_age !== null && max_age > 0,
				`login cookie must carry a positive integer Max-Age (got ${set_cookie_attribute(
					cookie,
					'max-age'
				)})`
			);
		});

		test('failed login (wrong password) sets no session cookie', async () => {
			const fixture = await setup_test();
			await fixture.create_account({ username, password_value: DEFAULT_TEST_PASSWORD });

			const res = await fixture.fresh_transport()(login_path, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ username, password: `wrong-${DEFAULT_TEST_PASSWORD}` })
			});
			assert.strictEqual(res.status, 401, 'wrong password must be rejected');
			assert.strictEqual(
				find_session_cookie(res, cookie_name),
				undefined,
				'a failed login must not Set-Cookie a session — no credential is minted on denial'
			);
		});

		test('logout clears the session cookie with Max-Age=0 and hardened flags', async () => {
			const fixture = await setup_test();
			await fixture.create_account({ username, password_value: DEFAULT_TEST_PASSWORD });

			// Log in on a fresh transport so its jar carries the session cookie into
			// the logout request (logout is session-authenticated).
			const transport = fixture.fresh_transport();
			const login_res = await transport(login_path, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ username, password: DEFAULT_TEST_PASSWORD })
			});
			assert.strictEqual(login_res.status, 200, 'precondition: login must succeed');

			const res = await transport(logout_path, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({})
			});
			assert.strictEqual(res.status, 200, 'logout must succeed for an authenticated session');

			const cookie = find_session_cookie(res, cookie_name);
			assert.ok(cookie, `logout must Set-Cookie a cleared '${cookie_name}'`);
			assert.strictEqual(
				set_cookie_max_age(cookie),
				0,
				'logout must clear the cookie with Max-Age=0'
			);
			assert_hardened_flags(cookie, 'logout Set-Cookie');
		});
	});
};
