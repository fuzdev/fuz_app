// @vitest-environment jsdom

/**
 * Tests for `bind_session_socket` under Svelte's client runtime — when it opens,
 * closes, rechecks and reopens, over a fake socket and a fake auth state, then
 * over a real `FrontendWebsocketClient` on mock sockets.
 *
 * @module
 */

import { describe, test, assert, vi, beforeEach, afterEach } from 'vitest';
import { flushSync, untrack } from 'svelte';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';

import {
	DEFAULT_BACKOFF_FACTOR,
	DEFAULT_RECONNECT_DELAY,
	DEFAULT_RECONNECT_DELAY_MAX,
	FrontendWebsocketClient
} from '#lib/actions/socket.svelte.ts';
import {
	WS_CLOSE_CONNECTION_LIMIT,
	WS_CLOSE_PERMISSION_REVOKED,
	WS_CLOSE_SESSION_REVOKED
} from '#lib/actions/transports.ts';
import type { SessionAccount } from '#lib/auth/account_schema.ts';
import { expect_logged_error } from '#lib/testing/logged_errors.ts';
import { install_mock_websocket, type MockWebSocketInstall } from '#lib/testing/mock_websocket.ts';
import { SESSION_RECHECK_TIMEOUT_MS, type SessionRecheck } from '#lib/ui/auth_state.svelte.ts';
import {
	bind_session_socket,
	SESSION_SOCKET_RECHECK_RECONNECT_COUNT,
	SESSION_SOCKET_REOPEN_WINDOW_MS
} from '#lib/ui/session_socket.svelte.ts';

import { create_fake_timers, settle } from '../fake_timers.ts';

// vitest resolves the server builds, whose effects never run — load the client builds
vi.mock('svelte', async () =>
	(await import('./svelte_client_test_helpers.ts')).import_svelte_client('.')
);
vi.mock('esm-env', () => ({ BROWSER: true, DEV: true, NODE: true }));

/** A new object each call, as each status read makes. */
const to_account = (id: string): SessionAccount => ({ id, username: id }) as SessionAccount;

const ADA = 'acct-ada';
const BEA = 'acct-bea';

/** The state the binding reads, and a log of the calls it makes. */
class FakeSocket {
	revoked: boolean = $state.raw(false);
	reconnect_count: number = $state.raw(0);
	last_close_code: number | null = $state.raw(null);
	last_close_time: number | null = $state.raw(null);
	readonly calls: Array<'connect' | 'disconnect'> = [];

	connect(): void {
		this.calls.push('connect');
		// as `FrontendWebsocketClient.connect` does
		this.revoked = false;
	}

	disconnect(): void {
		this.calls.push('disconnect');
		this.reconnect_count = 0;
	}

	#close(code: number): void {
		this.last_close_code = code;
		this.last_close_time = (this.last_close_time ?? 0) + 1;
	}

	/** The server closes the socket as revoked. */
	revoke(): void {
		this.#close(WS_CLOSE_SESSION_REVOKED);
		this.revoked = true;
		this.reconnect_count = 0;
		flushSync();
	}

	/** The server closes the socket for a lost role. */
	lose_role(): void {
		this.#close(WS_CLOSE_PERMISSION_REVOKED);
		this.reconnect_count = 0;
		flushSync();
	}

	/** The socket closes, or a reconnect fails. */
	fail(): void {
		this.#close(1006);
		this.reconnect_count++;
		flushSync();
	}
}

class FakeAuth {
	account: SessionAccount | null = $state.raw(null);
	is_admin: boolean = $state.raw(false);
	/** The rechecks asked for, oldest first, each waiting for the test's answer. */
	readonly rechecks: Array<{
		account_id: string | undefined;
		answer: (answer: SessionRecheck) => Promise<void>;
		fail: (error: Error) => Promise<void>;
	}> = [];

	sign_in(id: string | null): void {
		this.account = id === null ? null : to_account(id);
		flushSync();
	}

	recheck_session(_signal?: AbortSignal): Promise<SessionRecheck> {
		const { promise, resolve, reject } = Promise.withResolvers<SessionRecheck>();
		this.rechecks.push({
			account_id: this.account?.id,
			answer: async (answer) => {
				// a definitive answer is applied in the read that brings it
				if (answer === 'valid') this.account = to_account(this.account!.id);
				else if (answer === 'invalid') this.account = null;
				else if (answer === 'changed') this.account = to_account(BEA);
				resolve(answer);
				await settle();
				flushSync();
			},
			fail: async (error) => {
				reject(error);
				await settle();
				flushSync();
			}
		});
		return promise;
	}
}

let stops: Array<() => void> = [];

/** Run `body` in an effect root, stopped after the test or by the function returned. */
const in_root = (body: () => void): (() => void) => {
	const stop = $effect.root(body);
	flushSync();
	stops.push(stop);
	return stop;
};

const setup = () => {
	const auth = new FakeAuth();
	const socket = new FakeSocket();
	const timers = create_fake_timers();
	const clock = { now: 0 };
	const options = {
		now: () => clock.now,
		set_timeout: timers.set_timeout,
		clear_timeout: timers.clear_timeout
	};
	const stop = in_root(() => bind_session_socket(auth, socket, options));
	return { auth, socket, timers, clock, options, stop };
};

/** A binding with Ada signed in, its log cleared of the first connect. */
const setup_signed_in = () => {
	const s = setup();
	s.auth.sign_in(ADA);
	assert.deepEqual(s.socket.calls, ['disconnect', 'connect']);
	s.socket.calls.length = 0;
	return s;
};

afterEach(() => {
	for (const stop of stops) stop();
	stops = [];
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe('the account', () => {
	test('connects once an account is signed in, not before', () => {
		const { auth, socket } = setup();
		assert.deepEqual(socket.calls, []);
		auth.sign_in(ADA);
		assert.deepEqual(socket.calls, ['disconnect', 'connect']);
	});

	test('the same account read again leaves the socket alone', () => {
		const { auth, socket } = setup_signed_in();
		auth.sign_in(ADA);
		assert.deepEqual(socket.calls, []);
	});

	test('disconnects on sign-out, and connects on the next sign-in', () => {
		const { auth, socket } = setup_signed_in();
		auth.sign_in(null);
		assert.deepEqual(socket.calls, ['disconnect']);
		auth.sign_in(ADA);
		assert.deepEqual(socket.calls, ['disconnect', 'disconnect', 'connect']);
	});

	test('another account closes the socket and opens it again', () => {
		const { auth, socket } = setup_signed_in();
		auth.sign_in(BEA);
		assert.deepEqual(socket.calls, ['disconnect', 'disconnect', 'connect']);
	});

	test('disconnects when the effect that owns it is destroyed', () => {
		const { auth, socket, stop } = setup_signed_in();
		stop();
		assert.deepEqual(socket.calls, ['disconnect']);
		auth.sign_in(BEA);
		assert.deepEqual(socket.calls, ['disconnect']);
	});

	test('called inside an effect, it follows a gate of the app', () => {
		const { options } = setup();
		const auth = new FakeAuth();
		const socket = new FakeSocket();
		in_root(() => {
			$effect(() => {
				if (auth.is_admin) bind_session_socket(auth, socket, options);
			});
		});
		auth.sign_in(ADA);
		assert.deepEqual(socket.calls, []);
		auth.is_admin = true;
		flushSync();
		assert.deepEqual(socket.calls, ['disconnect', 'connect']);
		socket.calls.length = 0;
		auth.sign_in(ADA);
		assert.deepEqual(socket.calls, [], 'only the gate reruns the outer effect');
		auth.is_admin = false;
		flushSync();
		assert.deepEqual(socket.calls, ['disconnect']);
	});
});

describe('a revoked socket', () => {
	for (const answer of ['valid', 'unknown'] as const) {
		test(`reopens at once when the recheck answers ${answer}`, async () => {
			const { auth, socket, timers } = setup_signed_in();
			socket.revoke();
			assert.strictEqual(auth.rechecks.length, 1);
			assert.deepEqual(socket.calls, [], 'nothing reopens before the answer');
			await auth.rechecks[0]!.answer(answer);
			assert.deepEqual(socket.calls, ['connect']);
			assert.deepEqual(timers.pending(), []);
			assert.strictEqual(auth.rechecks.length, 1);
		});
	}

	test('reopens when the recheck throws', async () => {
		expect_logged_error('[session_recheck] recheck failed');
		const { auth, socket } = setup_signed_in();
		socket.revoke();
		await auth.rechecks[0]!.fail(new Error('boom'));
		assert.deepEqual(socket.calls, ['connect']);
	});

	test('reopens when the recheck never answers', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const { socket } = setup_signed_in();
		socket.revoke();
		await vi.advanceTimersByTimeAsync(SESSION_RECHECK_TIMEOUT_MS - 1);
		assert.deepEqual(socket.calls, []);
		await vi.advanceTimersByTimeAsync(1);
		assert.deepEqual(socket.calls, ['connect']);
	});

	test('closes and stays closed when the session is gone', async () => {
		const { auth, socket } = setup_signed_in();
		socket.revoke();
		await auth.rechecks[0]!.answer('invalid');
		assert.deepEqual(socket.calls, ['disconnect']);
	});

	test('opens once, for the other account, when the session is now that one', async () => {
		const { auth, socket } = setup_signed_in();
		socket.revoke();
		await auth.rechecks[0]!.answer('changed');
		assert.deepEqual(socket.calls, ['disconnect', 'disconnect', 'connect']);
	});

	test('stays closed when its owner is destroyed before the answer', async () => {
		const { auth, socket, stop } = setup_signed_in();
		socket.revoke();
		stop();
		await auth.rechecks[0]!.answer('valid');
		assert.deepEqual(socket.calls, ['disconnect']);
	});

	test("an account's revocation is asked about on its own, whatever is still out for the last one", async () => {
		const { auth, socket } = setup_signed_in();
		socket.revoke();
		auth.sign_in(BEA);
		assert.deepEqual(socket.calls, ['disconnect', 'disconnect', 'connect']);
		socket.calls.length = 0;
		socket.revoke();
		assert.deepEqual(
			auth.rechecks.map((r) => r.account_id),
			[ADA, BEA]
		);
		await auth.rechecks[0]!.answer('unknown');
		assert.deepEqual(socket.calls, [], "Ada's answer opens nothing");
		await auth.rechecks[1]!.answer('valid');
		assert.deepEqual(socket.calls, ['connect']);
	});
});

describe('a socket whose reconnects keep failing', () => {
	test('is asked about from the second failure, once more on each further one', async () => {
		const { auth, socket } = setup_signed_in();
		assert.strictEqual(SESSION_SOCKET_RECHECK_RECONNECT_COUNT, 2);
		socket.fail();
		assert.strictEqual(auth.rechecks.length, 0);
		socket.fail();
		assert.strictEqual(auth.rechecks.length, 1);
		await auth.rechecks[0]!.answer('unknown');
		socket.fail();
		assert.strictEqual(auth.rechecks.length, 2);
	});

	for (const answer of ['valid', 'unknown'] as const) {
		test(`keeps its own backoff when the recheck answers ${answer}`, async () => {
			const { auth, socket, timers } = setup_signed_in();
			socket.fail();
			socket.fail();
			await auth.rechecks[0]!.answer(answer);
			assert.deepEqual(socket.calls, []);
			assert.deepEqual(timers.pending(), []);
		});
	}

	test('closes when the session is gone', async () => {
		const { auth, socket } = setup_signed_in();
		socket.fail();
		socket.fail();
		await auth.rechecks[0]!.answer('invalid');
		assert.deepEqual(socket.calls, ['disconnect']);
	});

	test('one revoked while the recheck is out shares it, and reopens once', async () => {
		const { auth, socket, timers } = setup_signed_in();
		socket.fail();
		socket.fail();
		socket.revoke();
		assert.strictEqual(auth.rechecks.length, 1);
		await auth.rechecks[0]!.answer('valid');
		assert.deepEqual(socket.calls, ['connect']);
		assert.deepEqual(timers.pending(), []);
	});
});

describe('a socket closed for a lost role', () => {
	for (const answer of ['valid', 'unknown'] as const) {
		test(`rechecks the session and does not reopen when the answer is ${answer}`, async () => {
			const { auth, socket, timers } = setup_signed_in();
			socket.lose_role();
			assert.strictEqual(auth.rechecks.length, 1);
			await auth.rechecks[0]!.answer(answer);
			assert.deepEqual(socket.calls, []);
			assert.deepEqual(timers.pending(), []);
			assert.strictEqual(auth.rechecks.length, 1);
		});
	}

	test('a second lost-role close rechecks again', async () => {
		const { auth, socket } = setup_signed_in();
		socket.lose_role();
		await auth.rechecks[0]!.answer('valid');
		// the app's own `connect()`, which the server refuses for the role again
		socket.connect();
		socket.lose_role();
		assert.strictEqual(auth.rechecks.length, 2);
	});

	test('one from before the sign-in is not asked about', () => {
		const { auth, socket } = setup_signed_in();
		socket.lose_role();
		assert.strictEqual(auth.rechecks.length, 1);
		auth.sign_in(BEA);
		assert.strictEqual(auth.rechecks.length, 1);
		socket.lose_role();
		assert.strictEqual(auth.rechecks.length, 2);
	});
});

describe('the backoff', () => {
	/** Revoke the socket and have the recheck find the session live. */
	const revoke_live = async ({ auth, socket }: ReturnType<typeof setup>): Promise<void> => {
		socket.revoke();
		await auth.rechecks.at(-1)!.answer('valid');
	};

	test('a socket revoked again soon after a reopen waits longer each time', async () => {
		const s = setup_signed_in();
		await revoke_live(s);
		assert.deepEqual(s.socket.calls, ['connect'], 'the first reopen is at once');

		let delay = DEFAULT_RECONNECT_DELAY;
		for (let i = 0; i < 8; i++) {
			s.socket.calls.length = 0;
			s.clock.now += SESSION_SOCKET_REOPEN_WINDOW_MS - 1;
			await revoke_live(s);
			assert.deepEqual(s.socket.calls, []);
			assert.deepEqual(s.timers.pending(), [Math.round(delay)]);
			s.timers.fire_all();
			assert.deepEqual(s.socket.calls, ['connect']);
			delay = Math.min(DEFAULT_RECONNECT_DELAY_MAX, delay * DEFAULT_BACKOFF_FACTOR);
		}
		assert.strictEqual(delay, DEFAULT_RECONNECT_DELAY_MAX, 'the last waits were capped');
	});

	test('a revoke past the window reopens at once, and the backoff starts over', async () => {
		const s = setup_signed_in();
		await revoke_live(s);
		await revoke_live(s);
		s.timers.fire_all();
		s.socket.calls.length = 0;
		s.clock.now += SESSION_SOCKET_REOPEN_WINDOW_MS;
		await revoke_live(s);
		assert.deepEqual(s.socket.calls, ['connect']);
		assert.deepEqual(s.timers.pending(), []);
		await revoke_live(s);
		assert.deepEqual(s.timers.pending(), [DEFAULT_RECONNECT_DELAY]);
	});

	test('two doubts sharing a recheck count as one revocation', async () => {
		const s = setup_signed_in();
		await revoke_live(s);
		s.socket.fail();
		s.socket.fail();
		await revoke_live(s);
		assert.deepEqual(s.timers.pending(), [DEFAULT_RECONNECT_DELAY]);
	});

	test('a waiting reopen goes with the account', async () => {
		const s = setup_signed_in();
		await revoke_live(s);
		await revoke_live(s);
		assert.strictEqual(s.timers.pending().length, 1);
		s.auth.sign_in(null);
		assert.deepEqual(s.timers.pending(), []);
	});

	test("a waiting reopen leaves a socket the app's own connect() opened alone", async () => {
		const s = setup_signed_in();
		await revoke_live(s);
		await revoke_live(s);
		s.socket.connect();
		flushSync();
		s.socket.calls.length = 0;
		s.timers.fire_all();
		assert.deepEqual(s.socket.calls, []);
	});
});

describe('over FrontendWebsocketClient', () => {
	let sockets: MockWebSocketInstall;

	beforeEach(() => {
		sockets = install_mock_websocket();
	});

	afterEach(() => {
		sockets.restore();
	});

	const setup_client_signed_out = () => {
		const auth = new FakeAuth();
		const client = new FrontendWebsocketClient('ws://localhost:1234/ws');
		in_root(() => bind_session_socket(auth, client));
		return { auth, client };
	};

	const setup_client = () => {
		const s = setup_client_signed_out();
		s.auth.sign_in(ADA);
		assert.strictEqual(sockets.instances.length, 1);
		return s;
	};

	test('a client revoked with its session live reopens on a new socket', async () => {
		const { auth, client } = setup_client();
		sockets.last().fire_open();
		sockets.last().fire_close(WS_CLOSE_SESSION_REVOKED);
		flushSync();
		assert.strictEqual(client.revoked, true);
		await auth.rechecks[0]!.answer('valid');
		assert.strictEqual(sockets.instances.length, 2);
		sockets.last().fire_open();
		assert.strictEqual(client.connected, true);
	});

	test('a client revoked by a sign-out opens for the next sign-in', async () => {
		const { auth, client } = setup_client();
		sockets.last().fire_open();
		sockets.last().fire_close(WS_CLOSE_SESSION_REVOKED);
		flushSync();
		await auth.rechecks[0]!.answer('invalid');
		assert.strictEqual(sockets.instances.length, 1);
		auth.sign_in(ADA);
		assert.strictEqual(sockets.instances.length, 2);
		assert.strictEqual(client.revoked, false);
	});

	test('a request queued before an account change is not sent after it', async () => {
		const { auth, client } = setup_client();
		const queued = client.request('echo', {});
		const rejection = assert_rejects(() => queued, /client disconnected/);
		auth.sign_in(BEA);
		assert.strictEqual(sockets.instances.length, 2);
		sockets.last().fire_open();
		assert.deepEqual(sockets.last().sent, []);
		await rejection;
	});

	test('a request made before the first sign-in is rejected at it, not sent', async () => {
		const { auth, client } = setup_client_signed_out();
		const queued = client.request('echo', {});
		const rejection = assert_rejects(() => queued, /client disconnected/);
		auth.sign_in(ADA);
		assert.strictEqual(sockets.instances.length, 1);
		sockets.last().fire_open();
		assert.deepEqual(sockets.last().sent, []);
		await rejection;
	});

	test('a request made after a sign-out is rejected at the next sign-in, not sent', async () => {
		const { auth, client } = setup_client();
		sockets.last().fire_open();
		auth.sign_in(null);
		const queued = client.request('echo', {});
		const rejection = assert_rejects(() => queued, /client disconnected/);
		auth.sign_in(BEA);
		assert.strictEqual(sockets.instances.length, 2);
		sockets.last().fire_open();
		assert.deepEqual(sockets.last().sent, []);
		await rejection;
	});

	test('a client closed for the connection limit is left closed', () => {
		const { auth, client } = setup_client();
		sockets.last().fire_open();
		sockets.last().fire_close(WS_CLOSE_CONNECTION_LIMIT);
		flushSync();
		assert.strictEqual(client.superseded, true);
		assert.strictEqual(auth.rechecks.length, 0);
		assert.strictEqual(sockets.instances.length, 1);
	});

	test('a client closed for a lost role rechecks the session and is left closed', async () => {
		const { auth, client } = setup_client();
		sockets.last().fire_open();
		sockets.last().fire_close(WS_CLOSE_PERMISSION_REVOKED);
		flushSync();
		assert.strictEqual(auth.rechecks.length, 1);
		await auth.rechecks[0]!.answer('valid');
		assert.strictEqual(client.status, 'closed');
		assert.strictEqual(auth.rechecks.length, 1);
		assert.strictEqual(sockets.instances.length, 1);
	});

	/** A signed-in client on fake timers whose socket closed twice, never having opened. */
	const setup_client_failing = async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const s = setup_client();
		sockets.last().fire_close(1006);
		flushSync();
		assert.strictEqual(s.auth.rechecks.length, 0);
		await vi.advanceTimersByTimeAsync(DEFAULT_RECONNECT_DELAY);
		assert.strictEqual(sockets.instances.length, 2);
		sockets.last().fire_close(1006);
		flushSync();
		assert.strictEqual(s.client.reconnect_count, SESSION_SOCKET_RECHECK_RECONNECT_COUNT);
		assert.strictEqual(s.auth.rechecks.length, 1);
		return s;
	};

	test('a client whose reconnects keep failing opens no more once the session is gone', async () => {
		const { auth, client } = await setup_client_failing();
		await auth.rechecks[0]!.answer('invalid');
		await vi.advanceTimersByTimeAsync(DEFAULT_RECONNECT_DELAY_MAX);
		assert.strictEqual(sockets.instances.length, 2);
		assert.strictEqual(client.reconnect_count, 0);
		assert.strictEqual(auth.rechecks.length, 1);
	});

	test('a client whose reconnects keep failing keeps its own backoff while the session is live', async () => {
		const { auth, client } = await setup_client_failing();
		await auth.rechecks[0]!.answer('valid');
		assert.strictEqual(client.status, 'reconnecting');
		const delay = DEFAULT_RECONNECT_DELAY * DEFAULT_BACKOFF_FACTOR;
		await vi.advanceTimersByTimeAsync(delay - 1);
		assert.strictEqual(sockets.instances.length, 2, 'the recheck opens nothing');
		await vi.advanceTimersByTimeAsync(1);
		assert.strictEqual(sockets.instances.length, 3);
		assert.strictEqual(auth.rechecks.length, 1);
		sockets.last().fire_open();
		assert.strictEqual(client.connected, true);
	});

	/** The methods of the frames sent on the nth socket constructed. */
	const sent_methods = (index: number): Array<string> =>
		sockets.instances[index]!.sent.map((frame) => JSON.parse(frame).method);

	/** An effect of a page, which requests for each account that signs in. */
	const load_for_account = (auth: FakeAuth, client: FrontendWebsocketClient): void => {
		$effect(() => {
			if (!auth.account) return;
			// `request` reads the client's state, which would rerun the effect
			untrack(() => void client.request('load', {}).catch(() => {}));
		});
	};

	test("a page effect's request on an account change goes out on the new account's socket", () => {
		const auth = new FakeAuth();
		const client = new FrontendWebsocketClient('ws://localhost:1234/ws');
		in_root(() => {
			// first, as the effects of a page run before those of its layout
			load_for_account(auth, client);
			bind_session_socket(auth, client);
		});
		auth.sign_in(ADA);
		sockets.last().fire_open();
		flushSync();
		assert.deepEqual(sent_methods(0), ['load']);
		auth.sign_in(BEA);
		assert.deepEqual(sent_methods(0), ['load'], "Bea's request isn't sent as Ada");
		assert.strictEqual(sockets.instances.length, 2);
		sockets.last().fire_open();
		flushSync();
		assert.deepEqual(sent_methods(1), ['load']);
	});

	test("behind a gate, a page effect's request at sign-in is sent once the socket opens", () => {
		const auth = new FakeAuth();
		auth.is_admin = true;
		const client = new FrontendWebsocketClient('ws://localhost:1234/ws');
		in_root(() => {
			load_for_account(auth, client);
			$effect.pre(() => {
				// the account too, since `AuthState.is_admin` changes with it
				if (auth.account && auth.is_admin) bind_session_socket(auth, client);
			});
		});
		auth.sign_in(ADA);
		sockets.last().fire_open();
		flushSync();
		assert.deepEqual(sent_methods(0), ['load']);
	});

	test("behind a gate that stays open, an account change drops the last account's socket first", () => {
		const auth = new FakeAuth();
		auth.is_admin = true;
		const client = new FrontendWebsocketClient('ws://localhost:1234/ws');
		in_root(() => {
			load_for_account(auth, client);
			$effect.pre(() => {
				if (auth.is_admin) bind_session_socket(auth, client);
			});
		});
		auth.sign_in(ADA);
		sockets.last().fire_open();
		flushSync();
		assert.deepEqual(sent_methods(0), ['load']);
		auth.sign_in(BEA);
		assert.deepEqual(sent_methods(0), ['load'], "Bea's request isn't sent as Ada");
		assert.strictEqual(sockets.instances.length, 2);
		sockets.last().fire_open();
		flushSync();
		assert.deepEqual(sent_methods(1), ['load']);
	});
});
