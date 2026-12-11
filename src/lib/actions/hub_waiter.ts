/**
 * The disconnect waiter: one listener per connection, added on the first thing
 * the connection reserves and kept for its life, on the connection's socket
 * signal (`ConnectionRegistry.socket_signal` — the signal every close path
 * aborts), that then has the registry release everything the connection
 * holds. One of the building blocks a registry over the WebSocket connection
 * registry composes (`RoomRegistry`, `actions/room_registry.ts`); the twin of
 * the Rust spine's crate-private `fuz_realtime` `hub::waiter`.
 *
 * The release runs on the next microtask, as the Rust waiter runs as its own
 * task: a close made inside a fan-out (an overflow) aborts the signal
 * mid-step, and must not re-enter the registry there.
 *
 * @module
 */

import type { Uuid } from '../primitive_schemas.ts';
import type { ConnectionRegistry } from './connection_registry.ts';

/**
 * Arm the connection's one waiter, calling `release` once its socket closes.
 * A registry calls it once per connection, on the connection's first reserve.
 *
 * @returns the connection's socket signal, or `null` (arming nothing) when the
 *   connection is gone or closing
 * @internal
 */
export const arm_waiter = (
	connections: ConnectionRegistry,
	connection_id: Uuid,
	release: (connection_id: Uuid) => void
): AbortSignal | null => {
	const signal = connections.socket_signal(connection_id);
	if (!signal || signal.aborted) return null;
	signal.addEventListener('abort', () => queueMicrotask(() => release(connection_id)), {
		once: true
	});
	return signal;
};
