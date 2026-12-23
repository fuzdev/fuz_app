/**
 * The byte budget of the frames waiting to be written to one connection — a
 * WebSocket or an SSE stream.
 *
 * A producer never waits on a recipient: a broadcast is synchronous and called
 * from anywhere, so a client that stopped reading makes the server hold what it
 * has not taken. `OutboundBudget` is the bound on that, and it is accounting
 * only — its owner holds the frames and decides what "waiting" means for its
 * connection (`WsOutboundWriter` for a WebSocket, `create_sse_stream` for an SSE stream).
 *
 * Twin of the Rust spine's outbound queue (`fuz_realtime/src/outbound_queue.rs`), with the
 * same charge and the same rule.
 *
 * @module
 */

/**
 * What a waiting frame is charged against its budget on top of its payload bytes, so a
 * frame with little or no payload is not free: a budget of `B` never holds more than `B`
 * divided by this many frames, or one if that is more. A fixed charge, not a measurement
 * of memory use.
 */
export const OUTBOUND_FRAME_OVERHEAD_BYTES = 64;

/** What was waiting when a frame did not fit its connection's budget. */
export interface OutboundOverflow {
	/** Payload bytes waiting, without the per-frame overhead the budget also charges. */
	queued_bytes: number;
	/** Frames waiting. */
	queued_frames: number;
	/** Payload bytes of the frame that did not fit, without its overhead. */
	frame_bytes: number;
}

/**
 * The accounting for one connection's waiting frames, each charged its payload bytes plus
 * `OUTBOUND_FRAME_OVERHEAD_BYTES`. `admit` has the rule.
 */
export class OutboundBudget {
	readonly max_bytes: number;

	#bytes = 0;
	#frames = 0;

	/**
	 * @param max_bytes - the budget, in bytes; `0` admits one frame at a time
	 * @throws Error when `max_bytes` is not a non-negative safe integer
	 */
	constructor(max_bytes: number) {
		if (!Number.isSafeInteger(max_bytes) || max_bytes < 0) {
			throw new Error(`OutboundBudget: max_bytes must be a non-negative integer, got ${max_bytes}`);
		}
		this.max_bytes = max_bytes;
	}

	/** Payload bytes waiting, without the per-frame overhead. */
	get queued_bytes(): number {
		return this.#bytes;
	}

	/** Frames waiting. */
	get queued_frames(): number {
		return this.#frames;
	}

	/**
	 * Charge a frame of `frame_bytes` payload bytes if it fits: when nothing is
	 * waiting, or when the charges waiting plus its own stay within the budget.
	 * So one frame larger than the whole budget is still deliverable.
	 *
	 * @param frame_bytes - the frame's payload length in UTF-8 bytes
	 * @returns whether the frame was admitted and charged
	 */
	admit(frame_bytes: number): boolean {
		if (
			this.#frames !== 0 &&
			this.#bytes + frame_bytes + (this.#frames + 1) * OUTBOUND_FRAME_OVERHEAD_BYTES >
				this.max_bytes
		) {
			return false;
		}
		this.#bytes += frame_bytes;
		this.#frames++;
		return true;
	}

	/**
	 * Free the charge of one admitted frame that is no longer waiting. Nothing checks the
	 * call: a second one for a frame, or one after `clear`, leaves the counts too low.
	 *
	 * @param frame_bytes - the payload length the frame was admitted with
	 */
	release(frame_bytes: number): void {
		this.#bytes -= frame_bytes;
		this.#frames--;
	}

	/** Free every charge, for an owner that discarded what was waiting. */
	clear(): void {
		this.#bytes = 0;
		this.#frames = 0;
	}

	/** What is waiting, for the log line of a frame that did not fit. */
	to_overflow(frame_bytes: number): OutboundOverflow {
		return { queued_bytes: this.#bytes, queued_frames: this.#frames, frame_bytes };
	}
}
