/**
 * SSE (Server-Sent Events) streams for Hono.
 *
 * A route opens a stream with `RouteContext.open_sse`, which calls `create_sse_stream`,
 * and answers with it through `route_sse`.
 *
 * ## Outbound bound
 *
 * `SseStream.send` never waits on its client. An `OutboundBudget` of
 * `SSE_OUTBOUND_QUEUE_BYTES` bounds the frames the response body has not taken yet. A
 * frame's payload is its bytes as written, `data: ` prefix and terminator included.
 *
 * A frame that does not fit **ends the stream**: it is not written, the waiting frames are
 * dropped, the body ends with no final frame, and the stream's `on_close` listeners run.
 * One `warn` line names the stream's account (when the caller passed it) and what was
 * waiting. A client that is reading reconnects and misses the frames in between. A
 * keep-alive comment is a frame like any other, so one that does not fit ends the stream
 * too.
 *
 * The twin of the Rust spine's bound (`fuz_realtime/src/sse.rs`).
 *
 * @module
 */

import type { Context } from 'hono';
import { SSEStreamingApi } from 'hono/streaming';
import { DEV } from 'esm-env';
import type { Logger } from '@fuzdev/fuz_util/log.ts';
import { parse, type AnySchema } from '@fuzdev/fuz_schema/schema.ts';

import { utf8_length } from '../actions/transports.ts';
import { OutboundBudget } from './outbound_budget.ts';
import {
	SSE_CONNECTED_COMMENT,
	SSE_KEEP_ALIVE_COMMENT,
	SSE_KEEP_ALIVE_INTERVAL_MS,
	SSE_OUTBOUND_QUEUE_BYTES,
	validate_sse_keep_alive_ms
} from './sse_constants.ts';

/** An open SSE stream, for a server to write to and close. */
export interface SseStream<T = unknown> {
	/**
	 * Send `data` to the client as one JSON event, without waiting.
	 *
	 * On a stream `create_sse_stream` opened, a frame that does not fit the outbound budget
	 * ends the stream instead (module doc, "Outbound bound"). Data that has no JSON text, or
	 * that `JSON.stringify` throws on, is not sent, and an error is logged. Once the stream
	 * has closed, nothing is sent.
	 */
	send: (data: T) => void;
	/**
	 * Close the stream. A client that is still reading gets what was sent before, and then
	 * the body ends. A second call does nothing.
	 */
	close: () => void;
	/**
	 * Register a listener called when the stream closes, whatever closes it. Called at once
	 * when it has already closed, since a client can leave before the caller registers. A
	 * listener that throws is logged, and the others still run.
	 */
	on_close: (fn: () => void) => void;
}

/** A notification shaped as in JSON-RPC 2.0, without the `jsonrpc` field. */
export interface SseNotification {
	method: string;
	params: unknown;
}

export interface SseStreamOptions {
	/**
	 * The account the stream belongs to, named in the warning logged when the
	 * stream ends on its outbound budget.
	 */
	account_id?: string | null;
	/**
	 * How often the stream writes `SSE_KEEP_ALIVE_COMMENT`, in ms; `null` writes
	 * none. Checked by `validate_sse_keep_alive_ms`.
	 *
	 * @default SSE_KEEP_ALIVE_INTERVAL_MS
	 */
	keep_alive_ms?: number | null;
}

/**
 * Call `on_gone` once the request's `signal` reports that the client of `c` has
 * disconnected, at once if it already has.
 *
 * A runtime cancels a response body only once the handler has returned it. A
 * client that leaves before then — during a credential re-read, say — would
 * otherwise leave a stream that looks live, and that a registry admits, maybe
 * evicting one that is.
 *
 * A handler may first read the signal after an `await`, once the client is gone. That read
 * is already aborted on `@hono/node-server` from 2.1.9, the peer floor, and on Bun.
 */
const watch_client_disconnect = (c: Context, on_gone: () => void): void => {
	// TODO on Deno a signal first read after the client left reads as not aborted, and
	// aborts a moment later: a caller that admits the stream at once admits a dead one
	const { signal } = c.req.raw;
	if (signal.aborted) on_gone();
	else signal.addEventListener('abort', on_gone, { once: true });
};

/** An open SSE stream and the body its response streams, unanswered. */
export interface OpenedSseStream<T> {
	stream: SseStream<T>;
	/**
	 * The response body, to answer with under `SSE_RESPONSE_HEADERS`. Cancelling it closes
	 * the stream.
	 */
	body: ReadableStream<Uint8Array>;
}

/**
 * Open an SSE stream on a request without answering it: the controller, and the response
 * body to answer with. Nothing is written on the context. A route spec's handler calls
 * `RouteContext.open_sse` instead.
 *
 * The stream works from the moment this returns, before any response is built.
 *
 * Register cleanup with `on_close` before handing the stream to anything that counts it:
 * the client may have left already, and after `on_close(pending.unsubscribe)`,
 * `SseRegistry.admit` refuses a stream that is already closed.
 *
 * The caller must `close()` a stream it doesn't answer with: once another response has
 * completed, the client leaving isn't reported. `apply_route_specs` does this for a
 * route's streams.
 *
 * @param c - the request's context, read for its client's disconnect only
 * @throws Error when `options.keep_alive_ms` is out of range
 *   (`validate_sse_keep_alive_ms`)
 */
export const create_sse_stream = <T = unknown>(
	c: Context,
	log: Logger,
	options?: SseStreamOptions
): OpenedSseStream<T> => {
	validate_sse_keep_alive_ms(options?.keep_alive_ms);
	const { promise, resolve } = Promise.withResolvers<void>();
	const close_listeners: Array<() => void> = [];
	let resolved = false;
	let keep_alive_timer: ReturnType<typeof setInterval> | null = null;

	const do_close = (): void => {
		if (resolved) return;
		resolved = true;
		if (keep_alive_timer !== null) {
			clearInterval(keep_alive_timer);
			keep_alive_timer = null;
		}
		resolve();
		for (const fn of close_listeners) {
			try {
				fn();
			} catch (e) {
				log.error('on_close listener threw:', e);
			}
		}
	};

	// the pipe `streamSSE` builds, without its writes on the context
	const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
	const hono_stream = new SSEStreamingApi(writable, readable);

	// charges the frames its response body has not taken yet
	const budget = new OutboundBudget(SSE_OUTBOUND_QUEUE_BYTES);

	// Write one frame within the budget, or end the stream. The write settles
	// once the response body has taken the frame, which frees its charge.
	const write = (frame: string): void => {
		const bytes = utf8_length(frame);
		if (!budget.admit(bytes)) {
			// same line as the Rust spine's registry, so one grep finds either
			log.warn('sse: outbound queue overflow, ending the stream', {
				account_id: options?.account_id ?? null,
				...budget.to_overflow(bytes)
			});
			budget.clear();
			// drops the waiting frames and ends the body; `do_close` runs as its
			// abort listener
			hono_stream.abort();
			do_close();
			return;
		}
		// not `writeSSE`, which puts the data through Hono's HTML callback resolution
		void hono_stream.write(frame).then(() => {
			// once the stream has closed, nothing reads the budget
			if (!resolved && !hono_stream.aborted) budget.release(bytes);
		});
	};
	const stream: SseStream<T> = {
		send(data: T) {
			if (resolved || hono_stream.aborted) return;
			let json: unknown;
			try {
				json = JSON.stringify(data);
			} catch (e) {
				log.error('send failed to serialize data:', e);
				return;
			}
			// `JSON.stringify` gives `undefined` for `undefined`, a function, or a symbol
			if (typeof json !== 'string') {
				log.error('send failed to serialize data:', `${typeof data} has no JSON text`);
				return;
			}
			// JSON.stringify (no space arg) never produces literal newlines,
			// so single-line `data:` framing is safe per the SSE spec.
			write(`data: ${json}\n\n`);
		},
		close: do_close,
		on_close(fn: () => void) {
			if (!resolved) {
				close_listeners.push(fn);
				return;
			}
			try {
				fn();
			} catch (e) {
				log.error('on_close listener threw:', e);
			}
		}
	};
	hono_stream.onAbort(do_close);
	write(SSE_CONNECTED_COMMENT);
	const keep_alive_ms =
		options?.keep_alive_ms === undefined ? SSE_KEEP_ALIVE_INTERVAL_MS : options.keep_alive_ms;
	if (keep_alive_ms !== null && !resolved) {
		keep_alive_timer = setInterval(() => {
			if (resolved || hono_stream.aborted) return;
			write(SSE_KEEP_ALIVE_COMMENT);
		}, keep_alive_ms);
		// a stream left open never holds the process alive on its own
		if (typeof keep_alive_timer === 'object') keep_alive_timer.unref?.();
	}
	// the body ends once the stream closes, as `streamSSE`'s callback ends it
	void promise.then(() => hono_stream.close());
	watch_client_disconnect(c, do_close);

	return { stream, body: hono_stream.responseReadable as ReadableStream<Uint8Array> };
};

/** A push event a server declares, for its surface and for `create_validated_broadcaster`. */
export interface EventSpec {
	method: string;
	params: AnySchema;
	description: string;
	/** Channel this event broadcasts on. Omit for cross-channel events. No broadcast is checked against it. */
	channel?: string;
}

/**
 * Wrap a broadcaster to check each notification against its event spec in DEV. A method
 * with no spec, or `params` its schema refuses or throws on, logs a warning, and the
 * notification is broadcast either way. Outside DEV this returns `broadcaster` itself.
 */
export const create_validated_broadcaster = <T extends SseNotification>(
	broadcaster: { broadcast: (channel: string, data: T) => void },
	event_specs: Array<EventSpec>,
	log: Logger
): { broadcast: (channel: string, data: T) => void } => {
	if (!DEV) {
		return broadcaster;
	}
	const spec_map = new Map(event_specs.map((s) => [s.method, s]));
	return {
		broadcast: (channel: string, data: T) => {
			const spec = spec_map.get(data.method);
			if (!spec) {
				log.warn(`Unknown event method: '${data.method}'`);
			} else {
				try {
					const result = parse(spec.params, data.params);
					if (!result.ok) {
						log.warn(`Params mismatch for '${data.method}':`, result.issues);
					}
				} catch (error) {
					// the schema itself threw, such as from a `transform`
					log.warn(`Params mismatch for '${data.method}':`, error);
				}
			}
			broadcaster.broadcast(channel, data);
		}
	};
};
