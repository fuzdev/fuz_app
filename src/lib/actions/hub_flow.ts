/**
 * Pieces of the room and presence verbs that don't depend on what the registry
 * holds. Twin of the Rust spine's crate-private `fuz_actions` `hub_flow`.
 *
 * @module
 */

import type { Uuid } from '../primitive_schemas.ts';
import { jsonrpc_errors, type ThrownJsonrpcError } from '../http/jsonrpc_errors.ts';

/**
 * The caller's socket. A socket-only verb is mounted on a WebSocket endpoint
 * only, so its absence is a mount on the wrong endpoint, answered as `method`
 * not found.
 *
 * @throws ThrownJsonrpcError `method_not_found` without a socket
 * @internal
 */
export const require_connection = (connection_id: Uuid | undefined, method: string): Uuid => {
	if (connection_id === undefined) throw jsonrpc_errors.method_not_found(method);
	return connection_id;
};

/**
 * The answer to a request cancelled (or whose socket closed) before its admit.
 *
 * @internal
 */
export const request_cancelled = (): ThrownJsonrpcError =>
	jsonrpc_errors.request_cancelled('request cancelled');

/**
 * Admit a batch's allowed entries in one call and answer each at its place in
 * the batch: `entries` holds one per place, `null` where the authorizer denied
 * it, and `admit` answers the allowed ones in order, `null` for one it left
 * out. Every denied place answers `null`. `admit` runs even with none allowed.
 *
 * @internal
 */
export const admit_in_place = <A, O>(
	entries: ReadonlyArray<A | null>,
	admit: (allowed: Array<A>) => ReadonlyArray<O | null>
): Array<O | null> => {
	const places: Array<number> = [];
	const allowed: Array<A> = [];
	for (const [place, entry] of entries.entries()) {
		if (entry === null) continue;
		places.push(place);
		allowed.push(entry);
	}
	const admitted = admit(allowed);
	const answers: Array<O | null> = entries.map(() => null);
	for (const [i, place] of places.entries()) answers[place] = admitted[i] ?? null;
	return answers;
};
