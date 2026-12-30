/**
 * PG-backed `HeldFactStore`: small facts live in their `fact` row, larger ones in
 * files.
 *
 * Writes route by size. Bytes at or under `PgFactStoreDeps.embedded_threshold` go
 * in the row's `bytes` column. Larger ones go to the disk CAS
 * (`db/fact_disk_storage.ts`), and the row's `external_url` records their
 * `file:<shard>/<rest>` URL.
 *
 * The store makes no network request: `get` reads external bytes from the disk CAS
 * alone.
 *
 * A put records the actor it names (`HeldFactPutOptions.holder`) in the transaction
 * that writes the `fact` row and its refs. A deduplicated put does too: bringing
 * identical bytes is possession, which cell ref admission
 * (`auth/cell_ref_admission.ts`) reads.
 *
 * @module
 */

import type { QueryDeps } from './query_deps.ts';
import type { Db } from './db.ts';
import type { Uuid } from '../primitive_schemas.ts';
import { to_error_message } from '@fuzdev/fuz_util/error.ts';
import type { Logger } from '@fuzdev/fuz_util/log.ts';

import { fact_hash_bytes, fact_hash_verify } from '@fuzdev/fuz_util/fact_hash.ts';
import type { FactHash } from '@fuzdev/fuz_util/hash_schemas.ts';
import type {
	FactMeta,
	FactPutOptions,
	FactStore,
	PutStreamOutcome
} from '@fuzdev/fuz_util/fact_store.ts';

import {
	query_delete_fact,
	query_get_fact,
	query_get_fact_meta,
	query_get_fact_refs,
	query_has_fact,
	query_put_fact,
	query_put_fact_refs,
	type PutFactInput
} from './fact_queries.ts';
import { query_put_fact_holder } from './fact_holder_queries.ts';
import { file_fact_url_addresses, parse_file_fact_url } from './file_fact_url.ts';
import {
	read_fact_bytes_from_disk,
	stream_fact_to_disk,
	write_fact_bytes_to_disk,
	type FactDiskStorageDeps
} from './fact_disk_storage.ts';

/**
 * The `@fuzdev/fuz_util` `FactPutOptions` plus the required `holder`. Twin of the
 * Rust `PutOptions`.
 */
export interface HeldFactPutOptions extends FactPutOptions {
	/**
	 * The actor that brought these bytes, recorded in `fact_holder` whether or not
	 * the fact already existed.
	 *
	 * `null` is a system put (seeds, server-side imports) and records no holder. A
	 * cell write can newly reference such a fact only as a global admin or as an
	 * actor that has put the same bytes. Refs a cell already carries stay admitted
	 * through update and clone.
	 */
	holder: Uuid | null;
}

/**
 * A fact store whose puts record possession: the `@fuzdev/fuz_util` `FactStore`,
 * with `put` / `put_stream` taking `HeldFactPutOptions`.
 *
 * A plain `FactStore`'s puts name no actor, so cell ref admission treats their facts
 * as a `null` holder's (`HeldFactPutOptions.holder`).
 */
export interface HeldFactStore extends Omit<FactStore, 'put' | 'put_stream'> {
	/**
	 * Idempotent like `FactStore.put`; records `options.holder` (when non-null)
	 * on a fresh insert and a dedup hit alike.
	 */
	put: (bytes: Uint8Array, options: HeldFactPutOptions) => Promise<FactHash>;
	/**
	 * Idempotent like `FactStore.put_stream`; records `options.holder` (when
	 * non-null) on a fresh insert and a dedup hit alike.
	 */
	put_stream: (
		stream: ReadableStream<Uint8Array>,
		max_bytes: number,
		options: HeldFactPutOptions
	) => Promise<PutStreamOutcome>;
}

/** The default `PgFactStoreDeps.embedded_threshold`, in bytes (1 MiB). */
export const FACT_EMBEDDED_THRESHOLD_DEFAULT = 1024 * 1024;

export interface PgFactStoreDeps {
	deps: QueryDeps;
	/**
	 * The longest payload, in bytes, stored in the `fact` row. Longer ones go to
	 * disk.
	 *
	 * @default FACT_EMBEDDED_THRESHOLD_DEFAULT
	 */
	embedded_threshold?: number;
	/**
	 * The facts directory, the root of the disk CAS. Without it or `fs`, a put over
	 * `embedded_threshold` throws and `get` returns `null` for a fact on disk.
	 */
	disk_root?: string;
	/**
	 * The filesystem the disk CAS runs on. A `RuntimeDeps` satisfies it. Without it
	 * `put_stream` throws for a body of any size.
	 */
	fs?: FactDiskStorageDeps;
	/**
	 * Receives an error when a put finds no room on the disk, with the filesystem's error, so
	 * the route that answers 507 needn't log it. Also receives why `get` returned `null`
	 * for a fact that has a row: an error when the row's URL names another fact's file,
	 * otherwise a warning. Without a `log`, neither is reported.
	 */
	log?: Logger;
}

/**
 * A `HeldFactStore` over Postgres, with facts over
 * `PgFactStoreDeps.embedded_threshold` in files.
 */
export class PgFactStore implements HeldFactStore {
	readonly #deps: QueryDeps;
	readonly #embedded_threshold: number;
	readonly #disk_root: string | undefined;
	readonly #fs: FactDiskStorageDeps | undefined;
	readonly #log: Logger | undefined;

	constructor(options: PgFactStoreDeps) {
		this.#deps = options.deps;
		this.#embedded_threshold = options.embedded_threshold ?? FACT_EMBEDDED_THRESHOLD_DEFAULT;
		this.#disk_root = options.disk_root;
		this.#fs = options.fs;
		this.#log = options.log;
	}

	/**
	 * Store fully buffered bytes, in the `fact` row or on disk by size.
	 *
	 * Bytes already stored keep their row as it is: its `content_type`, its refs, and
	 * whether it holds the bytes or names a file. A put over `embedded_threshold` still
	 * writes the disk file, which repairs a lost or corrupt one. `options.holder` is
	 * recorded either way.
	 *
	 * @mutates fact_holder - records `options.holder` (when non-null) in the transaction that writes the `fact` row
	 * @throws Error when the bytes are over `embedded_threshold` and `disk_root` or `fs` is unset
	 * @throws FactStorageFullError when the disk has no room
	 */
	async put(bytes: Uint8Array, options: HeldFactPutOptions): Promise<FactHash> {
		const hash = fact_hash_bytes(bytes);
		let row_bytes: Uint8Array | null;
		let row_external_url: string | null;
		if (bytes.length > this.#embedded_threshold) {
			if (this.#disk_root === undefined || this.#fs === undefined) {
				throw new Error(
					`fact bytes exceed embedded threshold (${bytes.length} > ${
						this.#embedded_threshold
					}) and no disk CAS is configured; set disk_root and fs to store them on disk`
				);
			}
			row_bytes = null;
			// The file lands before the row, here and in `put_stream`. If the insert then
			// fails, the file stays with no row, and nothing removes it: `sweep_orphan_temps`
			// reaps only `.tmp/*`, and `query_orphan_facts_delete` finds rows. It can't be
			// served, and an identical put writes the file again and inserts its row.
			// TODO: a sweep that removes a file with no `fact` row, past a grace window, once
			// such files are seen to build up. Same in the Rust `PgFactStore::put`.
			row_external_url = await write_fact_bytes_to_disk(this.#fs, this.#disk_root, hash, bytes, {
				log: this.#log
			});
		} else {
			row_bytes = bytes;
			row_external_url = null;
		}
		await this.#insert_row(
			{
				hash,
				bytes: row_bytes,
				external_url: row_external_url,
				content_type: options.content_type ?? null,
				size: bytes.length
			},
			options.refs ?? [],
			options.holder
		);
		return hash;
	}

	/**
	 * The streaming twin of `put`, with bounded memory: `stream_fact_to_disk` hashes
	 * the body as it arrives and spills it to disk past `embedded_threshold`. The row,
	 * the refs, and the holder follow `put`'s rules.
	 *
	 * When this throws, `stream` may not have been cancelled: a caller that wants the
	 * producer to stop cancels it.
	 *
	 * Twin of the Rust `FactStore::put_stream`.
	 *
	 * @param max_bytes - the cap on the whole body, checked as each chunk arrives
	 * @mutates fact_holder - records `options.holder` (when non-null) in the transaction that writes the `fact` row
	 * @throws Error when `fs` is unset, before the stream is read
	 * @throws FactPayloadTooLargeError when the body passes `max_bytes`, or passes `embedded_threshold` with no `disk_root`
	 * @throws FactStorageFullError when the disk has no room
	 */
	async put_stream(
		stream: ReadableStream<Uint8Array>,
		max_bytes: number,
		options: HeldFactPutOptions
	): Promise<PutStreamOutcome> {
		if (this.#fs === undefined) {
			throw new Error(
				'PgFactStore.put_stream requires `fs` (FactDiskStorageDeps) to be configured'
			);
		}
		const streamed = await stream_fact_to_disk(
			this.#fs,
			this.#disk_root,
			stream,
			max_bytes,
			this.#embedded_threshold,
			{ log: this.#log }
		);
		const row_bytes = streamed.placement.kind === 'embedded' ? streamed.placement.bytes : null;
		const row_external_url =
			streamed.placement.kind === 'disk' ? streamed.placement.external_url : null;
		await this.#insert_row(
			{
				hash: streamed.hash,
				bytes: row_bytes,
				external_url: row_external_url,
				content_type: options.content_type ?? null,
				size: streamed.size
			},
			options.refs ?? [],
			options.holder
		);
		return { hash: streamed.hash, size: streamed.size };
	}

	/**
	 * Insert the `fact` row, then — in the same transaction — its refs (fresh
	 * insert only) and, when the put names a holder, the holder row (a dedup hit
	 * included). Shared by `put` and `put_stream`; twin of the Rust
	 * `PgFactStore::insert_row`.
	 */
	async #insert_row(row: PutFactInput, refs: Array<FactHash>, holder: Uuid | null): Promise<void> {
		await this.#deps.db.transaction(async (db: Db) => {
			const inserted = await query_put_fact({ db }, row);
			if (inserted && refs.length > 0) {
				await query_put_fact_refs({ db }, row.hash, refs);
			}
			if (holder !== null) {
				await query_put_fact_holder({ db }, holder, row.hash);
			}
		});
	}

	/**
	 * A fact's bytes. Embedded bytes are returned as stored; bytes on disk are
	 * verified against the hash on every read.
	 *
	 * Returns `null` when no row has `hash`. Also returns `null`, with a warning log,
	 * for an external row the store cannot serve: an `external_url` that is not a
	 * `file:<shard>/<rest>` URL, no disk CAS configured (`disk_root` + `fs`), a failed
	 * disk read, or bytes that don't match the hash. A URL that names another fact's
	 * file is `null` with an error log.
	 */
	async get(hash: FactHash): Promise<Uint8Array | null> {
		const row = await query_get_fact(this.#deps, hash);
		if (!row) return null;
		if (row.bytes !== null) {
			return to_uint8(row.bytes);
		}
		if (row.external_url === null) {
			return null;
		}
		// the URL is not echoed — the column is free text, so its shape and
		// length are whatever the row's writer chose
		const parsed = parse_file_fact_url(row.external_url);
		if (!parsed) {
			this.#log?.warn(
				`PgFactStore.get external_url for ${hash} is not a file:<shard>/<rest> URL; treating as not-found`
			);
			return null;
		}
		if (!file_fact_url_addresses(parsed, hash)) {
			this.#log?.error(
				`PgFactStore.get external_url for ${hash} addresses another fact's file; treating as not-found`
			);
			return null;
		}
		if (this.#disk_root === undefined || this.#fs === undefined) {
			this.#log?.warn(
				`PgFactStore.get ${hash} is disk-backed and no disk CAS is configured (disk_root + fs); treating as not-found`
			);
			return null;
		}
		let bytes: Uint8Array;
		try {
			bytes = await read_fact_bytes_from_disk(this.#fs, this.#disk_root, row.external_url);
		} catch (err) {
			this.#log?.warn(
				`PgFactStore.get disk read failed for ${hash} at ${row.external_url}:`,
				to_error_message(err)
			);
			return null;
		}
		if (!fact_hash_verify(hash, bytes)) {
			this.#log?.warn(
				`PgFactStore.get verify mismatch for ${hash} at ${row.external_url}; treating as not-found`
			);
			return null;
		}
		return bytes;
	}

	async has(hash: FactHash): Promise<boolean> {
		return query_has_fact(this.#deps, hash);
	}

	async get_meta(hash: FactHash): Promise<FactMeta | null> {
		const row = await query_get_fact_meta(this.#deps, hash);
		if (!row) return null;
		return {
			content_type: row.content_type,
			size: Number(row.size),
			created_at: row.created_at,
			external: row.external_url !== null
		};
	}

	async get_refs(hash: FactHash): Promise<Array<FactHash>> {
		return query_get_fact_refs(this.#deps, hash);
	}

	/**
	 * Drop a fact row, by cascade with the `fact_ref` rows it is the source of and
	 * its `fact_holder` rows. `fact_ref` rows that target the hash stay, as dangling
	 * pointers: `target_hash` is deliberately not a foreign key.
	 *
	 * Returns `null` when no row matched. The store does not check that the fact is
	 * unreferenced; the orphan sweep does (`query_orphan_facts_delete`).
	 *
	 * The disk file of a disk-backed fact is not unlinked. That is the caller's, using
	 * the returned `external_url`: a `file:<shard>/<rest>` URL names
	 * `<disk_root>/<shard>/<rest>`. The value is the row's free text, and the same bytes
	 * may have been put again since, so make the checks `query_orphan_facts_delete` lists
	 * before unlinking.
	 */
	async delete(hash: FactHash): Promise<{ size: number; external_url: string | null } | null> {
		return query_delete_fact(this.#deps, hash);
	}
}

/**
 * A BYTEA value as a plain `Uint8Array` over the same memory. `pg` returns a
 * `Buffer`, which this views without a copy; a plain `Uint8Array` is returned as
 * it is.
 */
export const to_uint8 = (value: Uint8Array): Uint8Array =>
	value instanceof Uint8Array && value.constructor === Uint8Array
		? value
		: new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
