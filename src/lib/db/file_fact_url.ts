/**
 * The canonical `file:<shard>/<rest>` URL of a fact stored on disk, and the disk
 * layout it names.
 *
 * `<shard>` is the first 2 hex chars of the blake3 digest and `<rest>` the
 * remaining 62. The file is at `<facts_dir>/<shard>/<rest>`. The write path and the
 * read path both take the layout from here, so they can't drift.
 *
 * `external_url` on the `fact` row is free text, so a reader parses it
 * (`parse_file_fact_url`) before joining it onto a path. The pattern admits hex
 * alone in both parts: a `..` segment, an absolute path, or a query string can't
 * match.
 *
 * Twin of the URL and layout functions of the Rust `fuz_fact/src/disk.rs`.
 *
 * @module
 */

import { FACT_HASH_PREFIX, type FactHash } from '@fuzdev/fuz_util/hash_schemas.ts';
import { brand, pipe, regex, string, type Infer } from '@fuzdev/fuz_schema/schema.ts';

/** The canonical shape, anchored, capturing `<shard>` and `<rest>`. */
export const FILE_FACT_URL_PATTERN = /^file:([0-9a-f]{2})\/([0-9a-f]{62})$/;

/**
 * A `file:<shard>/<rest>` URL. Get one from `parse_file_fact_url`, which checks the
 * shape, or from `mint_file_fact_url` with the parts `fact_disk_path` returns.
 */
export const FileFactUrl = brand(pipe(string, regex(FILE_FACT_URL_PATTERN)), 'FileFactUrl');
export type FileFactUrl = Infer<typeof FileFactUrl>;

/**
 * Split a `FactHash` into its on-disk `<shard>/<rest>` parts: the first 2 hex
 * chars of the digest and the remaining 62.
 */
export const fact_disk_path = (hash: FactHash): { shard: string; rest: string } => {
	const hex = hash.slice(FACT_HASH_PREFIX.length);
	return { shard: hex.slice(0, 2), rest: hex.slice(2) };
};

/**
 * Validate a string against the canonical shape. Returns the branded URL plus its
 * parsed parts, or `null` on a mismatch. That a URL names a given fact's file is a
 * second check (`file_fact_url_addresses`).
 */
export const parse_file_fact_url = (
	url: string
): { url: FileFactUrl; shard: string; rest: string } | null => {
	const m = FILE_FACT_URL_PATTERN.exec(url);
	if (!m) return null;
	return { url: url as FileFactUrl, shard: m[1]!, rest: m[2]! };
};

/**
 * Whether a parsed `file:<shard>/<rest>` URL is the disk address of `hash` —
 * `shard` + `rest` is its hex.
 *
 * The shape check (`parse_file_fact_url`) says a URL is safe to join onto the
 * facts directory; this says it names `hash`'s own file. A reader checks both
 * before it serves the file as `hash`'s bytes: a row whose `external_url` names
 * another fact's file would otherwise serve those bytes under this hash, past
 * this hash's admission. Twin of the Rust `ParsedFileFactUrl::addresses`
 * (`fuz_fact`).
 */
export const file_fact_url_addresses = (
	parsed: { shard: string; rest: string },
	hash: FactHash
): boolean => {
	const { shard, rest } = fact_disk_path(hash);
	return parsed.shard === shard && parsed.rest === rest;
};

/**
 * Construct a `file:<shard>/<rest>` URL from the parts `fact_disk_path` returns.
 * The parts are not checked: any other strings get the brand too, `..` included.
 */
export const mint_file_fact_url = (shard: string, rest: string): FileFactUrl =>
	`file:${shard}/${rest}` as FileFactUrl;
