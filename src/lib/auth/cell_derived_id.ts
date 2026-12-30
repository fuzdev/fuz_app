/**
 * The id a cell gets from the `nonce` its `cell_create` or `cell_clone` was sent with.
 *
 * The server derives it, and a client can derive the same one before it sends the
 * request. An id takes in the verb and the acting actor (the one `acting` names, or the
 * account's only actor), so one nonce sent by two actors, or to both verbs, makes
 * different cells. A deep clone's copied items get random ids.
 *
 * In a browser, await `blake3_ready` (`@fuzdev/fuz_util/hash_blake3.ts`) before the
 * first call. Importing this module loads WASM, so the schema modules don't: `CellNonce`
 * is in `auth/cell_action_specs.ts`.
 *
 * Twin of the Rust `fuz_cell::cell_derived_id`. Don't change what either hashes: a
 * request resent across the change would make a second cell.
 *
 * @module
 */

import { to_bytes } from '@fuzdev/fuz_util/bytes.ts';
import { hash_blake3 } from '@fuzdev/fuz_util/hash_blake3.ts';
import { from_hex, to_hex } from '@fuzdev/fuz_util/hex.ts';

import type { Uuid } from '../primitive_schemas.ts';
import type { CellNonce } from './cell_action_specs.ts';

const CREATE_TAG = 'fuz-cell-create-v1';
const CLONE_TAG = 'fuz-cell-clone-v1';

/**
 * Hash the tag, a zero byte, and each id and the nonce at 16 bytes, so that no two
 * inputs share an encoding, and make an RFC 9562 version 8 UUID of the first 16 bytes.
 */
const derive_cell_id = (tag: string, ids: ReadonlyArray<Uuid>, nonce: CellNonce): Uuid => {
	const bytes = from_hex(
		to_hex(to_bytes(tag)) + '00' + ids.map((id) => id.replaceAll('-', '')).join('') + nonce
	);
	if (bytes === null) throw new Error('a cell id is derived from uuids and a CellNonce');
	const h = hash_blake3(bytes);
	const variant = ((parseInt(h[16]!, 16) & 0b0011) | 0b1000).toString(16);
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}` as Uuid;
};

/**
 * The id of the cell a `cell_create` with this `nonce` makes.
 *
 * @param actor_id - the acting actor
 */
export const derive_cell_create_id = (actor_id: Uuid, nonce: CellNonce): Uuid =>
	derive_cell_id(CREATE_TAG, [actor_id], nonce);

/**
 * The id of the new root a `cell_clone` with this `nonce` makes.
 *
 * @param actor_id - the acting actor
 * @param original_id - the cell cloned
 */
export const derive_cell_clone_id = (actor_id: Uuid, original_id: Uuid, nonce: CellNonce): Uuid =>
	derive_cell_id(CLONE_TAG, [actor_id, original_id], nonce);
