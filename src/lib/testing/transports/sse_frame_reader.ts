import '../assert_dev_env.ts';

/**
 * Reads Server-Sent Events frames off a byte stream, with timeouts. The in-process SSE suite
 * reads a Hono `Response.body` through it, and `transports/sse_transport.ts` a streaming
 * `fetch` body.
 *
 * @module
 */

const SSE_FRAME_READ_TIMEOUT_MS = 2000;

/** Reads the frames of one stream. Create one with `create_sse_frame_reader`. */
export interface SseFrameReader {
	/**
	 * Read the next frame as raw text, up to its `\n\n` and without it. A comment, such as the
	 * `: connected` that fuz_app's streams open with, is a frame too. `timeout_ms` bounds each
	 * read of the stream, not the whole call. Throws when a read times out, or when the stream
	 * ends or fails before a whole frame arrives.
	 */
	read_frame: (timeout_ms?: number) => Promise<string>;
	/**
	 * Wait for the server to close the stream: `true` once it has, `false` if it is still open
	 * after `timeout_ms`, or at once if a read fails, such as on a connection reset. Frames that
	 * arrive meanwhile are kept for `read_frame`.
	 */
	wait_for_close: (timeout_ms?: number) => Promise<boolean>;
	/** Cancel the underlying reader and release its lock. Safe to call when already closed. */
	cancel: () => Promise<void>;
}

/**
 * Create an SSE frame reader over `reader`. Only `\n\n` ends a frame, so a stream that uses
 * `\r\n` line endings never yields one.
 *
 * A read that times out stays in flight and the next call awaits it, so no chunk is lost and
 * the stream stays usable after a timeout.
 *
 * @param default_timeout_ms - the timeout of a call that passes none
 */
export const create_sse_frame_reader = (
	reader: ReadableStreamDefaultReader<Uint8Array>,
	default_timeout_ms = SSE_FRAME_READ_TIMEOUT_MS
): SseFrameReader => {
	const decoder = new TextDecoder();
	let buffer = '';
	let closed = false;
	// the read in flight, kept across a timeout until a pump consumes its result
	let pending: Promise<ReadableStreamReadResult<Uint8Array>> | null = null;

	const cancel = async (): Promise<void> => {
		try {
			await reader.cancel();
		} catch {
			// already closed
		}
		try {
			reader.releaseLock();
		} catch {
			// already released
		}
	};

	/** Buffer the next chunk, or throw after `timeout_ms`. `false` when the stream has ended. */
	const pump_once = async (timeout_ms: number): Promise<boolean> => {
		if (!pending) {
			pending = reader.read();
			// a read nobody awaits any more (its race timed out, then the stream
			// errored) raises no unhandled rejection
			pending.catch(() => {});
		}
		const read = pending;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<{ timed_out: true }>((resolve) => {
			timer = setTimeout(() => resolve({ timed_out: true }), timeout_ms);
		});
		let result: ReadableStreamReadResult<Uint8Array> | { timed_out: true };
		try {
			result = await Promise.race([read, timeout]);
		} catch (e) {
			if (pending === read) pending = null;
			throw e;
		} finally {
			clearTimeout(timer);
		}
		if ('timed_out' in result) {
			throw new Error(`SSE read timed out after ${timeout_ms}ms`);
		}
		// a concurrent pump awaiting the same read consumed its result already
		if (pending !== read) return !closed;
		pending = null;
		if (result.done) {
			closed = true;
			return false;
		}
		buffer += decoder.decode(result.value, { stream: true });
		return true;
	};

	const read_frame = async (timeout_ms = default_timeout_ms): Promise<string> => {
		for (;;) {
			const idx = buffer.indexOf('\n\n');
			if (idx >= 0) {
				const frame = buffer.slice(0, idx);
				buffer = buffer.slice(idx + 2);
				return frame;
			}
			const cont = await pump_once(timeout_ms);
			if (!cont) throw new Error('SSE stream ended before a frame was received');
		}
	};

	const wait_for_close = async (timeout_ms = default_timeout_ms): Promise<boolean> => {
		const deadline = Date.now() + timeout_ms;
		for (;;) {
			if (closed) return true;
			const remaining = deadline - Date.now();
			if (remaining <= 0) return false;
			try {
				await pump_once(Math.min(remaining, timeout_ms));
			} catch {
				return false;
			}
		}
	};

	return { read_frame, wait_for_close, cancel };
};
