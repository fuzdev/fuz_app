import '../assert_dev_env.ts';

/**
 * Server-Sent Events from a spawned test backend, over a streaming `fetch`.
 * `testing/sse_round_trip.ts` is the in-process suite, over the same frame reader.
 *
 * @module
 */

import { create_sse_frame_reader } from './sse_frame_reader.ts';

export interface SseTransportOptions {
	/** Base URL the backend is reachable at — e.g. `http://localhost:1178`. */
	readonly base_url: string;
	/** SSE endpoint path on the backend (e.g. `/api/admin/audit/stream`). */
	readonly sse_path: string;
	/**
	 * The `Cookie` header's `name=value` pairs, as `FetchTransport.cookies` returns them. When
	 * empty, no `Cookie` is sent, and a stream that needs a session refuses the connect.
	 */
	readonly cookies: ReadonlyArray<string>;
	/**
	 * The request's `Origin`.
	 *
	 * @default base_url
	 */
	readonly origin?: string;
	/**
	 * The timeout of a `read_frame` or `wait_for_close` that passes none.
	 *
	 * @default 2000
	 */
	readonly default_timeout_ms?: number;
}

/** An open SSE stream. */
export interface SseTransport {
	/** The headers of the response that opened the stream. */
	readonly headers: Headers;
	/**
	 * Read the next frame (`SseFrameReader.read_frame`). Throws on a timeout, or when the stream
	 * ends or fails first.
	 */
	read_frame: (timeout_ms?: number) => Promise<string>;
	/**
	 * Wait for the server to close the stream, as a revocation does. `false` on a timeout, and
	 * also when the connection is reset (`SseFrameReader.wait_for_close`).
	 */
	wait_for_close: (timeout_ms?: number) => Promise<boolean>;
	/** Close the stream from the client's side. Safe to call when already closed. */
	close: () => Promise<void>;
}

/**
 * Open an SSE stream at `base_url` + `sse_path`, resolving once the response headers arrive.
 * That wait has no timeout of its own.
 *
 * @throws Error if the request fails, or the response isn't a 2xx `text/event-stream` with a body
 */
export const create_sse_transport = async (options: SseTransportOptions): Promise<SseTransport> => {
	const { base_url, sse_path, cookies, origin, default_timeout_ms } = options;

	const url = `${base_url}${sse_path}`;
	const headers: Record<string, string> = {
		Accept: 'text/event-stream',
		Origin: origin ?? base_url
	};
	if (cookies.length > 0) headers.Cookie = cookies.join('; ');

	const res = await fetch(url, { method: 'GET', headers });
	if (!res.ok) {
		throw new Error(`SSE connect to ${url} failed: status ${res.status}`);
	}
	const content_type = res.headers.get('Content-Type');
	if (!content_type?.includes('text/event-stream')) {
		throw new Error(`SSE connect to ${url}: unexpected Content-Type ${content_type}`);
	}
	if (!res.body) {
		throw new Error(`SSE connect to ${url}: response has no body`);
	}

	const { read_frame, wait_for_close, cancel } = create_sse_frame_reader(
		res.body.getReader(),
		default_timeout_ms
	);
	return { headers: res.headers, read_frame, wait_for_close, close: cancel };
};
