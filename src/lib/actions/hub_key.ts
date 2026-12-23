/**
 * The bounds of a registry's key: 1 to a maximum of printable ASCII
 * characters (`!` through `~`, so no whitespace or control characters). ASCII
 * keeps the bound one number on both twins, where a UTF-16 length and a UTF-8
 * one would differ. A room id and a presence set id share them.
 *
 * Internal to the room and presence modules. Twin of the Rust spine's
 * crate-private `fuz_realtime` `hub::key`.
 *
 * @module
 */

import {
	max_length,
	min_length,
	pipe,
	regex,
	string,
	type Schema
} from '@fuzdev/fuz_schema/schema.ts';

/**
 * The schema of a key: 1 to `max` printable ASCII characters (`!` through `~`).
 *
 * @internal
 */
export const hub_key_schema = (max: number): Schema<string> =>
	pipe(string, min_length(1), max_length(max), regex(/^[!-~]+$/));
