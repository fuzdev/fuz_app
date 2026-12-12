// @vitest-environment jsdom

/**
 * Tests for `AuthState`'s session reads — `check_session` clearing a lapsed
 * identity and settling `session_checked`, `probe_session` telling a 401
 * apart from everything else — and `create_session_recheck`.
 *
 * Mocks `globalThis.fetch`, as `auth_state.svelte.test.ts` does.
 *
 * @module
 */

import { describe, test, assert, vi, beforeEach, afterEach } from 'vitest';

import {
	ACCOUNT_STATUS_PATH,
	AuthState,
	create_session_recheck,
	type SessionProbe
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

	test("a login after a lapsed session never reads the previous identity's grants", async () => {
		const state = await signed_in();
		fetch_mock.mockResolvedValueOnce(json_response({ error: 'authentication_required' }, 401));
		await state.check_session();
		// the login succeeds, and its own check is still in flight when it sets `verified`
		let release!: (response: Response) => void;
		fetch_mock.mockResolvedValueOnce(json_response({ ok: true }));
		fetch_mock.mockReturnValueOnce(new Promise<Response>((resolve) => (release = resolve)));
		const login = state.login('bob', 'password');
		await vi.waitFor(() => assert.strictEqual(fetch_mock.mock.calls.length, 4));
		assert.strictEqual(state.verified, true);
		assert.strictEqual(state.account, null);
		assert.strictEqual(state.is_admin, false);
		release(json_response({ account: { id: 'acct-2', username: 'bob' }, role_grants: [] }));
		assert.strictEqual(await login, true);
		assert.strictEqual(state.account?.id, 'acct-2');
	});
});

describe('probe_session', () => {
	const probe = async (response: Response | Error, expected?: string): Promise<SessionProbe> => {
		if (response instanceof Error) fetch_mock.mockRejectedValueOnce(response);
		else fetch_mock.mockResolvedValueOnce(response);
		return new AuthState().probe_session(expected);
	};

	test('only a 401 is invalid', async () => {
		assert.strictEqual(await probe(json_response({}, 401), 'acct-1'), 'invalid');
		assert.strictEqual(await probe(new Response(null, { status: 500 }), 'acct-1'), 'unknown');
		assert.strictEqual(await probe(new Response(null, { status: 403 }), 'acct-1'), 'unknown');
		assert.strictEqual(await probe(new TypeError('Network error'), 'acct-1'), 'unknown');
	});

	test('a live session is valid for its account, changed for another', async () => {
		assert.strictEqual(await probe(json_response({ account: ACCOUNT }), 'acct-1'), 'valid');
		assert.strictEqual(await probe(json_response({ account: ACCOUNT }), 'acct-2'), 'changed');
	});

	test('with no account asked about, any live session is valid', async () => {
		assert.strictEqual(await probe(json_response({ account: ACCOUNT })), 'valid');
	});

	test('a body naming no account says nothing', async () => {
		assert.strictEqual(await probe(json_response({}), 'acct-1'), 'unknown');
		assert.strictEqual(await probe(json_response({ account: null }), 'acct-1'), 'unknown');
		assert.strictEqual(await probe(new Response('not json', { status: 200 }), 'acct-1'), 'unknown');
	});

	test('changes nothing on the state', async () => {
		const state = await signed_in();
		fetch_mock.mockResolvedValueOnce(json_response({}, 401));
		assert.strictEqual(await state.probe_session('acct-1'), 'invalid');
		assert.strictEqual(state.verified, true);
		assert.deepEqual(state.account, ACCOUNT);
	});

	test('reads the status route with credentials and the signal', async () => {
		fetch_mock.mockResolvedValueOnce(json_response({ account: ACCOUNT }));
		const controller = new AbortController();
		await new AuthState().probe_session('acct-1', controller.signal);
		assert.strictEqual(fetch_mock.mock.calls[0]![0], ACCOUNT_STATUS_PATH);
		assert.deepEqual(fetch_mock.mock.calls[0]![1], {
			signal: controller.signal,
			credentials: 'include'
		});
	});
});

describe('create_session_recheck', () => {
	const counters = () => {
		const calls = { invalid: 0, valid: 0 };
		return {
			calls,
			on_invalid: () => {
				calls.invalid++;
			},
			on_valid: () => {
				calls.valid++;
			}
		};
	};

	test('invalid and changed call on_invalid, valid on_valid, unknown nothing', async () => {
		for (const [answer, expected] of [
			['invalid', { invalid: 1, valid: 0 }],
			['changed', { invalid: 1, valid: 0 }],
			['valid', { invalid: 0, valid: 1 }],
			['unknown', { invalid: 0, valid: 0 }]
		] as const) {
			const { calls, on_invalid, on_valid } = counters();
			const recheck = create_session_recheck({
				probe: () => Promise.resolve(answer),
				on_invalid,
				on_valid
			});
			await recheck();
			assert.deepEqual(calls, expected, answer);
		}
	});

	test('calls while one is in flight share it, and the next call probes afresh', async () => {
		let probes = 0;
		let release!: (answer: SessionProbe) => void;
		const { calls, on_invalid } = counters();
		const recheck = create_session_recheck({
			probe: () => {
				probes++;
				return new Promise<SessionProbe>((resolve) => (release = resolve));
			},
			on_invalid
		});
		const first = recheck();
		const second = recheck();
		assert.strictEqual(first, second);
		assert.strictEqual(probes, 1);
		release('invalid');
		await first;
		assert.strictEqual(calls.invalid, 1);
		const third = recheck();
		assert.notStrictEqual(third, first);
		assert.strictEqual(probes, 2);
		release('unknown');
		await third;
	});

	test('a probe past the bound reads unknown and aborts, so the next call probes again', async () => {
		vi.useFakeTimers();
		let signal: AbortSignal | undefined;
		let probes = 0;
		const { calls, on_invalid, on_valid } = counters();
		const recheck = create_session_recheck({
			probe: (s) => {
				probes++;
				signal = s;
				return new Promise<SessionProbe>(() => {});
			},
			on_invalid,
			on_valid,
			timeout_ms: 1000
		});
		const pending = recheck();
		await vi.advanceTimersByTimeAsync(1000);
		await pending;
		assert.strictEqual(signal?.aborted, true);
		assert.deepEqual(calls, { invalid: 0, valid: 0 });
		void recheck();
		assert.strictEqual(probes, 2);
	});

	test('a throwing handler is logged, never rejected', async () => {
		expect_logged_error('[session_recheck] recheck failed');
		const recheck = create_session_recheck({
			probe: () => Promise.resolve('invalid'),
			on_invalid: () => {
				throw new Error('boom');
			}
		});
		await recheck();
	});
});
