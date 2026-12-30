// @vitest-environment jsdom

/**
 * Tests for `AuthState` — SPA auth state management.
 *
 * Mocks `globalThis.fetch` to test each method's request/response handling
 * without a real server.
 *
 * @module
 */

import { describe, test, assert, vi, beforeEach, afterEach } from 'vitest';

import { AuthState, format_auth_error, type AuthError } from '#lib/ui/auth_state.svelte.ts';
import { FUZ_APP_TEXTS_EN } from '#lib/ui/fuz_app_texts.ts';
import type { RoleGrantSummaryJson } from '#lib/auth/account_schema.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';

/** Create a mock Response with JSON body. */
const json_response = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json' }
	});

const SCOPE = '11111111-1111-4111-8111-111111111111' as Uuid;

let next_grant = 0;

/** Create a role grant as `GET /api/account/status` returns it; `scope_id: null` is global. */
const make_grant = (
	role: string,
	scope_id: Uuid | null,
	expires_at: string | null = null
): RoleGrantSummaryJson => ({
	id: `grant-${next_grant++}` as Uuid,
	role,
	scope_kind: scope_id === null ? null : 'classroom',
	scope_id,
	created_at: '2026-01-01T00:00:00Z',
	expires_at,
	granted_by: null
});

let fetch_mock: ReturnType<typeof vi.fn>;

beforeEach(() => {
	fetch_mock = vi.fn();
	globalThis.fetch = fetch_mock as typeof fetch;
});

afterEach(() => {
	vi.restoreAllMocks();
});

const ALICE = { id: 'acct-1', username: 'alice' };

/**
 * Apply one status answer through `check_session` — the state's only way in
 * from outside: a 200 body signs in, a 401 body signs out.
 */
const apply_status = async (state: AuthState, body: unknown, status = 200): Promise<AuthState> => {
	fetch_mock.mockResolvedValueOnce(json_response(body, status));
	await state.check_session();
	return state;
};

/** An `AuthState` signed in as alice holding `role_grants`. */
const signed_in_with = (role_grants: Array<RoleGrantSummaryJson>): Promise<AuthState> =>
	apply_status(new AuthState(), { account: ALICE, role_grants });

/** An `AuthState` a 401 left signed out with bootstrap available. */
const needing_bootstrap = async (): Promise<AuthState> => {
	const state = await apply_status(new AuthState(), { bootstrap_available: true }, 401);
	assert.strictEqual(state.needs_bootstrap, true);
	return state;
};

/** What the forms show for the state's error, in English. */
const shown = (state: AuthState): string | null =>
	state.verify_error && format_auth_error(state.verify_error, FUZ_APP_TEXTS_EN);

describe('format_auth_error', () => {
	// the shared kinds are `format_request_error`'s, tested beside it; one case
	// holds the pass-through
	const cases: Array<[label: string, error: AuthError, expected: string]> = [
		[
			'a shared kind, through format_request_error',
			{ kind: 'response', status: 401, code: 'invalid_token', message: 'Wrong token.' },
			'You need to log in. (invalid_token)'
		],
		['a login refusal', { kind: 'invalid_credentials' }, 'Invalid credentials'],
		[
			'a wrong bootstrap token',
			{ kind: 'invalid_bootstrap_token' },
			'That bootstrap token is not valid.'
		],
		[
			'a closed bootstrap window',
			{ kind: 'already_bootstrapped' },
			FUZ_APP_TEXTS_EN.already_bootstrapped()
		],
		['a missing token file', { kind: 'token_file_missing' }, FUZ_APP_TEXTS_EN.token_file_missing()],
		[
			'an undeletable token file',
			{ kind: 'token_file_undeletable' },
			FUZ_APP_TEXTS_EN.token_file_undeletable()
		],
		[
			'a signup with no invite',
			{ kind: 'no_matching_invite' },
			'No matching invite found for these credentials.'
		],
		[
			'a signup conflict',
			{ kind: 'username_or_email_taken' },
			'Username or email is already in use.'
		],
		[
			'a wrong current password',
			{ kind: 'invalid_current_password' },
			"That isn't your current password."
		]
	];
	test.each(cases)('%s', (_label, error, expected) => {
		assert.strictEqual(format_auth_error(error, FUZ_APP_TEXTS_EN), expected);
	});
});

describe('check_session', () => {
	test('success sets verified and account', async () => {
		const account = { id: 'acct-1', username: 'alice' };
		fetch_mock.mockResolvedValueOnce(json_response({ account }));

		const state = new AuthState();
		await state.check_session();

		assert.strictEqual(state.verified, true);
		assert.deepEqual(state.account, account);
		assert.strictEqual(state.needs_bootstrap, false);
		assert.strictEqual(state.verifying, false);
	});

	test('unauthenticated: 401 sets verified to false', async () => {
		fetch_mock.mockResolvedValueOnce(json_response({ error: 'authentication_required' }, 401));

		const state = new AuthState();
		await state.check_session();

		assert.strictEqual(state.verified, false);
		assert.strictEqual(state.account, null);
		assert.strictEqual(state.needs_bootstrap, false);
	});

	test('unauthenticated: 401 with bootstrap_available sets needs_bootstrap', async () => {
		fetch_mock.mockResolvedValueOnce(
			json_response({ error: 'authentication_required', bootstrap_available: true }, 401)
		);

		const state = new AuthState();
		await state.check_session();

		assert.strictEqual(state.verified, false);
		assert.strictEqual(state.needs_bootstrap, true);
	});

	test('non-ok status response sets verified to false', async () => {
		fetch_mock.mockResolvedValueOnce(new Response(null, { status: 500 }));

		const state = new AuthState();
		await state.check_session();

		assert.strictEqual(state.verified, false);
		assert.strictEqual(state.verifying, false);
	});

	test('network error sets verified to false', async () => {
		fetch_mock.mockRejectedValueOnce(new TypeError('Network error'));

		const state = new AuthState();
		await state.check_session();

		assert.strictEqual(state.verified, false);
		assert.strictEqual(state.verifying, false);
	});

	test('fetches status with credentials', async () => {
		fetch_mock.mockResolvedValueOnce(json_response({ error: 'authentication_required' }, 401));

		const state = new AuthState();
		await state.check_session();

		assert.strictEqual(fetch_mock.mock.calls.length, 1);
		assert.strictEqual(fetch_mock.mock.calls[0]![0], '/api/account/status');
		assert.deepEqual(fetch_mock.mock.calls[0]![1], { credentials: 'include' });
	});

	test('authenticated response clears needs_bootstrap', async () => {
		const state = await needing_bootstrap();

		fetch_mock.mockResolvedValueOnce(
			json_response({ account: { id: 'acct-1', username: 'alice' } })
		);
		await state.check_session();

		assert.strictEqual(state.needs_bootstrap, false);
		assert.strictEqual(state.verified, true);
	});
});

describe('login', () => {
	test('success returns true and calls check_session', async () => {
		const account = { id: 'acct-1', username: 'alice' };
		// login response
		fetch_mock.mockResolvedValueOnce(json_response({ ok: true }));
		// check_session: status
		fetch_mock.mockResolvedValueOnce(json_response({ account }));

		const state = new AuthState();
		const result = await state.login('alice', 'password123');

		assert.strictEqual(result, true);
		assert.strictEqual(state.verified, true);
		assert.deepEqual(state.account, account);
		assert.strictEqual(state.verify_error, null);
		assert.strictEqual(state.verifying, false);
	});

	test('401 invalid_credentials returns false with Invalid credentials', async () => {
		fetch_mock.mockResolvedValueOnce(json_response({ error: 'invalid_credentials' }, 401));

		const state = new AuthState();
		const result = await state.login('alice', 'wrong');

		assert.strictEqual(result, false);
		assert.strictEqual(shown(state), 'Invalid credentials');
		assert.strictEqual(state.verifying, false);
	});

	test('a 401 without the code stays a response, not wrong credentials', async () => {
		fetch_mock.mockResolvedValueOnce(new Response(null, { status: 401 }));

		const state = new AuthState();
		const result = await state.login('alice', 'wrong');

		assert.strictEqual(result, false);
		assert.deepEqual(state.verify_error, {
			kind: 'response',
			status: 401,
			code: null,
			message: null
		});
	});

	test('429 returns false with retry message', async () => {
		fetch_mock.mockResolvedValueOnce(json_response({ retry_after: 120 }, 429));

		const state = new AuthState();
		const result = await state.login('alice', 'password');

		assert.strictEqual(result, false);
		assert.ok(shown(state)?.includes('2 minutes'));
	});

	test('429 with a short retry_after reads as a moment, not a minute', async () => {
		fetch_mock.mockResolvedValueOnce(json_response({ retry_after: 1 }, 429));

		const state = new AuthState();
		await state.login('alice', 'password');

		assert.strictEqual(shown(state), 'Too many attempts. Try again in a moment.');
	});

	test('429 without a retry_after reads as later', async () => {
		fetch_mock.mockResolvedValueOnce(json_response({}, 429));

		const state = new AuthState();
		await state.login('alice', 'password');

		assert.deepEqual(state.verify_error, { kind: 'rate_limited', retry_after: null });
	});

	test('other error status sets generic error', async () => {
		fetch_mock.mockResolvedValueOnce(new Response(null, { status: 503 }));

		const state = new AuthState();
		const result = await state.login('alice', 'password');

		assert.strictEqual(result, false);
		assert.strictEqual(shown(state), 'The service is unavailable. Try again later.');
	});

	test('network error keeps the cause for a log', async () => {
		fetch_mock.mockRejectedValueOnce(new TypeError('Connection refused'));

		const state = new AuthState();
		const result = await state.login('alice', 'password');

		assert.strictEqual(result, false);
		assert.deepEqual(state.verify_error, { kind: 'connection', message: 'Connection refused' });
	});

	test('a throw fetch never makes is unexpected', async () => {
		fetch_mock.mockRejectedValueOnce('something weird');

		const state = new AuthState();
		const result = await state.login('alice', 'password');

		assert.strictEqual(result, false);
		assert.deepEqual(state.verify_error, { kind: 'unexpected', message: null });
		assert.strictEqual(shown(state), 'Something went wrong.');
	});

	test('sends correct request', async () => {
		fetch_mock.mockResolvedValueOnce(new Response(null, { status: 401 }));

		const state = new AuthState();
		await state.login('alice', 'secret');

		assert.strictEqual(fetch_mock.mock.calls[0]![0], '/api/account/login');
		const opts = fetch_mock.mock.calls[0]![1] as RequestInit;
		assert.strictEqual(opts.method, 'POST');
		assert.strictEqual(opts.credentials, 'include');
		assert.deepEqual(JSON.parse(opts.body as string), { username: 'alice', password: 'secret' });
	});

	test('clears previous verify_error on new attempt', async () => {
		// first login fails
		fetch_mock.mockResolvedValueOnce(new Response(null, { status: 401 }));
		const state = new AuthState();
		await state.login('alice', 'wrong');
		assert.ok(state.verify_error);

		// second login succeeds, check_session: status
		fetch_mock.mockResolvedValueOnce(json_response({ ok: true }));
		fetch_mock.mockResolvedValueOnce(json_response({ account: { id: 'acct-1' } }));
		await state.login('alice', 'correct');
		assert.strictEqual(state.verify_error, null);
	});
});

describe('bootstrap', () => {
	test('success returns true and clears needs_bootstrap', async () => {
		const state = await needing_bootstrap();
		// bootstrap response
		fetch_mock.mockResolvedValueOnce(json_response({ ok: true }));
		// check_session: status
		fetch_mock.mockResolvedValueOnce(json_response({ account: { id: 'acct-1' } }));
		const result = await state.bootstrap('token123', 'admin', 'password');

		assert.strictEqual(result, true);
		assert.strictEqual(state.verified, true);
		assert.strictEqual(state.needs_bootstrap, false);
		assert.strictEqual(state.verifying, false);
	});

	test('a wrong token is invalid_bootstrap_token, not a login prompt', async () => {
		fetch_mock.mockResolvedValueOnce(
			json_response({ error: 'invalid_token', message: 'That token is not the one on disk.' }, 401)
		);

		const state = new AuthState();
		const result = await state.bootstrap('bad-token', 'admin', 'password');

		assert.strictEqual(result, false);
		assert.deepEqual(state.verify_error, { kind: 'invalid_bootstrap_token' });
		assert.strictEqual(shown(state), 'That bootstrap token is not valid.');
	});

	test.each([
		[403, 'already_bootstrapped', "Setup isn't open on this server"],
		[404, 'token_file_missing', 'The server has no bootstrap token file.'],
		[
			500,
			'token_file_undeletable',
			"The token is right, but the server couldn't delete its token file"
		]
	] as const)('the route refusal %s %s is its own kind', async (status, code, words) => {
		fetch_mock.mockResolvedValueOnce(
			json_response({ error: code, message: 'server prose' }, status)
		);

		const state = new AuthState();
		const result = await state.bootstrap('token', 'admin', 'password');

		assert.strictEqual(result, false);
		assert.deepEqual(state.verify_error, { kind: code });
		assert.include(shown(state), words);
	});

	/** The two refusals that say the bootstrap window is closed, as `[status, code]`. */
	const WINDOW_CLOSED = [
		[403, 'already_bootstrapped'],
		[404, 'token_file_missing']
	] as const;

	test.each(WINDOW_CLOSED)(
		'the window-closed refusal %s %s re-reads the status, and keeps its error',
		async (status, code) => {
			const state = await needing_bootstrap();
			fetch_mock.mockResolvedValueOnce(json_response({ error: code }, status));
			// the server closed its window, so the 401 has no flag
			fetch_mock.mockResolvedValueOnce(json_response({ error: 'authentication_required' }, 401));
			const result = await state.bootstrap('token', 'admin', 'password');

			assert.strictEqual(result, false);
			assert.strictEqual(state.needs_bootstrap, false);
			assert.strictEqual(state.verified, false);
			assert.strictEqual(state.verifying, false);
			assert.deepEqual(state.verify_error, { kind: code });
		}
	);

	test('the loser of a bootstrap race whose browser holds the new session is signed in', async () => {
		const state = await needing_bootstrap();
		fetch_mock.mockResolvedValueOnce(json_response({ error: 'already_bootstrapped' }, 403));
		fetch_mock.mockResolvedValueOnce(json_response({ account: ALICE }));
		const result = await state.bootstrap('token', 'admin', 'password');

		assert.strictEqual(result, false, 'this call created nothing');
		assert.strictEqual(state.verified, true);
		assert.strictEqual(state.needs_bootstrap, false);
		assert.deepEqual(state.account, ALICE);
	});

	test.each([
		[401, 'invalid_token'],
		[500, 'token_file_undeletable']
	] as const)('the refusal %s %s leaves the window as it was', async (status, code) => {
		const state = await needing_bootstrap();
		const calls = fetch_mock.mock.calls.length;
		fetch_mock.mockResolvedValueOnce(json_response({ error: code }, status));
		await state.bootstrap('token', 'admin', 'password');

		assert.strictEqual(state.needs_bootstrap, true);
		assert.strictEqual(fetch_mock.mock.calls.length, calls + 1, 'no status read');
	});

	test('a bootstrap code under another status stays a response', async () => {
		fetch_mock.mockResolvedValueOnce(
			json_response({ error: 'token_file_missing', message: 'No token file on disk.' }, 400)
		);

		const state = new AuthState();
		const result = await state.bootstrap('token', 'admin', 'password');

		assert.strictEqual(result, false);
		assert.deepEqual(state.verify_error, {
			kind: 'response',
			status: 400,
			code: 'token_file_missing',
			message: 'No token file on disk.'
		});
	});

	test('another failure keeps the server prose for a log, shows the code', async () => {
		fetch_mock.mockResolvedValueOnce(
			json_response({ error: 'table_not_found', message: 'No table.' }, 404)
		);

		const state = new AuthState();
		const result = await state.bootstrap('token', 'admin', 'password');

		assert.strictEqual(result, false);
		assert.deepEqual(state.verify_error, {
			kind: 'response',
			status: 404,
			code: 'table_not_found',
			message: 'No table.'
		});
		assert.strictEqual(shown(state), 'Not found. (table_not_found)');
	});

	test('failure without error field uses status', async () => {
		fetch_mock.mockResolvedValueOnce(json_response({}, 403));

		const state = new AuthState();
		const result = await state.bootstrap('token', 'admin', 'password');

		assert.strictEqual(result, false);
		assert.strictEqual(shown(state), 'You are not allowed to do that.');
	});

	test('network error keeps the cause for a log', async () => {
		fetch_mock.mockRejectedValueOnce(new TypeError('Offline'));

		const state = new AuthState();
		const result = await state.bootstrap('token', 'admin', 'password');

		assert.strictEqual(result, false);
		assert.deepEqual(state.verify_error, { kind: 'connection', message: 'Offline' });
	});

	test('sends correct request', async () => {
		fetch_mock.mockResolvedValueOnce(json_response({ error: 'test' }, 400));

		const state = new AuthState();
		await state.bootstrap('my-token', 'admin', 'secret');

		assert.strictEqual(fetch_mock.mock.calls[0]![0], '/api/account/bootstrap');
		const opts = fetch_mock.mock.calls[0]![1] as RequestInit;
		assert.strictEqual(opts.method, 'POST');
		assert.strictEqual(opts.credentials, 'include');
		assert.deepEqual(JSON.parse(opts.body as string), {
			token: 'my-token',
			username: 'admin',
			password: 'secret'
		});
	});
});

describe('read-only state', () => {
	test('the state fields refuse assignment from outside', () => {
		const state = new AuthState();
		const assigns: Array<() => void> = [
			// @ts-expect-error the methods are the state's only writers
			() => (state.account = ALICE as any),
			// @ts-expect-error the methods are the state's only writers
			() => (state.verified = true),
			// @ts-expect-error the methods are the state's only writers
			() => (state.role_grants = []),
			// @ts-expect-error the methods are the state's only writers
			() => (state.verify_error = null)
		];
		// never run: the values aren't frozen, so these pin the types alone
		const write_through = (): void => {
			// @ts-expect-error the account is `Readonly`
			state.account!.id = 'acct-2';
			// @ts-expect-error the actor is `Readonly`
			state.actor!.name = 'mallory';
			// @ts-expect-error the grant list is a `ReadonlyArray`
			state.role_grants.push(make_grant('admin', null));
			// @ts-expect-error each grant is `Readonly`
			state.role_grants[0]!.role = 'admin';
			// @ts-expect-error the derived grant list is a `ReadonlyArray`
			state.active_role_grants.push(make_grant('admin', null));
		};
		assert.isFunction(write_through);
		// a getter with no setter throws on assignment at runtime too
		for (const assign of assigns) assert.throws(assign, TypeError);
		assert.strictEqual(state.account, null);
		assert.strictEqual(state.verified, false);
	});

	test('clear_verify_error clears the failure a form shows', async () => {
		fetch_mock.mockResolvedValueOnce(json_response({ error: 'invalid_credentials' }, 401));
		const state = new AuthState();
		assert.strictEqual(await state.login('alice', 'wrong'), false);
		assert.isNotNull(state.verify_error);
		state.clear_verify_error();
		assert.strictEqual(state.verify_error, null);
	});
});

describe('logout', () => {
	test('clears verified and account and returns true', async () => {
		const state = await signed_in_with([]);
		assert.strictEqual(state.verified, true);
		fetch_mock.mockResolvedValueOnce(new Response(null, { status: 200 }));
		assert.strictEqual(await state.logout(), true);

		assert.strictEqual(state.verified, false);
		assert.strictEqual(state.account, null);
	});

	test('a 401 signs the tab out and returns true', async () => {
		const state = await signed_in_with([]);
		fetch_mock.mockResolvedValueOnce(json_response({ error: 'authentication_required' }, 401));
		assert.strictEqual(await state.logout(), true);

		assert.strictEqual(state.verified, false);
		assert.strictEqual(state.account, null);
	});

	test('a logout the server could not answer leaves the tab signed in and returns false', async () => {
		for (const [label, fail] of [
			['a throw', () => fetch_mock.mockRejectedValueOnce(new TypeError('Network error'))],
			['500', () => fetch_mock.mockResolvedValueOnce(new Response(null, { status: 500 }))],
			['503', () => fetch_mock.mockResolvedValueOnce(new Response(null, { status: 503 }))],
			['403', () => fetch_mock.mockResolvedValueOnce(new Response(null, { status: 403 }))]
		] as const) {
			const state = await signed_in_with([make_grant('admin', null)]);
			const { account } = state;
			assert.isNotNull(account);
			fail();
			assert.strictEqual(await state.logout(), false, label);

			assert.strictEqual(state.verified, true, label);
			assert.strictEqual(state.account, account, label);
			assert.strictEqual(state.is_admin, true, label);
		}
	});

	test('a logout that fails supersedes no read sent before it', async () => {
		const state = await signed_in_with([]);
		const check = Promise.withResolvers<Response>();
		fetch_mock.mockReturnValueOnce(check.promise);
		const checking = state.check_session();
		fetch_mock.mockResolvedValueOnce(new Response(null, { status: 503 }));
		assert.strictEqual(await state.logout(), false);
		check.resolve(json_response({ account: { id: 'acct-2', username: 'bob' } }));
		await checking;
		assert.strictEqual(state.account?.id, 'acct-2');
	});

	test('sends POST to logout endpoint', async () => {
		fetch_mock.mockResolvedValueOnce(new Response(null, { status: 200 }));

		const state = new AuthState();
		await state.logout();

		assert.strictEqual(fetch_mock.mock.calls[0]![0], '/api/account/logout');
		const opts = fetch_mock.mock.calls[0]![1] as RequestInit;
		assert.strictEqual(opts.method, 'POST');
		assert.strictEqual(opts.credentials, 'include');
	});
});

describe('change_password', () => {
	test('success signs the tab out, says so, and asks the server nothing more', async () => {
		const state = await signed_in_with([make_grant('admin', null)]);
		fetch_mock.mockResolvedValueOnce(
			json_response({ ok: true, sessions_revoked: 2, tokens_revoked: 1 })
		);
		assert.strictEqual(await state.change_password('old password', 'a new password'), true);
		assert.strictEqual(fetch_mock.mock.calls.length, 2);
		assert.strictEqual(state.verified, false);
		assert.strictEqual(state.account, null);
		assert.strictEqual(state.is_admin, false);
		assert.strictEqual(state.password_changed, true);
		assert.strictEqual(state.verify_error, null);
		assert.strictEqual(state.verifying, false);
	});

	test('sends the passwords in the body alone', async () => {
		const state = await signed_in_with([]);
		fetch_mock.mockResolvedValueOnce(json_response({ ok: true }));
		await state.change_password('old password', 'a new password');
		const [url, init] = fetch_mock.mock.calls[1]! as [string, RequestInit];
		assert.strictEqual(url, '/api/account/password');
		assert.strictEqual(init.method, 'POST');
		assert.strictEqual(init.credentials, 'include');
		assert.deepEqual(JSON.parse(init.body as string), {
			current_password: 'old password',
			new_password: 'a new password'
		});
	});

	test('a wrong current password is its own kind, and the live session stays', async () => {
		const state = await signed_in_with([]);
		fetch_mock.mockResolvedValueOnce(json_response({ error: 'invalid_credentials' }, 401));
		fetch_mock.mockResolvedValueOnce(json_response({ account: ALICE }));
		assert.strictEqual(await state.change_password('wrong', 'a new password'), false);
		assert.deepEqual(state.verify_error, { kind: 'invalid_current_password' });
		assert.strictEqual(state.verified, true);
		assert.strictEqual(state.password_changed, false);
		assert.strictEqual(state.verifying, false);
	});

	test.each(['invalid_credentials', 'authentication_required'])(
		'a 401 %s for a session that ended signs the tab out',
		async (error) => {
			const state = await signed_in_with([]);
			fetch_mock.mockResolvedValueOnce(json_response({ error }, 401));
			fetch_mock.mockResolvedValueOnce(json_response({ error: 'authentication_required' }, 401));
			assert.strictEqual(await state.change_password('old password', 'a new password'), false);
			assert.strictEqual(state.verified, false);
			assert.strictEqual(state.account, null);
			assert.strictEqual(state.password_changed, false);
			assert.strictEqual(shown(state), 'You need to log in.');
		}
	);

	test('a 401 after another recheck signed the tab out does not blame the password', async () => {
		const state = await signed_in_with([]);
		let release!: (response: Response) => void;
		fetch_mock.mockReturnValueOnce(new Promise<Response>((resolve) => (release = resolve)));
		const change = state.change_password('old password', 'a new password');
		fetch_mock.mockResolvedValueOnce(json_response({ error: 'authentication_required' }, 401));
		assert.strictEqual(await state.recheck_session(), 'invalid');
		release(json_response({ error: 'invalid_credentials' }, 401));
		assert.strictEqual(await change, false);
		assert.strictEqual(shown(state), 'You need to log in.');
	});

	test('a rate limit reads as its wait, and any other failure leaves the tab signed in', async () => {
		const state = await signed_in_with([]);
		fetch_mock.mockResolvedValueOnce(json_response({ retry_after: 120 }, 429));
		assert.strictEqual(await state.change_password('old password', 'a new password'), false);
		assert.strictEqual(shown(state), 'Too many attempts. Try again in 2 minutes.');
		fetch_mock.mockResolvedValueOnce(json_response({ error: 'internal_error' }, 500));
		assert.strictEqual(await state.change_password('old password', 'a new password'), false);
		assert.strictEqual(shown(state), 'Something went wrong.');
		fetch_mock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
		assert.strictEqual(await state.change_password('old password', 'a new password'), false);
		assert.strictEqual(shown(state), 'Connection failed');
		assert.strictEqual(fetch_mock.mock.calls.length, 4, 'no status read');
		assert.strictEqual(state.verified, true);
		assert.deepEqual(state.account, ALICE);
	});

	test('a status read sent before it and landing after it is dropped', async () => {
		const state = await signed_in_with([]);
		let release!: (response: Response) => void;
		fetch_mock.mockReturnValueOnce(new Promise<Response>((resolve) => (release = resolve)));
		const recheck = state.recheck_session();
		fetch_mock.mockResolvedValueOnce(json_response({ ok: true }));
		await state.change_password('old password', 'a new password');
		release(json_response({ account: ALICE }));
		assert.strictEqual(await recheck, 'unknown');
		assert.strictEqual(state.verified, false);
		assert.strictEqual(state.password_changed, true);
	});

	/** An `AuthState` a password change left signed out. */
	const after_change = async (): Promise<AuthState> => {
		const state = await signed_in_with([]);
		fetch_mock.mockResolvedValueOnce(json_response({ ok: true }));
		await state.change_password('old password', 'a new password');
		assert.strictEqual(state.password_changed, true);
		return state;
	};

	test('password_changed lasts through a signed-out read and a refused login', async () => {
		const state = await after_change();
		await apply_status(state, { error: 'authentication_required' }, 401);
		assert.strictEqual(state.password_changed, true);
		fetch_mock.mockResolvedValueOnce(json_response({ error: 'invalid_credentials' }, 401));
		await state.login('alice', 'old password');
		assert.strictEqual(state.password_changed, true);
	});

	test('password_changed ends at a login, a signed-in read, and a logout', async () => {
		const logged_in = await after_change();
		fetch_mock.mockResolvedValueOnce(json_response({ ok: true }));
		fetch_mock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
		await logged_in.login('alice', 'a new password');
		assert.strictEqual(logged_in.password_changed, false);

		const read = await apply_status(await after_change(), { account: ALICE });
		assert.strictEqual(read.password_changed, false);

		const logged_out = await after_change();
		fetch_mock.mockResolvedValueOnce(json_response({ error: 'authentication_required' }, 401));
		await logged_out.logout();
		assert.strictEqual(logged_out.password_changed, false);
	});
});

describe('signup', () => {
	test('success returns true and calls check_session', async () => {
		// signup response
		fetch_mock.mockResolvedValueOnce(json_response({ ok: true }));
		// check_session: status
		fetch_mock.mockResolvedValueOnce(json_response({ account: { id: 'acct-1', username: 'bob' } }));

		const state = new AuthState();
		const result = await state.signup('bob', 'password123', 'bob@example.com');

		assert.strictEqual(result, true);
		assert.strictEqual(state.verified, true);
		assert.strictEqual(state.verify_error, null);
		assert.strictEqual(state.verifying, false);
	});

	test('sends correct request with email', async () => {
		fetch_mock.mockResolvedValueOnce(new Response(null, { status: 403 }));

		const state = new AuthState();
		await state.signup('bob', 'secret', 'bob@example.com');

		assert.strictEqual(fetch_mock.mock.calls[0]![0], '/api/account/signup');
		const opts = fetch_mock.mock.calls[0]![1] as RequestInit;
		assert.strictEqual(opts.method, 'POST');
		assert.strictEqual(opts.credentials, 'include');
		assert.deepEqual(JSON.parse(opts.body as string), {
			username: 'bob',
			password: 'secret',
			email: 'bob@example.com'
		});
	});

	test('sends correct request without email', async () => {
		fetch_mock.mockResolvedValueOnce(new Response(null, { status: 403 }));

		const state = new AuthState();
		await state.signup('bob', 'secret');

		const opts = fetch_mock.mock.calls[0]![1] as RequestInit;
		const body = JSON.parse(opts.body as string);
		assert.ok(!('email' in body));
	});

	test('403 no_matching_invite returns false with no invite message', async () => {
		fetch_mock.mockResolvedValueOnce(json_response({ error: 'no_matching_invite' }, 403));

		const state = new AuthState();
		const result = await state.signup('bob', 'password');

		assert.strictEqual(result, false);
		assert.strictEqual(shown(state), 'No matching invite found for these credentials.');
	});

	test('another 403 stays a response, not a missing invite', async () => {
		fetch_mock.mockResolvedValueOnce(json_response({ error: 'forbidden_origin' }, 403));

		const state = new AuthState();
		const result = await state.signup('bob', 'password');

		assert.strictEqual(result, false);
		assert.deepEqual(state.verify_error, {
			kind: 'response',
			status: 403,
			code: 'forbidden_origin',
			message: null
		});
	});

	test('409 signup_conflict returns false with unified conflict error', async () => {
		fetch_mock.mockResolvedValueOnce(json_response({ error: 'signup_conflict' }, 409));

		const state = new AuthState();
		const result = await state.signup('bob', 'password');

		assert.strictEqual(result, false);
		assert.strictEqual(shown(state), 'Username or email is already in use.');
	});

	test('429 returns false with retry message', async () => {
		fetch_mock.mockResolvedValueOnce(json_response({ retry_after: 180 }, 429));

		const state = new AuthState();
		const result = await state.signup('bob', 'password');

		assert.strictEqual(result, false);
		assert.ok(shown(state)?.includes('3 minutes'));
	});

	test('other error status sets generic error', async () => {
		fetch_mock.mockResolvedValueOnce(new Response(null, { status: 500 }));

		const state = new AuthState();
		const result = await state.signup('bob', 'password');

		assert.strictEqual(result, false);
		assert.strictEqual(shown(state), 'Something went wrong.');
	});

	test('network error keeps the cause for a log', async () => {
		fetch_mock.mockRejectedValueOnce(new TypeError('Offline'));

		const state = new AuthState();
		const result = await state.signup('bob', 'password');

		assert.strictEqual(result, false);
		assert.deepEqual(state.verify_error, { kind: 'connection', message: 'Offline' });
	});
});

describe('global roles', () => {
	test('a global admin grant is admin', async () => {
		const state = await signed_in_with([make_grant('admin', null)]);

		assert.strictEqual(state.is_admin, true);
		assert.strictEqual(state.has_global_role('admin'), true);
		assert.deepEqual([...state.global_roles], ['admin']);
	});

	test('a scoped admin grant is not admin', async () => {
		const state = await signed_in_with([make_grant('admin', SCOPE)]);

		// the grant is live, it just isn't global
		assert.strictEqual(state.active_role_grants.length, 1);
		assert.strictEqual(state.is_admin, false);
		assert.strictEqual(state.has_global_role('admin'), false);
		assert.strictEqual(state.global_roles.size, 0);
	});

	test('global_roles holds the globally held roles and no scoped one', async () => {
		const state = await signed_in_with([
			make_grant('educator', null),
			make_grant('teacher', SCOPE),
			make_grant('admin', SCOPE),
			make_grant('keeper', null)
		]);

		assert.deepEqual([...state.global_roles].sort(), ['educator', 'keeper']);
		assert.strictEqual(state.has_global_role('educator'), true);
		assert.strictEqual(state.has_global_role('teacher'), false);
		assert.strictEqual(state.is_admin, false);
	});

	test('an expired global grant is not held', async () => {
		const state = await signed_in_with([
			make_grant('admin', null, '2000-01-01T00:00:00Z'),
			make_grant('educator', null, '9999-01-01T00:00:00Z')
		]);

		assert.strictEqual(state.is_admin, false);
		assert.deepEqual([...state.global_roles], ['educator']);
	});

	test('a grant with no scope_id field is not read as global', async () => {
		// both backends always send `scope_id`; a payload without it fails closed
		fetch_mock.mockResolvedValueOnce(
			json_response({
				account: { id: 'acct-1', username: 'alice' },
				role_grants: [
					{ id: 'grant-x', role: 'admin', created_at: '2026-01-01T00:00:00Z', expires_at: null }
				]
			})
		);
		const state = new AuthState();
		await state.check_session();

		assert.strictEqual(state.active_role_grants.length, 1);
		assert.strictEqual(state.is_admin, false);
		assert.strictEqual(state.global_roles.size, 0);
	});

	test('nothing is held before a session loads', () => {
		const state = new AuthState();

		assert.strictEqual(state.is_admin, false);
		assert.strictEqual(state.has_global_role('admin'), false);
		assert.strictEqual(state.global_roles.size, 0);
	});

	test('follows role_grants as each read changes them', async () => {
		const state = await signed_in_with([make_grant('admin', SCOPE)]);
		assert.strictEqual(state.is_admin, false);

		await apply_status(state, {
			account: ALICE,
			role_grants: [make_grant('admin', SCOPE), make_grant('admin', null)]
		});
		assert.strictEqual(state.is_admin, true);
		assert.strictEqual(state.has_global_role('admin'), true);

		await apply_status(state, { account: ALICE, role_grants: [make_grant('admin', SCOPE)] });
		assert.strictEqual(state.is_admin, false);
		assert.strictEqual(state.has_global_role('admin'), false);
	});

	test('check_session loads them and logout clears them', async () => {
		fetch_mock.mockResolvedValueOnce(
			json_response({
				account: { id: 'acct-1', username: 'alice' },
				role_grants: [make_grant('admin', null), make_grant('teacher', SCOPE)]
			})
		);
		const state = new AuthState();
		await state.check_session();

		assert.strictEqual(state.is_admin, true);
		assert.deepEqual([...state.global_roles], ['admin']);

		fetch_mock.mockResolvedValueOnce(json_response({ ok: true }));
		await state.logout();

		assert.strictEqual(state.is_admin, false);
		assert.strictEqual(state.global_roles.size, 0);
	});
});
