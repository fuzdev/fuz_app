import '../assert_dev_env.ts';

/**
 * Cross-backend parity of the identity primitives (`Username`,
 * `UsernameProvided`, `Email`) and of the login, signup, bootstrap and
 * password-change input handling around them. Every case asserts the `{error}`
 * reason with the status, so a spine that answers the right status with another
 * reason fails.
 *
 * What it holds each spine to:
 *
 * - **Login lookup** — the submitted username is trimmed by JS `trim`'s set
 *   (U+FEFF goes, U+0085 stays) and lowercased, then matched case-insensitively
 *   against username or email. `İ` (U+0130) doesn't fold to `i`.
 * - **Login input** — malformed input is 400 `invalid_request_body`, never the
 *   401 of a lookup miss. The password change refuses an unknown key the same
 *   way, ahead of checking the current password.
 * - **Creation username** — ASCII only, the length bounds, and the regex of
 *   `Username`. Nothing trims it, so a padded one is refused at signup and at
 *   bootstrap.
 * - **Signup email** — the loose `Email` shape, and its bound in UTF-8 bytes.
 * - **Bootstrap** — the body is validated ahead of the window check, and the
 *   `token` maximum counts UTF-16 code units.
 * - **Malformed JSON** — a body that doesn't parse, or isn't an object, is 400
 *   `{error: "invalid_json_body"}` with no other field. Bootstrap parses ahead
 *   of its window check, the password change only after its credential gates.
 *
 * The backend must already be bootstrapped, and its `open_signup` setting left
 * `false`: a bootstrap that clears validation settles at 403
 * `already_bootstrapped`, and a signup at 403 `no_matching_invite`. Each such
 * signup pays the backend's denial floor (`signup_fail_floor_ms`).
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import {
	ERROR_ALREADY_BOOTSTRAPPED,
	ERROR_AUTHENTICATION_REQUIRED,
	ERROR_INVALID_CREDENTIALS,
	ERROR_INVALID_JSON_BODY,
	ERROR_INVALID_REQUEST_BODY,
	ERROR_NO_MATCHING_INVITE
} from '../../http/error_schemas.ts';
import { BOOTSTRAP_TOKEN_LENGTH_MAX } from '../../auth/bootstrap_route_schema.ts';
import { DEFAULT_TEST_PASSWORD } from '../test_credentials.ts';
import type { SetupTest } from './setup.ts';
import { test_if } from './capabilities.ts';
import {
	SPINE_ACCOUNT_BOOTSTRAP_PATH,
	SPINE_ACCOUNT_LOGIN_PATH,
	SPINE_ACCOUNT_PASSWORD_PATH,
	SPINE_ACCOUNT_SIGNUP_PATH
} from './spine_surface_constants.ts';
import { SERDE_REFUSED_PARAMS_JSON } from '../rpc_envelope_cases.ts';

/** The `{error}` reason `assert_attempt` expects at each status. A 200 carries none. */
const REASON_BY_STATUS: Readonly<Record<number, string | undefined>> = {
	200: undefined,
	400: ERROR_INVALID_REQUEST_BODY,
	401: ERROR_INVALID_CREDENTIALS,
	403: ERROR_NO_MATCHING_INVITE
};

export interface IdentityParityCrossTestOptions {
	/** Per-test fixture producer (in-process or cross-process). */
	readonly setup_test: SetupTest;
	/**
	 * REST login route path.
	 *
	 * @default '/api/account/login'
	 */
	readonly login_path?: string;
	/**
	 * REST signup route path.
	 *
	 * @default '/api/account/signup'
	 */
	readonly signup_path?: string;
	/**
	 * REST bootstrap route path. `null` skips its cases, for a surface that
	 * mounts no bootstrap route.
	 *
	 * @default '/api/account/bootstrap'
	 */
	readonly bootstrap_path?: string | null;
	/**
	 * REST password-change route path. `null` skips its cases.
	 *
	 * @default '/api/account/password'
	 */
	readonly password_path?: string | null;
}

/**
 * U+0130 LATIN CAPITAL LETTER I WITH DOT ABOVE. JS and Rust both lowercase it to
 * `i` + U+0307 (combining dot above), never plain `i`.
 */
const TURKISH_DOTTED_I = 'İ';

interface SignupUsernameCase {
	readonly username: string;
	readonly label: string;
	readonly status: number;
}

/**
 * Non-ASCII usernames of distinct scripts, at the start and mid-string, so a
 * spine that admitted one script but not another is caught.
 */
const USERNAME_NON_ASCII_CASES: ReadonlyArray<SignupUsernameCase> = [
	{ username: 'café_user', label: 'accented Latin mid-string', status: 400 },
	{ username: 'Ωmega_user', label: 'leading Greek', status: 400 },
	{ username: '日本_user', label: 'leading CJK', status: 400 }
];

const VALID_USERNAME_NO_INVITE_STATUS = 403;

/**
 * Each edge of `USERNAME_LENGTH_MIN`..`USERNAME_LENGTH_MAX` (3 to 39), just
 * outside and just inside, every value otherwise valid. The Rust spine counts
 * bytes (`is_valid_username_for_creation`).
 */
const USERNAME_LENGTH_CASES: ReadonlyArray<SignupUsernameCase> = [
	{ username: 'ab', label: '2 chars — below min', status: 400 },
	{ username: 'abc', label: '3 chars — at min', status: VALID_USERNAME_NO_INVITE_STATUS },
	{
		username: `a${'b'.repeat(38)}`,
		label: '39 chars — at max',
		status: VALID_USERNAME_NO_INVITE_STATUS
	},
	{ username: `a${'b'.repeat(39)}`, label: '40 chars — above max', status: 400 }
];

/**
 * Cases of the creation regex, `^[a-zA-Z][0-9a-zA-Z_-]*[0-9a-zA-Z]$`: a refused
 * character at the start, at the end, and embedded, since the Rust byte scan
 * checks each of the three on its own. `_` and `-` are accepted mid-string.
 */
const USERNAME_FORMAT_CASES: ReadonlyArray<SignupUsernameCase> = [
	{ username: '1user', label: 'leading digit', status: 400 },
	{ username: '_user', label: 'leading underscore', status: 400 },
	{ username: '-user', label: 'leading dash', status: 400 },
	{ username: 'user_', label: 'trailing underscore', status: 400 },
	{ username: 'user-', label: 'trailing dash', status: 400 },
	{ username: 'us er', label: 'embedded space', status: 400 },
	{ username: 'user@x', label: 'embedded at-sign', status: 400 },
	{ username: 'user.x', label: 'embedded dot', status: 400 },
	{
		username: 'us_er',
		label: 'underscore mid-string (valid)',
		status: VALID_USERNAME_NO_INVITE_STATUS
	},
	{ username: 'us-er', label: 'dash mid-string (valid)', status: VALID_USERNAME_NO_INVITE_STATUS }
];

interface SignupEmailCase {
	readonly email: string;
	readonly label: string;
	readonly status: number;
}

/**
 * Cases of the `Email` shape and byte bound, which the Rust spine hand-rolls in
 * `is_valid_email`. The accepted ones include shapes a stricter email grammar
 * refuses, such as `a@b.c` and `a..b@c.d`. Each is sent with a valid username, so
 * the answer rests on the email alone.
 */
const SIGNUP_EMAIL_CASES: ReadonlyArray<SignupEmailCase> = [
	{ email: 'not-an-email', label: 'no @ or dot', status: 400 },
	{ email: 'user@host', label: 'no dot in domain', status: 400 },
	{ email: '@example.com', label: 'empty local part', status: 400 },
	{ email: 'user@', label: 'empty domain', status: 400 },
	{ email: 'user@.com', label: 'domain starts with a dot', status: 400 },
	{ email: 'user@com.', label: 'domain ends with a dot', status: 400 },
	{ email: 'user@.example.com', label: 'multi-label domain starts with a dot', status: 400 },
	{ email: 'user@example.com.', label: 'multi-label domain ends with a dot', status: 400 },
	{ email: 'a@@b.c', label: 'two @', status: 400 },
	{ email: ' user@example.com', label: 'leading whitespace', status: 400 },
	{ email: 'user@example.com ', label: 'trailing whitespace', status: 400 },
	{ email: 'us er@example.com', label: 'internal whitespace', status: 400 },
	{ email: 'a\u0085b@c.d', label: 'NEL U+0085 (Unicode ws JS \\s omits)', status: 400 },
	{ email: 'a\ufeffb@c.d', label: 'BOM/ZWNBSP U+FEFF', status: 400 },
	// 255 bytes total (243-char local + "@example.com") — one over the 254-byte bound.
	{
		email: `${'a'.repeat(243)}@example.com`,
		label: 'over the 254-byte bound (ASCII)',
		status: 400
	},
	// Multibyte: the bound is UTF-8 bytes, not code units. `\u00fc` (ü) is 2
	// bytes / 1 code unit, so 121×ü + "@example.com" is 254 bytes (accepted) and
	// 122×ü is 256 bytes (refused), both far under 254 code units.
	{
		email: `${'\u00fc'.repeat(121)}@example.com`,
		label: 'multibyte at the 254-byte bound',
		status: VALID_USERNAME_NO_INVITE_STATUS
	},
	{
		email: `${'\u00fc'.repeat(122)}@example.com`,
		label: 'multibyte over the 254-byte bound',
		status: 400
	},
	{ email: 'user@example.com', label: 'well-formed', status: VALID_USERNAME_NO_INVITE_STATUS },
	{
		email: 'a@b.c',
		label: 'single-char TLD (the looser rule)',
		status: VALID_USERNAME_NO_INVITE_STATUS
	},
	{
		email: 'a..b@c.d',
		label: 'consecutive dots (the looser rule)',
		status: VALID_USERNAME_NO_INVITE_STATUS
	},
	{
		email: 'user@example..com',
		label: 'consecutive dots inside the domain (the looser rule)',
		status: VALID_USERNAME_NO_INVITE_STATUS
	},
	{
		email: 'user+tag@example.co.uk',
		label: 'plus-tag + multi-label',
		status: VALID_USERNAME_NO_INVITE_STATUS
	}
];

export const describe_identity_parity_cross_tests = (
	options: IdentityParityCrossTestOptions
): void => {
	const { setup_test } = options;
	const login_path = options.login_path ?? SPINE_ACCOUNT_LOGIN_PATH;
	const signup_path = options.signup_path ?? SPINE_ACCOUNT_SIGNUP_PATH;
	const bootstrap_path =
		options.bootstrap_path === undefined ? SPINE_ACCOUNT_BOOTSTRAP_PATH : options.bootstrap_path;
	const password_path =
		options.password_path === undefined ? SPINE_ACCOUNT_PASSWORD_PATH : options.password_path;

	type Fixture = Awaited<ReturnType<typeof setup_test>>;
	interface Attempt {
		readonly status: number;
		readonly error: string | undefined;
	}

	/**
	 * POST a raw body typed `application/json` on a fresh (cookie-jar-free)
	 * transport, which adds an allowed `Origin` across processes and none in
	 * process. Always reads the body, so the cross-process socket releases.
	 */
	const post_raw = async (
		fixture: Fixture,
		path: string,
		body: string,
		headers?: Record<string, string>
	): Promise<{ status: number; text: string }> => {
		const res = await fixture.fresh_transport()(path, {
			method: 'POST',
			headers: { 'content-type': 'application/json', ...headers },
			body
		});
		return { status: res.status, text: await res.text().catch(() => '') };
	};

	/**
	 * POST JSON on a fresh (cookie-jar-free) transport; return the status and the
	 * parsed flat-REST `{error}` reason (`undefined` for success / non-JSON
	 * bodies).
	 */
	const post_json = async (
		fixture: Fixture,
		path: string,
		body: Record<string, unknown>,
		headers?: Record<string, string>
	): Promise<Attempt> => {
		const res = await post_raw(fixture, path, JSON.stringify(body), headers);
		const text = res.text;
		let error: string | undefined;
		try {
			const parsed: unknown = text ? JSON.parse(text) : undefined;
			if (
				parsed &&
				typeof parsed === 'object' &&
				typeof (parsed as { error?: unknown }).error === 'string'
			) {
				error = (parsed as { error: string }).error;
			}
		} catch {
			// non-JSON body — leave `error` undefined.
		}
		return { status: res.status, error };
	};

	const login = (
		fixture: Fixture,
		username: string,
		password: string = DEFAULT_TEST_PASSWORD
	): Promise<Attempt> => post_json(fixture, login_path, { username, password });

	const signup = (
		fixture: Fixture,
		username: string,
		password: string = DEFAULT_TEST_PASSWORD
	): Promise<Attempt> => post_json(fixture, signup_path, { username, password });

	/** Assert an attempt settled at `status` with the reason `REASON_BY_STATUS` gives it. */
	const assert_attempt = (actual: Attempt, status: number, label: string): void => {
		assert.strictEqual(
			actual.status,
			status,
			`${label} — expected status ${status}, got ${actual.status}`
		);
		const expected_reason = REASON_BY_STATUS[status];
		assert.strictEqual(
			actual.error,
			expected_reason,
			`${label} — status ${status} must carry error reason ${expected_reason ?? '(none)'}, got ${
				actual.error ?? '(none)'
			}`
		);
	};

	const describe_signup_username_cases = (
		suite_name: string,
		cases: ReadonlyArray<SignupUsernameCase>
	): void => {
		describe(suite_name, () => {
			for (const { username, label, status } of cases) {
				test(`${label} — "${username}" → ${status}`, async () => {
					const fixture = await setup_test();
					assert_attempt(
						await signup(fixture, username),
						status,
						`username "${username}" (${label})`
					);
				});
			}
		});
	};

	describe('username canonicalization parity', () => {
		test('case-insensitive login — uppercase submission matches a mixed-case account', async () => {
			const fixture = await setup_test();
			// Mixed-case ASCII username (valid per the `Username` regex), stored
			// lowercase on every fixture: through signup's `Username` across
			// processes, by the harness in process, and held there by the
			// `account_username_lowercase` CHECK. An all-uppercase submission
			// matches only if the lookup folds case on this backend.
			await fixture.create_account({ username: 'Canon_Mixed_User' });
			assert_attempt(await login(fixture, 'CANON_MIXED_USER'), 200, 'uppercase login');
		});

		test('whitespace-trim login — surrounding whitespace is trimmed on lookup', async () => {
			const fixture = await setup_test();
			await fixture.create_account({ username: 'Canon_Trim_User' });
			assert_attempt(await login(fixture, '  canon_trim_user  '), 200, 'whitespace-trim login');
		});

		// JS `trim` and Rust `str::trim` disagree on two code points: U+FEFF is JS
		// whitespace but not Unicode `White_Space`, U+0085 the reverse. Every
		// spine trims the JS set (TS is the oracle).
		test('U+FEFF padding is trimmed on lookup → 200', async () => {
			const fixture = await setup_test();
			await fixture.create_account({ username: 'canon_bom_user' });
			assert_attempt(
				await login(fixture, '\ufeffcanon_bom_user\ufeff'),
				200,
				'U+FEFF-padded login'
			);
		});

		test('U+FEFF alone is empty after the trim → 400', async () => {
			const fixture = await setup_test();
			assert_attempt(await login(fixture, '\ufeff'), 400, 'U+FEFF-only login');
		});

		test('U+0085 padding is not trimmed → 401 lookup miss', async () => {
			const fixture = await setup_test();
			await fixture.create_account({ username: 'canon_nel_user' });
			assert_attempt(
				await login(fixture, '\u0085canon_nel_user\u0085'),
				401,
				'U+0085-padded login'
			);
		});

		test('no Unicode case-fold collision — Turkish İ variant of an ASCII username → 401', async () => {
			const fixture = await setup_test();
			await fixture.create_account({ username: 'canon_admin_user' });
			const homograph = `canon_adm${TURKISH_DOTTED_I}n_user`;
			assert_attempt(await login(fixture, homograph), 401, 'Turkish-İ homograph');
		});
	});

	describe('username-or-email login parity', () => {
		test('login by exact email — an account created with an email logs in via that email', async () => {
			const fixture = await setup_test();
			await fixture.create_account({
				username: 'email_exact_user',
				email: 'email-exact@example.com'
			});
			assert_attempt(await login(fixture, 'email-exact@example.com'), 200, 'exact-email login');
		});

		test('email login is case-insensitive — mixed-case stored email, lowercase submission', async () => {
			const fixture = await setup_test();
			await fixture.create_account({
				username: 'email_mixed_user',
				email: 'Email.Mixed@Example.COM'
			});
			assert_attempt(
				await login(fixture, 'email.mixed@example.com'),
				200,
				'mixed-case-email login'
			);
		});

		test('email login is case-insensitive — lowercase stored email, uppercase submission', async () => {
			const fixture = await setup_test();
			await fixture.create_account({
				username: 'email_upper_user',
				email: 'email-upper@example.com'
			});
			assert_attempt(await login(fixture, 'EMAIL-UPPER@EXAMPLE.COM'), 200, 'uppercase-email login');
		});

		test('username login still works when the account also has an email', async () => {
			const fixture = await setup_test();
			await fixture.create_account({
				username: 'email_dual_user',
				email: 'email-dual@example.com'
			});
			assert_attempt(
				await login(fixture, 'email_dual_user'),
				200,
				'username login with email present'
			);
		});

		test('login by a non-existent email → 401', async () => {
			const fixture = await setup_test();
			await fixture.create_account({
				username: 'email_present_user',
				email: 'email-present@example.com'
			});
			assert_attempt(
				await login(fixture, 'email-absent@example.com'),
				401,
				'non-existent-email login'
			);
		});
	});

	describe('login input validation parity', () => {
		test('whitespace-only username → 400 (empty after trim, not a lookup miss)', async () => {
			const fixture = await setup_test();
			assert_attempt(await login(fixture, '   '), 400, 'whitespace-only username');
		});

		test('over-long username (>255) → 400', async () => {
			const fixture = await setup_test();
			assert_attempt(await login(fixture, 'a'.repeat(256)), 400, 'over-long username');
		});

		test('empty password → 400 (rejected as malformed, not a wrong credential)', async () => {
			const fixture = await setup_test();
			assert_attempt(await login(fixture, 'some_user', ''), 400, 'empty password');
		});

		test('over-long password (>300) → 400', async () => {
			const fixture = await setup_test();
			assert_attempt(await login(fixture, 'some_user', 'a'.repeat(301)), 400, 'over-long password');
		});

		test('unknown body key → 400 (strict object on both spines)', async () => {
			const fixture = await setup_test();
			assert_attempt(
				await post_json(fixture, login_path, {
					username: 'some_user',
					password: DEFAULT_TEST_PASSWORD,
					unexpected_field: 'x'
				}),
				400,
				'unknown body key'
			);
		});

		// the current password is wrong, so a spine that drops the key answers 401
		test_if(
			password_path !== null,
			'password change: unknown body key → 400 (strict object on both spines)',
			async () => {
				const fixture = await setup_test();
				assert_attempt(
					await post_json(
						fixture,
						password_path!,
						{
							current_password: `not-${DEFAULT_TEST_PASSWORD}`,
							new_password: DEFAULT_TEST_PASSWORD,
							unexpected_field: 'x'
						},
						fixture.create_session_headers()
					),
					400,
					'password change unknown body key'
				);
			}
		);
	});

	describe_signup_username_cases(
		'username creation ASCII-only invariant parity',
		USERNAME_NON_ASCII_CASES
	);

	describe_signup_username_cases('username creation length boundary parity', USERNAME_LENGTH_CASES);

	describe_signup_username_cases('username creation format parity', USERNAME_FORMAT_CASES);

	describe('signup email format parity', () => {
		for (const { email, label, status } of SIGNUP_EMAIL_CASES) {
			test(`${label} → ${status}`, async () => {
				const fixture = await setup_test();
				assert_attempt(
					await post_json(fixture, signup_path, {
						username: 'email_fmt_user',
						password: DEFAULT_TEST_PASSWORD,
						email
					}),
					status,
					`email "${email}" (${label})`
				);
			});
		}

		// a `null` email, like an absent one, is no email, so signup reaches the invite gate
		test('null email is treated as absent (403, not 400)', async () => {
			const fixture = await setup_test();
			assert_attempt(
				await post_json(fixture, signup_path, {
					username: 'email_null_user',
					password: DEFAULT_TEST_PASSWORD,
					email: null
				}),
				VALID_USERNAME_NO_INVITE_STATUS,
				'null email'
			);
		});
	});

	describe('signup input validation parity', () => {
		test('unknown body key → 400 (strict object on both spines)', async () => {
			const fixture = await setup_test();
			assert_attempt(
				await post_json(fixture, signup_path, {
					username: 'strict_signup_user',
					password: DEFAULT_TEST_PASSWORD,
					unexpected_field: 'x'
				}),
				400,
				'signup unknown body key'
			);
		});

		// a spine that trimmed the padding into a legal name would reach the invite gate → 403
		for (const [username, label] of [
			[' padded_signup_user ', 'space padding'],
			['padded_signup_user\t', 'trailing tab'],
			['\u0085padded_signup_user', 'leading U+0085']
		] as const) {
			test(`padded username (${label}) → 400, not trimmed`, async () => {
				const fixture = await setup_test();
				assert_attempt(await signup(fixture, username), 400, `signup ${label}`);
			});
		}
	});

	describe('bootstrap input validation parity', () => {
		// the unpadded control reaches the closed window, so the 400 can only be
		// the username's
		test_if(
			bootstrap_path !== null,
			'padded username → 400, not trimmed, ahead of the window check',
			async () => {
				const fixture = await setup_test();
				const body = {
					token: 'identity-parity-not-the-token',
					username: ' padded_keeper ',
					password: DEFAULT_TEST_PASSWORD
				};
				assert_attempt(
					await post_json(fixture, bootstrap_path!, body),
					400,
					'bootstrap padded username'
				);
				const control = await post_json(fixture, bootstrap_path!, {
					...body,
					username: 'padded_keeper'
				});
				assert.deepStrictEqual(
					control,
					{ status: 403, error: ERROR_ALREADY_BOOTSTRAPPED },
					'bootstrap unpadded control'
				);
			}
		);

		// The token's maximum is UTF-16 code units on every spine: a two-byte
		// token at the cap is twice the cap in bytes and still reaches the closed
		// window, and an astral one is half the cap in scalar values and refused
		// one character past it.
		test_if(
			bootstrap_path !== null,
			'a token past its maximum in code units → 400, ahead of the window check',
			async () => {
				const fixture = await setup_test();
				const astral = '\u{1F600}';
				const attempt = (token: string): Promise<Attempt> =>
					post_json(fixture, bootstrap_path!, {
						token,
						username: 'token_length_keeper',
						password: DEFAULT_TEST_PASSWORD
					});
				for (const token of [
					'x'.repeat(BOOTSTRAP_TOKEN_LENGTH_MAX),
					'\u00e9'.repeat(BOOTSTRAP_TOKEN_LENGTH_MAX),
					astral.repeat(BOOTSTRAP_TOKEN_LENGTH_MAX / 2)
				]) {
					assert.deepStrictEqual(
						await attempt(token),
						{ status: 403, error: ERROR_ALREADY_BOOTSTRAPPED },
						`a ${token.length}-unit token passes validation`
					);
				}
				for (const token of [
					'x'.repeat(BOOTSTRAP_TOKEN_LENGTH_MAX + 1),
					'\u00e9'.repeat(BOOTSTRAP_TOKEN_LENGTH_MAX + 1),
					astral.repeat(BOOTSTRAP_TOKEN_LENGTH_MAX / 2) + 'a',
					astral.repeat(BOOTSTRAP_TOKEN_LENGTH_MAX / 2 + 1)
				]) {
					assert_attempt(await attempt(token), 400, `a ${token.length}-unit token`);
				}
			}
		);
	});

	describe('malformed JSON body parity', () => {
		const MALFORMED_BODIES: ReadonlyArray<readonly [body: string, label: string]> = [
			['{', 'unparseable'],
			['[]', 'a non-object array'],
			// what the Rust spine refuses and `JSON.parse` accepts
			...SERDE_REFUSED_PARAMS_JSON.map(([label, json]) => [json, label] as const)
		];

		const assert_invalid_json_body = (
			got: { status: number; text: string },
			label: string
		): void => {
			assert.strictEqual(got.status, 400, `${label} — status: ${got.text}`);
			assert.deepStrictEqual(
				JSON.parse(got.text),
				{ error: ERROR_INVALID_JSON_BODY },
				`${label} — body`
			);
		};

		const routes: ReadonlyArray<{
			readonly name: string;
			readonly path: string | null;
			readonly session: boolean;
		}> = [
			{ name: 'login', path: login_path, session: false },
			{ name: 'signup', path: signup_path, session: false },
			{ name: 'bootstrap', path: bootstrap_path, session: false },
			{ name: 'password', path: password_path, session: true }
		];

		for (const { name, path, session } of routes) {
			for (const [body, label] of MALFORMED_BODIES) {
				test_if(path !== null, `${name}: ${label} body → 400 invalid_json_body`, async () => {
					const fixture = await setup_test();
					assert_invalid_json_body(
						await post_raw(
							fixture,
							path!,
							body,
							session ? fixture.create_session_headers() : undefined
						),
						`${name} ${label} body`
					);
				});
			}
		}

		test_if(
			password_path !== null,
			'password: an unparseable body without a session → 401, the gates ahead of the parse',
			async () => {
				const fixture = await setup_test();
				const got = await post_raw(fixture, password_path!, '{');
				assert.strictEqual(got.status, 401, `anonymous unparseable password body: ${got.text}`);
				assert.strictEqual(
					(JSON.parse(got.text) as { error?: unknown }).error,
					ERROR_AUTHENTICATION_REQUIRED
				);
			}
		);
	});
};
