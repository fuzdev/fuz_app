/**
 * Filesystem CAS for fact bytes stored outside Postgres — the disk half of
 * `PgFactStore`, threaded over the injectable `runtime/*Deps` rather than raw
 * `node:fs`, so it runs unchanged over `create_node_runtime` and the mock
 * runtime.
 *
 * Large facts (over the embedded threshold) live on disk at the canonical
 * sharded layout `<facts_dir>/<shard>/<rest>` — `<shard>` is the first 2 hex
 * chars of the blake3 digest, `<rest>` the remaining 62 — with the `fact` row
 * carrying `external_url = file:<shard>/<rest>` (disk-root-relative). The layout
 * is single-sourced by `fact_disk_path` in `db/file_fact_url.ts`, so the write
 * path here and the URL minted into the row can't drift. The TS twin of the
 * Rust `fuz_fact` disk CAS.
 *
 * Writes land through `<facts_dir>/.tmp/<rand>.tmp`, are `fsync`ed, then
 * `rename`d into the content-addressed final path. The `rename` is atomic on
 * POSIX (a *concurrent reader* observing the path sees either the full content
 * or nothing), but atomicity is not durability — the `fsync` before the rename
 * is what guards against a *host crash* leaving a torn/zero file at a published
 * CAS path, because the serving path streams the hash-named file without
 * re-hashing it (`server/serve_fact_route.ts`). This twins the Rust `fuz_fact`
 * §fsync posture: data-sync before the rename; the parent-dir fsync stays
 * deliberately waived (a lost dirent is regenerable under content addressing).
 * The temp is renamed over the final path even when a file is already there:
 * the temp's bytes are the ones just hashed, so the rename is a no-op for a
 * sound file and replaces a corrupt one (a torn write, bit rot) with bytes that
 * match their name — a re-upload heals the CAS. `.tmp/` is a sibling of
 * `<shard>/` under the same `facts_dir` so `rename` is always same-filesystem
 * (no EXDEV).
 *
 * @module
 */

import { join } from 'node:path';

import { Blake3Hasher } from '@fuzdev/blake3-wasm';
import { to_error_message } from '@fuzdev/fuz_util/error.ts';
import { blake3_ready } from '@fuzdev/fuz_util/hash_blake3.ts';
import { to_hex } from '@fuzdev/fuz_util/hex.ts';
import { FACT_HASH_PREFIX, type FactHash } from '@fuzdev/fuz_util/hash_schemas.ts';
import type { Logger } from '@fuzdev/fuz_util/log.ts';

import type { FsReadDeps, FsWriteDeps, FsStreamDeps, FsRemoveDeps } from '../runtime/deps.ts';
import { generate_random_base64url } from '../crypto.ts';
import {
	fact_disk_path,
	mint_file_fact_url,
	parse_file_fact_url,
	type FileFactUrl
} from './file_fact_url.ts';
import {
	is_storage_full_error,
	FactPayloadTooLargeError,
	FactStorageFullError
} from './fact_store_errors.ts';

/** Subdirectory under `facts_dir` for in-flight atomic temp files. */
export const FACT_TMP_DIRNAME = '.tmp';

/** Default age (1 hour) past which a `.tmp/*` file is considered orphaned. */
export const FACT_TMP_ORPHAN_MAX_AGE_MS = 60 * 60 * 1000;

/**
 * Filesystem capabilities the disk CAS needs, drawn from `runtime/deps.ts`. A
 * full `RuntimeDeps` satisfies this.
 */
export type FactDiskStorageDeps = Pick<FsReadDeps, 'stat' | 'readdir' | 'read_file'> &
	Pick<FsWriteDeps, 'mkdir' | 'rename' | 'write_file' | 'fsync'> &
	Pick<FsStreamDeps, 'write_file_stream'> &
	Pick<FsRemoveDeps, 'remove'>;

/**
 * Where a streamed body landed: `embedded` carries the bytes in memory, for the
 * `fact.bytes` column, and `disk` means they are already at
 * `<facts_dir>/<shard>/<rest>`, for the row to name by its `file:` URL.
 */
export type StreamPlacement =
	{ kind: 'embedded'; bytes: Uint8Array } | { kind: 'disk'; external_url: FileFactUrl };

export interface StreamFactToDiskResult {
	hash: FactHash;
	size: number;
	placement: StreamPlacement;
}

/** Options of the disk writes, `stream_fact_to_disk` and `write_fact_bytes_to_disk`. */
export interface FactDiskWriteOptions {
	/** Logs a disk with no room at `error`, with the filesystem's error, once per failed write. */
	log?: Pick<Logger, 'error'>;
}

/**
 * Stream `source` to storage with bounded memory: hash BLAKE3 incrementally,
 * buffer in memory until the bytes cross `embedded_threshold`, then spill the
 * buffer + remaining chunks through a temp file and atomically land it in the
 * disk CAS. Peak heap is `O(chunk + embedded_threshold)`, never `O(artifact)`.
 *
 * A body `<= embedded_threshold` is returned as `{kind: 'embedded'}` and touches
 * no disk; a larger one is at its CAS path when this resolves,
 * `{kind: 'disk'}`. The caller inserts the `fact` row either way.
 *
 * When this throws, `source` is unlocked but may not have been cancelled: a
 * caller that wants the producer to stop cancels it.
 *
 * @param facts_dir - the disk CAS root, or `undefined` to refuse a body over
 *   `embedded_threshold`
 * @param max_bytes - the cap on the whole body, checked as each chunk arrives
 * @throws FactPayloadTooLargeError when the body passes `max_bytes`, or passes
 *   `embedded_threshold` with no `facts_dir`
 * @throws FactStorageFullError on an `ENOSPC` or `EDQUOT` from any step on disk
 */
export const stream_fact_to_disk = async (
	deps: Pick<FactDiskStorageDeps, 'mkdir' | 'rename' | 'remove' | 'write_file_stream' | 'fsync'>,
	facts_dir: string | undefined,
	source: ReadableStream<Uint8Array>,
	max_bytes: number,
	embedded_threshold: number,
	options?: FactDiskWriteOptions
): Promise<StreamFactToDiskResult> => {
	await blake3_ready;
	const blake3 = new Blake3Hasher();
	let size = 0;
	// Buffer leading bytes until they cross the embedded threshold: a small fact
	// stays embedded (no disk), and a large one stops buffering at that chunk.
	const buffered: Array<Uint8Array> = [];
	let buffered_len = 0;
	const reader = source.getReader();

	const hash_and_count = (chunk: Uint8Array): void => {
		size += chunk.length;
		// negated so that a `NaN` cap, which compares false to every size, refuses the body
		if (!(size <= max_bytes)) throw new FactPayloadTooLargeError(size, max_bytes);
		blake3.update(chunk);
	};

	try {
		// Phase 1: read + hash + buffer until the threshold is crossed or the
		// stream ends. The crossing chunk is hashed + buffered here, then emitted
		// (not re-read) by the spill stream below.
		let spill_needed = false;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.length === 0) continue;
			hash_and_count(value);
			buffered.push(value);
			buffered_len += value.length;
			if (buffered_len > embedded_threshold) {
				spill_needed = true;
				break;
			}
		}

		if (!spill_needed) {
			const hash = (FACT_HASH_PREFIX + to_hex(blake3.finalize())) as FactHash;
			return {
				hash,
				size,
				placement: { kind: 'embedded', bytes: concat_chunks(buffered, buffered_len) }
			};
		}

		if (facts_dir === undefined) {
			// Over the embedded threshold with nowhere to spill.
			throw new FactPayloadTooLargeError(size, embedded_threshold);
		}

		// Phase 2: spill. A combined stream emits the already-hashed buffered
		// chunks, then continues pulling from `reader`, hashing each remaining
		// chunk as it flows. `write_file_stream` consumes it with backpressure.
		let buffer_index = 0;
		const combined = new ReadableStream<Uint8Array>({
			async pull(controller) {
				if (buffer_index < buffered.length) {
					controller.enqueue(buffered[buffer_index++]!);
					return;
				}
				for (;;) {
					const { done, value } = await reader.read();
					if (done) {
						controller.close();
						return;
					}
					if (!value || value.length === 0) continue;
					try {
						hash_and_count(value);
					} catch (err) {
						controller.error(err);
						return;
					}
					controller.enqueue(value);
					return;
				}
			},
			cancel: (reason) => reader.cancel(reason)
		});

		const tmp_dir = join(facts_dir, FACT_TMP_DIRNAME);
		const tmp_path = join(tmp_dir, `${generate_random_base64url(16)}.tmp`);
		try {
			await deps.mkdir(tmp_dir, { recursive: true });
			await deps.write_file_stream(tmp_path, combined);
		} catch (err) {
			await deps.remove(tmp_path).catch(() => undefined);
			// includes a mid-stream `FactPayloadTooLargeError` surfaced via the stream
			throw to_disk_write_error(err, options?.log);
		}

		const hash = (FACT_HASH_PREFIX + to_hex(blake3.finalize())) as FactHash;
		const { shard, rest } = await commit_temp_to_cas(deps, tmp_path, facts_dir, hash, options);
		return {
			hash,
			size,
			placement: { kind: 'disk', external_url: mint_file_fact_url(shard, rest) }
		};
	} finally {
		blake3.free();
		try {
			reader.releaseLock();
		} catch {
			// not expected: `releaseLock` doesn't throw
		}
	}
};

/**
 * Write fully-buffered `bytes` to `<facts_dir>/<shard>/<rest>` through an
 * `fsync`ed temp file, and return the `file:` URL for the `fact` row's
 * `external_url`. The buffering twin of `stream_fact_to_disk`.
 *
 * @param hash - the hash of `bytes`, which is not checked against them
 * @throws FactStorageFullError on an `ENOSPC` or `EDQUOT` from any step on disk
 */
export const write_fact_bytes_to_disk = async (
	deps: Pick<FactDiskStorageDeps, 'mkdir' | 'rename' | 'remove' | 'write_file' | 'fsync'>,
	facts_dir: string,
	hash: FactHash,
	bytes: Uint8Array,
	options?: FactDiskWriteOptions
): Promise<FileFactUrl> => {
	const tmp_dir = join(facts_dir, FACT_TMP_DIRNAME);
	const tmp_path = join(tmp_dir, `${generate_random_base64url(16)}.tmp`);

	// Write the temp first (mapping disk-full), then publish — the same
	// write-then-commit shape as the streaming twin.
	try {
		await deps.mkdir(tmp_dir, { recursive: true });
		await deps.write_file(tmp_path, bytes);
	} catch (err) {
		await deps.remove(tmp_path).catch(() => undefined);
		throw to_disk_write_error(err, options?.log);
	}
	const { shard, rest } = await commit_temp_to_cas(deps, tmp_path, facts_dir, hash, options);
	return mint_file_fact_url(shard, rest);
};

/**
 * Read a disk-backed fact's bytes, addressed by its row's `file:<shard>/<rest>`
 * `external_url`. The bytes are not checked against any hash: verify them with
 * `fact_hash_verify`, as `PgFactStore.get` does.
 *
 * @throws Error when `url` is not a `file:<shard>/<rest>` URL
 *   (`parse_file_fact_url`), before any disk access, or when the read fails
 */
export const read_fact_bytes_from_disk = async (
	deps: Pick<FactDiskStorageDeps, 'read_file'>,
	facts_dir: string,
	url: string
): Promise<Uint8Array> => {
	const parsed = parse_file_fact_url(url);
	if (!parsed) throw new Error('invalid file fact url');
	return deps.read_file(join(facts_dir, parsed.shard, parsed.rest));
};

/**
 * Remove the temp files a hard crash (SIGKILL, OOM, host crash) left under
 * `<facts_dir>/.tmp/` mid-write, and return how many. The writers above remove
 * their own on a failure they can catch. Call it on startup and on an interval.
 *
 * Only a `.tmp` file last modified more than `max_age_ms` ago is removed, so an
 * upload in flight keeps its own unless it stalls that long. One whose `stat`
 * reports no `mtime_ms` is left.
 *
 * Never throws: a `.tmp/` directory that can't be listed, a missing one
 * included, returns 0 with no log. A file whose remove fails is logged at `warn` and
 * skipped. So is one whose `stat` throws, but Node's `stat` answers `null` for any
 * failure, and that is skipped with no log. Twin of the Rust `sweep_orphan_temps`.
 *
 * @param options.max_age_ms - defaults to `FACT_TMP_ORPHAN_MAX_AGE_MS`
 */
export const sweep_orphan_temps = async (
	deps: Pick<FactDiskStorageDeps, 'readdir' | 'stat' | 'remove'>,
	facts_dir: string,
	options?: { max_age_ms?: number; log?: Pick<Logger, 'warn'> }
): Promise<number> => {
	const max_age_ms = options?.max_age_ms ?? FACT_TMP_ORPHAN_MAX_AGE_MS;
	const tmp_dir = join(facts_dir, FACT_TMP_DIRNAME);
	let entries: Array<string>;
	try {
		entries = await deps.readdir(tmp_dir);
	} catch {
		return 0; // usually no `.tmp/` yet, since no upload has spilled
	}
	const cutoff = Date.now() - max_age_ms;
	let removed = 0;
	for (const entry of entries) {
		if (!entry.endsWith('.tmp')) continue;
		const path = join(tmp_dir, entry);
		try {
			const info = await deps.stat(path);
			// Unknown age (missing file, or a runtime that doesn't report mtime) →
			// leave it; never reap something we can't prove is stale.
			if (!info || info.mtime_ms === undefined || info.mtime_ms >= cutoff) continue;
			await deps.remove(path);
			removed++;
		} catch (err) {
			options?.log?.warn(`sweep_orphan_temps: failed to reap ${path}:`, to_error_message(err));
		}
	}
	return removed;
};

/**
 * Publish a written temp file into the CAS at `<facts_dir>/<shard>/<rest>`:
 * `fsync`, then an atomic `rename` over a file already there (the module
 * comment has why). A reader holding the old file open keeps reading the old
 * inode. On any failure the temp is removed, and an `ENOSPC` or `EDQUOT` is
 * thrown as `FactStorageFullError`.
 */
const commit_temp_to_cas = async (
	deps: Pick<FactDiskStorageDeps, 'mkdir' | 'rename' | 'remove' | 'fsync'>,
	tmp_path: string,
	facts_dir: string,
	hash: FactHash,
	options: FactDiskWriteOptions | undefined
): Promise<{ shard: string; rest: string }> => {
	const { shard, rest } = fact_disk_path(hash);
	const final_path = join(facts_dir, shard, rest);
	try {
		await deps.fsync(tmp_path);
		await deps.mkdir(join(facts_dir, shard), { recursive: true });
		await deps.rename(tmp_path, final_path);
	} catch (err) {
		await deps.remove(tmp_path).catch(() => undefined);
		throw to_disk_write_error(err, options?.log);
	}
	return { shard, rest };
};

/**
 * What a failed disk write throws: `FactStorageFullError` for an `ENOSPC` or `EDQUOT`,
 * logged here so that a route answering 507 needn't, and any other error as it is.
 */
const to_disk_write_error = (err: unknown, log: FactDiskWriteOptions['log']): unknown => {
	if (!is_storage_full_error(err)) return err;
	log?.error('fact storage is full', err);
	return new FactStorageFullError(err);
};

/** Concatenate buffered chunks into a single `Uint8Array` of `total` bytes. */
const concat_chunks = (chunks: Array<Uint8Array>, total: number): Uint8Array => {
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.length;
	}
	return out;
};
