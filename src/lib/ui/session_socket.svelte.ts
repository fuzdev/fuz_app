/**
 * The WebSocket of the tab's signed-in account: `bind_session_socket` opens and
 * closes a `FrontendWebsocketClient` with the session `AuthState` holds, and
 * settles what a closed socket leaves open, whether that session has ended.
 *
 * A socket can't answer that itself. A revocation (`WS_CLOSE_SESSION_REVOKED`)
 * also closes sockets whose session is still live, as when every API token of
 * the account is revoked. An upgrade refused for a dead session reads to the
 * browser as a dropped connection, so a session that ended while the socket was
 * down shows only as reconnects that keep failing. A close for a lost role
 * (`WS_CLOSE_PERMISSION_REVOKED`) leaves the session live and the role grants the tab
 * holds stale. `AuthState.recheck_session` settles all three.
 *
 * @example
 * ```svelte
 * <script lang="ts">
 * 	const auth = auth_state_context.set(new AuthState());
 * 	const socket = new FrontendWebsocketClient(to_same_origin_ws_url('/api/ws'));
 * 	bind_session_socket(auth, socket);
 * </script>
 * ```
 *
 * @module
 */

import { untrack } from 'svelte';

import {
	DEFAULT_BACKOFF_FACTOR,
	DEFAULT_RECONNECT_DELAY,
	DEFAULT_RECONNECT_DELAY_MAX,
	type FrontendWebsocketClient
} from '../actions/socket.svelte.ts';
import { WS_CLOSE_PERMISSION_REVOKED } from '../actions/transports.ts';
import { create_session_recheck, type AuthState } from './auth_state.svelte.ts';

/**
 * How many closes in a row, with the socket never opening between, make
 * `bind_session_socket` recheck the session. The first is usually a server
 * restart or a network blip. A second makes a refused upgrade likely enough to
 * ask.
 */
export const SESSION_SOCKET_RECHECK_RECONNECT_COUNT = 2;

/**
 * How soon after `bind_session_socket` reopened a revoked socket another
 * revocation counts as a repeat, in ms, so that the next reopen waits.
 */
export const SESSION_SOCKET_REOPEN_WINDOW_MS = 30_000;

export interface SessionSocketOptions {
	/** A monotonic clock in ms, to time a reopen's backoff; omitted, `performance.now`. */
	now?: () => number;
	/** `setTimeout`, for a reopen's backoff; omitted, the global. */
	set_timeout?: (callback: () => void, ms: number) => unknown;
	/** `clearTimeout`, given what `set_timeout` returned; omitted, the global. */
	clear_timeout?: (handle: unknown) => void;
}

/** The wait before a reopen, after `repeats` revocations each soon after a reopen. */
const to_reopen_delay = (repeats: number): number =>
	repeats === 0
		? 0
		: Math.round(
				Math.min(
					DEFAULT_RECONNECT_DELAY_MAX,
					DEFAULT_RECONNECT_DELAY * DEFAULT_BACKOFF_FACTOR ** (repeats - 1)
				)
			);

/**
 * Keep `socket` open while `auth` has an account signed in. It owns the socket's
 * life, so the app calls neither `connect` nor `disconnect` for the session, only
 * `connect` to reopen a socket closed for the connection limit or a lost role.
 *
 * Call it while a component initializes or inside an effect, whose end
 * disconnects the socket. In an effect it can sit behind a condition of the app's.
 * Make that one `$effect.pre`: a plain `$effect` runs after the effects of the
 * pages under it, and the sign-in then rejects the requests they queued.
 *
 * ```ts
 * $effect.pre(() => {
 * 	if (auth.is_admin) bind_session_socket(auth, socket);
 * });
 * ```
 *
 * Have the condition read a value that a status read leaves equal, as `is_admin`
 * is. One that reads `auth.account` itself reruns on every read, a recheck's
 * included, and each run closes the socket and opens it again.
 *
 * - **An account signs in**: it rejects, as `service_unavailable`, whatever was
 *   queued on the client while `auth.account` was null, then connects. That takes
 *   in the wait for the first status read, and the one after a `login`, when
 *   `auth.verified` is already true. So a page that queues requests waits for
 *   `account`, not `verified`. Behind a gate, the same goes for what was queued
 *   while the gate was closed. A status read that finds the same account again
 *   changes nothing.
 * - **It signs out, or another takes its place**: it disconnects, which rejects
 *   every request in flight or queued, then connects for the new account.
 * - **The socket is `revoked`**: it rechecks the session. When that has ended, or is
 *   now another account's, `auth` changes and the case above applies. When it is
 *   still live, or the recheck couldn't tell, the socket reopens. If the session
 *   had ended after all, the reopened socket's reconnects fail and it asks again.
 * - **Reconnects keep failing** (`SESSION_SOCKET_RECHECK_RECONNECT_COUNT`): it rechecks
 *   in the same way, again after each further failure. A session still live, or a
 *   recheck that couldn't tell, leaves the socket to its own reconnects.
 * - **The socket is closed for a lost role**: it rechecks in the same way, since a
 *   session still live brings the role grants the app's gate reads up to date. The
 *   socket stays closed.
 *
 * The first reopen after a revocation is immediate. A socket revoked again within
 * `SESSION_SOCKET_REOPEN_WINDOW_MS` of one waits, longer each time, on the client's
 * default reconnect delays, so a server that keeps closing it isn't met with a loop.
 *
 * A socket closed for the connection limit stays closed too, with no recheck, since
 * that says nothing about the session.
 *
 * A reconnect, like an HTTP request, goes as whoever the browser's cookie names.
 * When another tab signed in as someone else, one that succeeds at once is that
 * account's socket, and `auth` stays as it was until something rechecks it.
 *
 * @param socket - the app's one client, reused across accounts
 */
export const bind_session_socket = (
	auth: Pick<AuthState, 'account' | 'recheck_session'>,
	socket: Pick<
		FrontendWebsocketClient,
		'revoked' | 'reconnect_count' | 'last_close_code' | 'last_close_time' | 'connect' | 'disconnect'
	>,
	options: SessionSocketOptions = {}
): void => {
	const {
		now = () => performance.now(),
		set_timeout = (callback, ms) => setTimeout(callback, ms),
		clear_timeout = (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
	} = options;

	// the id, since each status read replaces the account object
	const account_id = $derived(auth.account?.id ?? null);

	// `pre`, so an account change drops the last account's socket before a page's
	// effects make requests for the new one
	$effect.pre(() => {
		if (account_id === null) return;

		let ended = false;
		let reopened_at: number | null = null;
		/** Revocations in a row that each came soon after a reopen. */
		let repeats = 0;
		let reopen_timer: unknown = null;

		const cancel_reopen = (): void => {
			if (reopen_timer === null) return;
			clear_timeout(reopen_timer);
			reopen_timer = null;
		};

		const reopen = (): void => {
			reopened_at = now();
			socket.connect();
		};

		// one per account, so an answer still out for the last account is never
		// shared by a doubt about this one
		const recheck_session = create_session_recheck({
			recheck: (signal) => auth.recheck_session(signal)
		});

		const settle_doubt = async (): Promise<void> => {
			cancel_reopen();
			await recheck_session();
			// an answer that ended the session, or moved it, has ended this effect
			if (ended) return;
			// an open or reconnecting socket is on its own, since a `connect()` here
			// would skip its backoff; and two doubts sharing a recheck reopen once
			if (!socket.revoked || reopen_timer !== null) return;
			repeats =
				reopened_at !== null && now() - reopened_at < SESSION_SOCKET_REOPEN_WINDOW_MS
					? repeats + 1
					: 0;
			const delay = to_reopen_delay(repeats);
			if (delay === 0) {
				reopen();
				return;
			}
			reopen_timer = set_timeout(() => {
				reopen_timer = null;
				// the app may have reopened it meanwhile
				if (socket.revoked) reopen();
			}, delay);
		};

		// the client keeps its last close, which can be one of the last account's
		const earlier_close_time = untrack(() => {
			// a request queued while no one was signed in would go out as this account
			socket.disconnect();
			const time = socket.last_close_time;
			socket.connect();
			return time;
		});

		$effect(() => {
			// the time too, since a second close for a lost role leaves the code as it was
			const { last_close_code, last_close_time } = socket;
			const lost_role =
				last_close_code === WS_CLOSE_PERMISSION_REVOKED && last_close_time !== earlier_close_time;
			if (
				lost_role ||
				socket.revoked ||
				socket.reconnect_count >= SESSION_SOCKET_RECHECK_RECONNECT_COUNT
			) {
				void untrack(settle_doubt);
			}
		});

		return () => {
			ended = true;
			cancel_reopen();
			socket.disconnect();
		};
	});
};
