// @vitest-environment jsdom

/**
 * Tests for `AuthState`'s session reads — `check_session` clearing a lapsed
 * identity and settling `session_checked`, `recheck_session` applying only a
 * definitive answer in one request — and `create_session_recheck`.
 *
 * Mocks `globalThis.fetch`, as `auth_state.svelte.test.ts` does.
 *
 * @module
 */

import { describe, test, assert, vi, beforeEach, afterEach } from 'vitest';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';

import {
	ACCOUNT_STATUS_PATH,
	AuthState,
	create_session_recheck,
	type SessionRecheck
} from '#lib/ui/auth_state.svelte.ts';
import type { RoleGrantSummaryJson } from '#lib/auth/account_schema.ts';
import { expect_logged_error } from '#lib/testing/logged_errors.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';

const json_response = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json' }
	});

const ACCOUNT = { id: 'acct-1', username: 'alice' };
const ACTOR = { id: 'actor-1', name: 'alice' };
const GRANT: RoleGrantSummaryJson = {
	id: 'grant-1' as Uuid,
	role: 'admin',
	scope_kind: null,
	scope_id: null,
	created_at: '2026-01-01T00:00:00Z',
	expires_at: null,
	granted_by: null
};

let fetch_mock: ReturnType<typeof vi.fn>;

beforeEach(() => {
	fetch_mock = vi.fn();
	globalThis.fetch = fetch_mock as typeof fetch;
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

/** An `AuthState` signed in as `ACCOUNT`, an admin. */
const signed_in = async (): Promise<AuthState> => {
	fetch_mock.mockResolvedValueOnce(
		json_response({ account: ACCOUNT, actor: ACTOR, role_grants: [GRANT] })
	);
	const state = new AuthState();
	await state.check_session();
	assert.strictEqual(state.verified, true);
	assert.strictEqual(state.is_admin, true);
	return state;
};

describe('check_session', () => {
	test('session_checked is false until a check settles, then true whatever its outcome', async () => {
		const state = new AuthState();
		assert.strictEqual(state.session_checked, false);
		fetch_mock.mockRejectedValueOnce(new TypeError('Network error'));
		await state.check_session();
		assert.strictEqual(state.session_checked, true);
	});

	test('a 401 after a live session clears the account, actor, and role grants', async () => {
		const state = await signed_in();
		fetch_mock.mockResolvedValueOnce(json_response({ error: 'authentication_required' }, 401));
		await state.check_session();
		assert.strictEqual(state.verified, false);
		assert.strictEqual(state.account, null);
		assert.strictEqual(state.actor, null);
		assert.deepEqual(state.role_grants, []);
		assert.strictEqual(state.is_admin, false);
		assert.strictEqual(state.session_checked, true);
	});

	test('a failed request or another status clears them too', async () => {
		for (const fail of [
			() => fetch_mock.mockRejectedValueOnce(new TypeError('Network error')),
			() => fetch_mock.mockResolvedValueOnce(new Response(null, { status: 503 }))
		]) {
			const state = await signed_in();
			fail();
			await state.check_session();
			assert.strictEqual(state.verified, false);
			assert.strictEqual(state.account, null);
			assert.strictEqual(state.actor, null);
			assert.deepEqual(state.role_grants, []);
		}
	});

	test('a 200 whose body is not a JSON object settles unverified', async () => {
		for (const body of [null, 'alice', 42, [ACCOUNT]]) {
			const state = await signed_in();
			fetch_mock.mockResolvedValueOnce(json_response(body));
			await state.check_session();
			assert.strictEqual(state.verified, false, JSON.stringify(body));
			assert.strictEqual(state.account, null);
			assert.strictEqual(state.session_checked, true);
		}
	});

	test("a login after a lapsed session never reads the previous identity's grants", async () => {
		const state = await signed_in();
		fetch_mock.mockResolvedValueOnce(json_response({ error: 'authentication_required' }, 401));
		await state.check_session();
		// the login succeeds, and its own check is still in flight
		let release!: (response: Response) => void;
		fetch_mock.mockResolvedValueOnce(json_response({ ok: true }));
		fetch_mock.mockReturnValueOnce(new Promise<Response>((resolve) => (release = resolve)));
		const login = state.login('bob', 'password');
		await vi.waitFor(() => assert.strictEqual(fetch_mock.mock.calls.length, 4));
		assert.strictEqual(state.verified, false);
		assert.strictEqual(state.account, null);
		assert.strictEqual(state.is_admin, false);
		release(json_response({ account: { id: 'acct-2', username: 'bob' }, role_grants: [] }));
		assert.strictEqual(await login, true);
		assert.strictEqual(state.verified, true);
		assert.strictEqual(state.account?.id, 'acct-2');
	});

	test('a bootstrap keeps needs_bootstrap until its read applies', async () => {
		const state = new AuthState();
		fetch_mock.mockResolvedValueOnce(json_response({ bootstrap_available: true }, 401));
		await state.check_session();
		assert.strictEqual(state.needs_bootstrap, true);
		const read = Promise.withResolvers<Response>();
		fetch_mock.mockResolvedValueOnce(json_response({ ok: true }));
		fetch_mock.mockReturnValueOnce(read.promise);
		const bootstrap = state.bootstrap('token', 'alice', 'password');
		await vi.waitFor(() => assert.strictEqual(fetch_mock.mock.calls.length, 3));
		assert.strictEqual(state.needs_bootstrap, true);
		assert.strictEqual(state.verified, false);
		assert.strictEqual(state.account, null);
		read.resolve(json_response({ account: ACCOUNT, role_grants: [] }));
		assert.strictEqual(await bootstrap, true);
		assert.strictEqual(state.needs_bootstrap, false);
		assert.strictEqual(state.verified, true);
		assert.deepEqual(state.account, ACCOUNT);
	});

	test('a bootstrap whose read fails still closes needs_bootstrap', async () => {
		const state = new AuthState();
		fetch_mock.mockResolvedValueOnce(json_response({ bootstrap_available: true }, 401));
		await state.check_session();
		fetch_mock.mockResolvedValueOnce(json_response({ ok: true }));
		fetch_mock.mockRejectedValueOnce(new TypeError('Network error'));
		assert.strictEqual(await state.bootstrap('token', 'alice', 'password'), true);
		assert.strictEqual(state.needs_bootstrap, false);
		assert.strictEqual(state.verified, false);
	});
});

describe('verifying', () => {
	test('stays true through a login that a check settles during', async () => {
		const check = Promise.withResolvers<Response>();
		const login = Promise.withResolvers<Response>();
		fetch_mock.mockReturnValueOnce(check.promise).mockReturnValueOnce(login.promise);
		const state = new AuthState();
		const checking = state.check_session();
		const logging_in = state.login('alice', 'wrong password');

		check.resolve(json_response({}, 401));
		await checking;
		assert.strictEqual(state.verifying, true, 'the login is still in flight');

		login.resolve(json_response({ error: 'invalid_credentials' }, 401));
		await logging_in;
		assert.strictEqual(state.verifying, false);
	});

	test('stays true until the last of two checks settles', async () => {
		const first = Promise.withResolvers<Response>();
		const second = Promise.withResolvers<Response>();
		fetch_mock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
		const state = new AuthState();
		const first_check = state.check_session();
		const second_check = state.check_session();

		second.resolve(json_response({}, 401));
		await second_check;
		assert.strictEqual(state.verifying, true, 'the first check is still in flight');

		first.resolve(json_response({}, 401));
		await first_check;
		assert.strictEqual(state.verifying, false);
	});

	test('a check refused inside a derived is not counted as in flight', async () => {
		const state = new AuthState();
		const refused = $derived(state.check_session());
		await assert_rejects(() => refused, /state_unsafe_mutation/);

		fetch_mock.mockResolvedValueOnce(json_response({}, 401));
		await state.check_session();
		assert.strictEqual(state.verifying, false);
	});
});

describe('recheck_session', () => {
	const BOB = { id: 'acct-2', username: 'bob' };
	const BOB_ACTOR = { id: 'actor-2', name: 'bob' };

	test('a 401 signs the tab out at once, with one request', async () => {
		const state = await signed_in();
		fetch_mock.mockResolvedValueOnce(
			json_response({ error: 'authentication_required', bootstrap_available: false }, 401)
		);
		assert.strictEqual(await state.recheck_session(), 'invalid');
		assert.strictEqual(fetch_mock.mock.calls.length, 2);
		assert.strictEqual(state.verified, false);
		assert.strictEqual(state.account, null);
		assert.strictEqual(state.actor, null);
		assert.deepEqual(state.role_grants, []);
		assert.strictEqual(state.is_admin, false);
		assert.strictEqual(state.session_checked, true);
		assert.strictEqual(state.verifying, false);
	});

	test("a 401's bootstrap flag is read as check_session reads it", async () => {
		const state = await signed_in();
		fetch_mock.mockResolvedValueOnce(json_response({ bootstrap_available: true }, 401));
		assert.strictEqual(await state.recheck_session(), 'invalid');
		assert.strictEqual(state.needs_bootstrap, true);
	});

	test("another account's session moves the tab to it, with one request", async () => {
		const state = await signed_in();
		fetch_mock.mockResolvedValueOnce(
			json_response({ account: BOB, actor: BOB_ACTOR, role_grants: [] })
		);
		assert.strictEqual(await state.recheck_session(), 'changed');
		assert.strictEqual(fetch_mock.mock.calls.length, 2);
		assert.strictEqual(state.verified, true);
		assert.deepEqual(state.account, BOB);
		assert.deepEqual(state.actor, BOB_ACTOR);
		assert.deepEqual(state.role_grants, []);
		assert.strictEqual(state.is_admin, false);
	});

	test('changed leaves the state check_session leaves on the same body', async () => {
		const body = { account: BOB, actor: BOB_ACTOR, role_grants: [GRANT] };
		const rechecked = await signed_in();
		fetch_mock.mockResolvedValueOnce(json_response(body));
		await rechecked.recheck_session();
		const checked = new AuthState();
		fetch_mock.mockResolvedValueOnce(json_response(body));
		await checked.check_session();
		for (const key of ['verified', 'account', 'actor', 'role_grants', 'needs_bootstrap'] as const) {
			assert.deepEqual(rechecked[key], checked[key], key);
		}
	});

	test("the tab's own session is valid and refreshes its actor and role grants", async () => {
		const state = await signed_in();
		fetch_mock.mockResolvedValueOnce(
			json_response({ account: ACCOUNT, actor: BOB_ACTOR, role_grants: [] })
		);
		assert.strictEqual(await state.recheck_session(), 'valid');
		assert.strictEqual(fetch_mock.mock.calls.length, 2);
		assert.strictEqual(state.verified, true);
		assert.deepEqual(state.account, ACCOUNT);
		assert.deepEqual(state.actor, BOB_ACTOR);
		assert.deepEqual(state.role_grants, []);
		assert.strictEqual(state.is_admin, false);
	});

	test('anything but a 401 or a named account is unknown and changes nothing', async () => {
		for (const fail of [
			() => fetch_mock.mockResolvedValueOnce(new Response(null, { status: 500 })),
			() => fetch_mock.mockResolvedValueOnce(new Response(null, { status: 403 })),
			() => fetch_mock.mockRejectedValueOnce(new TypeError('Network error')),
			() => fetch_mock.mockResolvedValueOnce(json_response({})),
			() => fetch_mock.mockResolvedValueOnce(json_response({ account: null })),
			() => fetch_mock.mockResolvedValueOnce(new Response('not json', { status: 200 })),
			() => fetch_mock.mockResolvedValueOnce(json_response(null)),
			() => fetch_mock.mockResolvedValueOnce(json_response('alice')),
			() => fetch_mock.mockResolvedValueOnce(json_response([ACCOUNT]))
		]) {
			const state = await signed_in();
			fail();
			assert.strictEqual(await state.recheck_session(), 'unknown');
			assert.strictEqual(state.verified, true);
			assert.deepEqual(state.account, ACCOUNT);
			assert.strictEqual(state.is_admin, true);
		}
	});

	test('with no account signed in, answers unknown without a request', async () => {
		const state = new AuthState();
		assert.strictEqual(await state.recheck_session(), 'unknown');
		assert.strictEqual(fetch_mock.mock.calls.length, 0);
		assert.strictEqual(state.session_checked, false);
	});

	test('an answer read after the signal aborts applies nothing', async () => {
		for (const response of [
			() => json_response({}, 401),
			() => json_response({ account: BOB, role_grants: [] })
		]) {
			const state = await signed_in();
			const controller = new AbortController();
			let release!: (response: Response) => void;
			fetch_mock.mockReturnValueOnce(new Promise<Response>((resolve) => (release = resolve)));
			const recheck = state.recheck_session(controller.signal);
			controller.abort();
			release(response());
			assert.strictEqual(await recheck, 'unknown');
			assert.strictEqual(state.verified, true);
			assert.deepEqual(state.account, ACCOUNT);
		}
	});

	test('an answer landing after the account moved to another applies nothing', async () => {
		const state = await signed_in();
		let release!: (response: Response) => void;
		fetch_mock.mockReturnValueOnce(new Promise<Response>((resolve) => (release = resolve)));
		const recheck = state.recheck_session();
		// a check lands first, moving the tab to Bob
		fetch_mock.mockResolvedValueOnce(json_response({ account: BOB, role_grants: [] }));
		await state.check_session();
		release(json_response({}, 401));
		assert.strictEqual(await recheck, 'unknown');
		assert.strictEqual(state.verified, true);
		assert.deepEqual(state.account, BOB);
	});

	test('a stale 401 landing after a check re-verified the same account is valid and applies nothing', async () => {
		const state = await signed_in();
		let release!: (response: Response) => void;
		fetch_mock.mockReturnValueOnce(new Promise<Response>((resolve) => (release = resolve)));
		const recheck = state.recheck_session();
		// a fresh check re-verifies the same account (a new object, the same id)
		fetch_mock.mockResolvedValueOnce(
			json_response({ account: ACCOUNT, actor: ACTOR, role_grants: [GRANT] })
		);
		await state.check_session();
		const reverified = state.account;
		release(json_response({}, 401));
		assert.strictEqual(await recheck, 'valid');
		assert.strictEqual(state.verified, true);
		assert.strictEqual(state.account, reverified);
		assert.strictEqual(state.is_admin, true);
	});

	test('a stale changed answer landing after a check re-verified the same account applies nothing', async () => {
		const state = await signed_in();
		let release!: (response: Response) => void;
		fetch_mock.mockReturnValueOnce(new Promise<Response>((resolve) => (release = resolve)));
		const recheck = state.recheck_session();
		fetch_mock.mockResolvedValueOnce(json_response({ account: ACCOUNT, role_grants: [] }));
		await state.check_session();
		release(json_response({ account: BOB, role_grants: [] }));
		assert.strictEqual(await recheck, 'valid');
		assert.deepEqual(state.account, ACCOUNT);
	});

	test('a check sent before the recheck, landing while it is out, leaves the newer 401 standing', async () => {
		const state = await signed_in();
		// the check goes out while the session is still live
		let release_check!: (response: Response) => void;
		fetch_mock.mockReturnValueOnce(new Promise<Response>((resolve) => (release_check = resolve)));
		const check = state.check_session();
		// the session is revoked; the recheck goes out after, and the server answers 401
		let release_recheck!: (response: Response) => void;
		fetch_mock.mockReturnValueOnce(new Promise<Response>((resolve) => (release_recheck = resolve)));
		const recheck = state.recheck_session();
		release_check(json_response({ account: ACCOUNT, actor: ACTOR, role_grants: [GRANT] }));
		await check;
		release_recheck(json_response({}, 401));
		assert.strictEqual(await recheck, 'invalid');
		assert.strictEqual(state.verified, false);
		assert.strictEqual(state.account, null);
	});

	test("a check's 200 landing after a newer recheck signed out is dropped", async () => {
		const state = await signed_in();
		let release_check!: (response: Response) => void;
		fetch_mock.mockReturnValueOnce(new Promise<Response>((resolve) => (release_check = resolve)));
		const check = state.check_session();
		fetch_mock.mockResolvedValueOnce(json_response({}, 401));
		assert.strictEqual(await state.recheck_session(), 'invalid');
		release_check(json_response({ account: ACCOUNT, actor: ACTOR, role_grants: [GRANT] }));
		await check;
		assert.strictEqual(state.verified, false);
		assert.strictEqual(state.account, null);
		assert.strictEqual(state.is_admin, false);
		assert.strictEqual(state.session_checked, true);
		assert.strictEqual(state.verifying, false);
	});

	test("a check's 401 landing after a newer valid recheck is dropped", async () => {
		const state = await signed_in();
		let release_check!: (response: Response) => void;
		fetch_mock.mockReturnValueOnce(new Promise<Response>((resolve) => (release_check = resolve)));
		const check = state.check_session();
		fetch_mock.mockResolvedValueOnce(json_response({ account: ACCOUNT }));
		assert.strictEqual(await state.recheck_session(), 'valid');
		release_check(json_response({}, 401));
		await check;
		assert.strictEqual(state.verified, true);
		assert.deepEqual(state.account, ACCOUNT);
	});

	test("a check's 401 sent before a login and landing after it is dropped", async () => {
		const state = new AuthState();
		let release_check!: (response: Response) => void;
		fetch_mock.mockReturnValueOnce(new Promise<Response>((resolve) => (release_check = resolve)));
		const check = state.check_session();
		fetch_mock.mockResolvedValueOnce(json_response({ ok: true }));
		let release_login_check!: (response: Response) => void;
		fetch_mock.mockReturnValueOnce(
			new Promise<Response>((resolve) => (release_login_check = resolve))
		);
		const login = state.login('alice', 'password');
		await vi.waitFor(() => assert.strictEqual(fetch_mock.mock.calls.length, 3));
		// applied, its flag would show
		release_check(json_response({ bootstrap_available: true }, 401));
		await check;
		assert.strictEqual(state.needs_bootstrap, false);
		release_login_check(json_response({ account: ACCOUNT, role_grants: [] }));
		assert.strictEqual(await login, true);
		assert.deepEqual(state.account, ACCOUNT);
	});

	test('a valid recheck keeps its own grants, so an older check it overtakes loses nothing', async () => {
		const state = await signed_in();
		// an older check goes out (a refresh after a role change, say)
		let release_check!: (response: Response) => void;
		fetch_mock.mockReturnValueOnce(new Promise<Response>((resolve) => (release_check = resolve)));
		const check = state.check_session();
		fetch_mock.mockResolvedValueOnce(json_response({ account: ACCOUNT, role_grants: [] }));
		assert.strictEqual(await state.recheck_session(), 'valid');
		release_check(json_response({ account: ACCOUNT, role_grants: [] }));
		await check;
		assert.strictEqual(state.is_admin, false);
		assert.deepEqual(state.role_grants, []);
	});

	for (const name of ['bootstrap', 'signup'] as const) {
		test(`a check's 401 sent before a ${name} and landing after it is dropped`, async () => {
			const state = new AuthState();
			let release_check!: (response: Response) => void;
			fetch_mock.mockReturnValueOnce(new Promise<Response>((resolve) => (release_check = resolve)));
			const check = state.check_session();
			fetch_mock.mockResolvedValueOnce(json_response({ ok: true }));
			let release_follow!: (response: Response) => void;
			fetch_mock.mockReturnValueOnce(
				new Promise<Response>((resolve) => (release_follow = resolve))
			);
			const done =
				name === 'bootstrap'
					? state.bootstrap('token', 'alice', 'password')
					: state.signup('alice', 'password');
			await vi.waitFor(() => assert.strictEqual(fetch_mock.mock.calls.length, 3));
			assert.ok(String(fetch_mock.mock.calls[1]![0]).endsWith(name));
			// applied, its flag would show
			release_check(json_response({ bootstrap_available: true }, 401));
			await check;
			assert.strictEqual(state.needs_bootstrap, false);
			release_follow(json_response({ account: ACCOUNT, role_grants: [] }));
			assert.strictEqual(await done, true);
			assert.deepEqual(state.account, ACCOUNT);
		});
	}

	for (const name of ['login', 'bootstrap', 'signup'] as const) {
		test(`a ${name} over a signed-in tab reads signed out until its read applies`, async () => {
			const state = await signed_in();
			fetch_mock.mockResolvedValueOnce(json_response({ ok: true }));
			let release_check!: (response: Response) => void;
			fetch_mock.mockReturnValueOnce(new Promise<Response>((resolve) => (release_check = resolve)));
			const done =
				name === 'login'
					? state.login('bob', 'password')
					: name === 'bootstrap'
						? state.bootstrap('token', 'bob', 'password')
						: state.signup('bob', 'password');
			await vi.waitFor(() => assert.strictEqual(fetch_mock.mock.calls.length, 3));
			assert.strictEqual(state.verified, false);
			assert.strictEqual(state.account, null);
			assert.strictEqual(state.actor, null);
			assert.deepEqual(state.role_grants, []);
			assert.strictEqual(state.is_admin, false);
			release_check(json_response({ account: BOB, actor: BOB_ACTOR, role_grants: [] }));
			assert.strictEqual(await done, true);
			assert.strictEqual(state.verified, true);
			assert.deepEqual(state.account, BOB);
		});
	}

	for (const name of ['login', 'bootstrap', 'signup'] as const) {
		test(`a ${name} that fails while signed in leaves the identity as it was`, async () => {
			const state = await signed_in();
			const attempt = (): Promise<boolean> =>
				name === 'login'
					? state.login('bob', 'password')
					: name === 'bootstrap'
						? state.bootstrap('token', 'bob', 'password')
						: state.signup('bob', 'password');
			fetch_mock.mockResolvedValueOnce(json_response({ error: 'internal_error' }, 500));
			assert.strictEqual(await attempt(), false);
			fetch_mock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
			assert.strictEqual(await attempt(), false);
			assert.strictEqual(fetch_mock.mock.calls.length, 3);
			assert.strictEqual(state.verified, true);
			assert.deepEqual(state.account, ACCOUNT);
			assert.deepEqual(state.actor, ACTOR);
			assert.deepEqual(state.role_grants, [GRANT]);
		});
	}

	test("a recheck overtaken by a login whose own check hasn't landed is unknown", async () => {
		const state = await signed_in();
		let release_recheck!: (response: Response) => void;
		fetch_mock.mockReturnValueOnce(new Promise<Response>((resolve) => (release_recheck = resolve)));
		const recheck = state.recheck_session();
		// the login's POST lands; its own check is still out
		fetch_mock.mockResolvedValueOnce(json_response({ ok: true }));
		let release_login_check!: (response: Response) => void;
		fetch_mock.mockReturnValueOnce(
			new Promise<Response>((resolve) => (release_login_check = resolve))
		);
		const login = state.login('bob', 'password');
		await vi.waitFor(() => assert.strictEqual(fetch_mock.mock.calls.length, 4));
		assert.strictEqual(state.account, null);
		release_recheck(json_response({ account: ACCOUNT }));
		assert.strictEqual(await recheck, 'unknown');
		assert.strictEqual(state.account, null);
		release_login_check(json_response({ account: BOB, role_grants: [] }));
		assert.strictEqual(await login, true);
		assert.deepEqual(state.account, BOB);
	});

	test('an answer landing after a logout applies nothing', async () => {
		const state = await signed_in();
		let release!: (response: Response) => void;
		fetch_mock.mockReturnValueOnce(new Promise<Response>((resolve) => (release = resolve)));
		const recheck = state.recheck_session();
		fetch_mock.mockResolvedValueOnce(json_response({ ok: true }));
		await state.logout();
		release(json_response({ account: BOB, role_grants: [] }));
		assert.strictEqual(await recheck, 'unknown');
		assert.strictEqual(state.verified, false);
		assert.strictEqual(state.account, null);
	});

	test('reads the status route with credentials and the signal', async () => {
		const state = await signed_in();
		fetch_mock.mockResolvedValueOnce(json_response({ account: ACCOUNT }));
		const controller = new AbortController();
		await state.recheck_session(controller.signal);
		assert.strictEqual(fetch_mock.mock.calls[1]![0], ACCOUNT_STATUS_PATH);
		assert.deepEqual(fetch_mock.mock.calls[1]![1], {
			signal: controller.signal,
			credentials: 'include'
		});
	});
});

describe('create_session_recheck', () => {
	test('valid calls on_valid; invalid, changed, and unknown call nothing', async () => {
		for (const [answer, expected] of [
			['invalid', 0],
			['changed', 0],
			['valid', 1],
			['unknown', 0]
		] as const) {
			let valid = 0;
			const recheck = create_session_recheck({
				recheck: () => Promise.resolve(answer),
				on_valid: () => {
					valid++;
				}
			});
			await recheck();
			assert.strictEqual(valid, expected, answer);
		}
	});

	test('calls while one is in flight share it, and the next call rechecks afresh', async () => {
		let rechecks = 0;
		let release!: (answer: SessionRecheck) => void;
		let valid = 0;
		const recheck = create_session_recheck({
			recheck: () => {
				rechecks++;
				return new Promise<SessionRecheck>((resolve) => (release = resolve));
			},
			on_valid: () => {
				valid++;
			}
		});
		const first = recheck();
		const second = recheck();
		assert.strictEqual(first, second);
		assert.strictEqual(rechecks, 1);
		release('valid');
		await first;
		assert.strictEqual(valid, 1);
		const third = recheck();
		assert.notStrictEqual(third, first);
		assert.strictEqual(rechecks, 2);
		release('unknown');
		await third;
	});

	test('a recheck past the bound reads unknown and aborts, so the next call rechecks again', async () => {
		vi.useFakeTimers();
		let signal: AbortSignal | undefined;
		let rechecks = 0;
		let valid = 0;
		const recheck = create_session_recheck({
			recheck: (s) => {
				rechecks++;
				signal = s;
				return new Promise<SessionRecheck>(() => {});
			},
			on_valid: () => {
				valid++;
			},
			timeout_ms: 1000
		});
		const pending = recheck();
		await vi.advanceTimersByTimeAsync(1000);
		await pending;
		assert.strictEqual(signal?.aborted, true);
		assert.strictEqual(valid, 0);
		void recheck();
		assert.strictEqual(rechecks, 2);
	});

	test('a bound past the longest timer delay still waits for the recheck', async () => {
		vi.useFakeTimers();
		const answer = Promise.withResolvers<SessionRecheck>();
		let signal: AbortSignal | undefined;
		let valid = 0;
		const recheck = create_session_recheck({
			recheck: (s) => {
				signal = s;
				return answer.promise;
			},
			on_valid: () => {
				valid++;
			},
			timeout_ms: Infinity
		});
		const pending = recheck();
		await vi.advanceTimersByTimeAsync(1000);
		assert.strictEqual(signal?.aborted, false);
		answer.resolve('valid');
		await pending;
		assert.strictEqual(valid, 1);
	});

	test('a throwing handler is logged, never rejected', async () => {
		expect_logged_error('[session_recheck] recheck failed');
		const recheck = create_session_recheck({
			recheck: () => Promise.resolve('valid'),
			on_valid: () => {
				throw new Error('boom');
			}
		});
		await recheck();
	});

	test('over AuthState, a definitive answer has moved the state when the recheck resolves', async () => {
		const state = await signed_in();
		fetch_mock.mockResolvedValueOnce(json_response({}, 401));
		const recheck = create_session_recheck({ recheck: (signal) => state.recheck_session(signal) });
		await recheck();
		assert.strictEqual(state.verified, false);
		assert.strictEqual(state.account, null);
		assert.strictEqual(fetch_mock.mock.calls.length, 2);
	});

	test('over AuthState, an answer landing past the bound applies nothing', async () => {
		vi.useFakeTimers();
		const state = await signed_in();
		let release!: (response: Response) => void;
		fetch_mock.mockReturnValueOnce(new Promise<Response>((resolve) => (release = resolve)));
		let valid = 0;
		const recheck = create_session_recheck({
			recheck: (signal) => state.recheck_session(signal),
			on_valid: () => {
				valid++;
			},
			timeout_ms: 1000
		});
		const pending = recheck();
		await vi.advanceTimersByTimeAsync(1000);
		await pending;
		release(json_response({}, 401));
		await vi.advanceTimersByTimeAsync(0);
		assert.strictEqual(state.verified, true);
		assert.deepEqual(state.account, ACCOUNT);
		assert.strictEqual(valid, 0);
	});
});
