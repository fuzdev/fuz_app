import '../assert_dev_env.ts';

/**
 * Cross-backend parity suite for **session cookie attributes** over real HTTP.
 *
 * The session cookie's `Set-Cookie` attributes are the load-bearing browser
 * security boundary: `HttpOnly` keeps the token out of JS (XSS can't read it),
 * `Secure` keeps it off plaintext HTTP, `SameSite=Strict` is the primary CSRF
 * defense (the Origin allowlist is only defense-in-depth), and `Path=/` scopes
 * it to the whole app. A regression dropping any one of these is a real
 * downgrade — and it's wire-observable, so both spines must emit the same
 * hardened set. The cross-backend conformance table deliberately keeps
 * `Set-Cookie` *out* of its byte-identity comparison (the signed value
 * legitimately differs per request and per impl), so the attribute contract
 * had no cross-backend pin: the TS spine's attributes were covered by
 * `session_cookie.ts`'s own tests, but the Rust spine's `sign_session_cookie`
 * / `format_session_clear_cookie` strings were asserted nowhere. This suite closes
 * that gap on both impls by parsing the raw `Set-Cookie` and asserting the
 * attributes directly. Three properties:
 *
 * - **successful login sets a hardened cookie** — `HttpOnly; Secure;
 *   SameSite=Strict; Path=/` plus a positive integer `Max-Age` (the session
 *   lifetime). The signed value is opaque here; only the attributes are pinned.
 * - **a failed login sets no session cookie** — a denial mints no credential,
 *   so there is no `Set-Cookie` for the session name at all. A spine that
 *   leaked a (signed-but-unauthenticated) cookie on the 401 would fail here.
 * - **logout clears the cookie with `Max-Age=0` and the same hardened flags** —
 *   the clear must not silently drop `Secure` / `HttpOnly` / `SameSite=Strict`
 *   (a cleared-but-unhardened `Set-Cookie` is a downgrade window).
 *
 * Both surfaces are flat REST (`POST /api/account/{login,logout}`) on every
 * spine, so this is an imperative suite (not a `conformance_table` row) — the
 * sibling of `origin.ts` / `login_security.ts`. Cross-process only: reading the
 * raw `Set-Cookie` attributes needs the wire response (the in-process
 * `parse_session_from_cookies` / `session_cookie.rs` unit tests cover each impl's cookie
 * codec directly). Cited property: `docs/security.md` §"Session Security"
 * (the "Cookie attributes" bullet — `HttpOnly; Secure; SameSite=Strict; Path=/`).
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

/** Options for the session-cookie-attribute parity suite. */
export interface CookieAttributesCrossTestOptions {
	/** Per-test fixture producer (cross-process only — see the module doc). */
	readonly setup_test: SetupTest;
	/**
	 * The spine's session cookie name (`handle.config.cookie_name`, e.g.
	 * `__Host-fuz_session`). The `Set-Cookie` under test is matched by this name so a
	 * future cookie-name change surfaces here as "no session cookie set" rather
	 * than a silent miss.
	 */
	readonly cookie_name: string;
	/** REST login route path. Default `/api/account/login`. */
	readonly login_path?: string;
	/** REST logout route path. Default `/api/account/logout`. */
	readonly logout_path?: string;
}

/**
 * Find the `Set-Cookie` for the session cookie among a response's headers.
 * `getSetCookie()` returns each `Set-Cookie` as its own string (the only way
 * to read attributes — `Headers.get()` collapses multiple cookies to one
 * comma-joined string). Returns `undefined` when no session cookie was set.
 */
const find_session_cookie = (res: Response, cookie_name: string): SetCookieLine | undefined => {
	for (const line of res.headers.getSetCookie()) {
		const cookie = parse_set_cookie_line(line);
		if (cookie?.name === cookie_name) return cookie;
	}
	return undefined;
};

/** Assert the hardened attribute set shared by the set + cleared cookies. */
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
