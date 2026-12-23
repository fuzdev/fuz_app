/**
 * The disconnect waiter: how a registry releases what a connection holds once
 * its socket ends. Internal to the room and presence modules. Twin of the Rust
 * spine's crate-private `fuz_realtime` `hub::waiter`.
 *
 * @module
 */

import type { Uuid } from '../primitive_schemas.ts';
import type { ConnectionRegistry } from './connection_registry.ts';

/**
 * Call `release` on the microtask after the connection's socket signal aborts. A
 * close made inside a fan-out (an overflow) aborts it mid-step, and must not
 * re-enter the registry there.
 *
 * A registry calls this once per connection: each call adds a listener.
 *
 * @returns the connection's socket signal, or `null` (arming nothing) when it
 *   has none (`ConnectionRegistry.socket_signal`) or it has already aborted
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
