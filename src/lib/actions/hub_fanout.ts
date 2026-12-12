/**
 * The fan-out: notifications queued on the connection registry's sends, which
 * never wait, inside the calling registry's one step. A recipient that cannot
 * take a frame is closed for the overflow by the connection registry. One of
 * the building blocks a registry over the WebSocket connection registry
 * composes (`RoomRegistry`, `actions/room_registry.ts`); the twin of the Rust
 * spine's crate-private `fuz_realtime` `hub::fanout`.
 *
 * @module
 */

import type { Result } from '@fuzdev/fuz_util/result.ts';

import type { Uuid } from '../primitive_schemas.ts';
import type { ConnectionRegistry } from './connection_registry.ts';

/** A notification's serialized frame. */
const notification_frame = (method: string, params: unknown): string =>
	JSON.stringify({ jsonrpc: '2.0', method, params });

/**
 * A consumer's published frame, `method` with `params`, refused when the
 * method starts with any of `reserved_prefixes` (the spine's own
 * notifications'), so a client never reads a published frame as one of the
 * spine's events.
 *
 * @returns the frame, or `reserved_method`
 * @throws Error when `params` fail to serialize (`JSON.stringify`'s own error)
 * @internal
 */
export const publish_frame = (
	reserved_prefixes: ReadonlyArray<string>,
	method: string,
	params: unknown
): Result<{ value: string }, { error: 'reserved_method' }> => {
	if (reserved_prefixes.some((prefix) => method.startsWith(prefix))) {
		return { ok: false, error: 'reserved_method' };
	}
	return { ok: true, value: notification_frame(method, params) };
};

/**
 * Queues notifications for connections, never waiting.
 *
 * @internal
 */
export class Fanout {
	readonly #connections: ConnectionRegistry;

	/**
	 * @param connections - the connection registry the frames are queued on
	 */
	constructor(connections: ConnectionRegistry) {
		this.#connections = connections;
	}

	/** Queue `method` with `params` for each of `ids`. */
	send(ids: ReadonlySet<Uuid>, method: string, params: unknown): void {
		if (ids.size === 0) return;
		this.send_frame(ids, notification_frame(method, params));
	}

	/**
	 * Queue a serialized `frame` for each of `ids`.
	 *
	 * @returns how many connections took it
	 */
	send_frame(ids: Iterable<Uuid>, frame: string): number {
		let sent = 0;
		for (const id of ids) {
			if (this.#connections.send_to(id, frame)) sent++;
		}
		return sent;
	}
}
