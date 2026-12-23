/**
 * The SSE constants and the keep-alive interval's check, apart from `realtime/sse.ts` so
 * that a module can import them without `hono`, an optional peer.
 *
 * Each constant but `SSE_RESPONSE_HEADERS` has a twin of the same value in the Rust spine's
 * `fuz_realtime/src/sse.rs`.
 *
 * @module
 */

/**
 * The comment a stream writes as it opens. It gets the response headers through a proxy,
 * so the client sees the stream open before the first event.
 */
export const SSE_CONNECTED_COMMENT = `: connected\n\n`;

/**
 * The headers of an SSE response: the four Hono's `streamSSE` sets, then
 * `X-Accel-Buffering: no`, which tells an nginx in front to pass each event on as it is
 * written rather than buffer the stream.
 *
 * The Rust spine's audit stream (`fuz_realtime/src/audit_stream.rs`) sends the same
 * `Content-Type`, `Cache-Control` and `X-Accel-Buffering`.
 */
export const SSE_RESPONSE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
	'Transfer-Encoding': 'chunked',
	'Content-Type': 'text/event-stream',
	'Cache-Control': 'no-cache',
	Connection: 'keep-alive',
	'X-Accel-Buffering': 'no'
});

/**
 * The comment an open SSE stream writes at each keep-alive interval, so a proxy whose read
 * timeout is longer than the interval doesn't cut a quiet stream. `EventSource` ignores
 * comments.
 */
export const SSE_KEEP_ALIVE_COMMENT = `: keepalive\n\n`;

/**
 * How often a stream writes `SSE_KEEP_ALIVE_COMMENT` by default: 15 s, a quarter of
 * nginx's default 60 s read timeout. Counted from the stream's open, whether or not data
 * was written in between.
 */
export const SSE_KEEP_ALIVE_INTERVAL_MS = 15_000;

/** The longest keep-alive interval a timer honors — 2³¹ − 1 ms, about 24.8 days. */
export const SSE_KEEP_ALIVE_INTERVAL_MS_MAX = 2_147_483_647;

/**
 * Throw unless `keep_alive_ms` is a valid `SseStreamOptions.keep_alive_ms`: `undefined`
 * (the default), `null` (off), or a positive number of ms up to
 * `SSE_KEEP_ALIVE_INTERVAL_MS_MAX`.
 *
 * Node runs a timer set to zero, a negative, `NaN`, or anything past the max about every
 * 1 ms.
 *
 * @throws Error when it is a number outside `(0, SSE_KEEP_ALIVE_INTERVAL_MS_MAX]`
 */
export const validate_sse_keep_alive_ms = (keep_alive_ms: number | null | undefined): void => {
	if (keep_alive_ms == null) return;
	if (!(keep_alive_ms > 0 && keep_alive_ms <= SSE_KEEP_ALIVE_INTERVAL_MS_MAX)) {
		throw new Error(
			`SSE keep_alive_ms must be a positive number of ms up to ${SSE_KEEP_ALIVE_INTERVAL_MS_MAX}, or null to turn keep-alives off; got ${keep_alive_ms}`
		);
	}
};

/**
 * The byte budget of the frames waiting in one SSE stream (`realtime/sse.ts` module doc,
 * "Outbound bound").
 *
 * 1 MiB, the default cap on one request body (`DEFAULT_BODY_LIMIT_BYTES`), since an audit
 * row usually comes from one request. It is fixed, and doesn't follow a server's own body
 * limit.
 */
export const SSE_OUTBOUND_QUEUE_BYTES = 1024 * 1024;
