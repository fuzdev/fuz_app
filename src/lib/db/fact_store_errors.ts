/**
 * Typed errors thrown by `PgFactStore`'s puts, so an upload route can answer `413`
 * or `507`. The Rust twins are `FactError::PayloadTooLarge` and `::StorageFull`
 * (`fuz_fact/src/error.rs`).
 *
 * @module
 */

/**
 * A streamed body passed a byte cap. Thrown by `PgFactStore.put_stream` once the
 * bytes read pass its `max_bytes` or, with no `disk_root`, the store's embedded
 * threshold. A consumer route maps this to `413`.
 */
export class FactPayloadTooLargeError extends Error {
	/** Bytes read when the cap tripped, the chunk that passed it included. */
	readonly bytes_read: number;
	/** The cap exceeded: `put_stream`'s `max_bytes`, or the embedded threshold. */
	readonly max_bytes: number;
	constructor(bytes_read: number, max_bytes: number) {
		super(`payload too large: read ${bytes_read} bytes, exceeds ${max_bytes} byte limit`);
		this.name = 'FactPayloadTooLargeError';
		this.bytes_read = bytes_read;
		this.max_bytes = max_bytes;
	}
}

/**
 * The disk is full (`ENOSPC`). Thrown by `PgFactStore.put` and `put_stream` when
 * any step of the disk write fails for lack of space, with the filesystem's error
 * as its `cause`. A consumer route maps this to `507`, and needn't log it: the store
 * has, when it was given a `log`.
 */
export class FactStorageFullError extends Error {
	constructor(cause?: unknown) {
		super('storage_full', cause === undefined ? undefined : { cause });
		this.name = 'FactStorageFullError';
	}
}

/** Whether a thrown value is a Node filesystem `ENOSPC` (no space left on device), by its `code`. */
export const is_enospc_error = (err: unknown): boolean =>
	typeof err === 'object' &&
	err !== null &&
	'code' in err &&
	(err as { code?: unknown }).code === 'ENOSPC';
