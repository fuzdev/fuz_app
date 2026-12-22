import '../assert_dev_env.ts';

/**
 * Raw-socket HTTP/1.1 exchanges, for tests that need to control exactly which
 * bytes reach the server.
 *
 * `fetch` frames a request itself and sends all of it, so some server
 * behaviors can't be reached through it: what a server does with two requests
 * in one write, with duplicate or malformed headers, with a request head whose
 * body never follows, or with a chunked body that is never terminated. This
 * writes caller-built bytes over `node:net` and reads what the server sends:
 * one whole response, parsed, or an error saying what came instead
 * (`raw_http_send`), or every byte until the close (`raw_http_exchange`), for a
 * request that may get several responses or none.
 *
 * Everything is `latin1`-decoded, so a string's length is its byte length.
 *
 * Plain TCP only: an `https:` URL is not spoken to over TLS, and the host must
 * be a name or an IPv4 address — a bracketed IPv6 literal does not connect.
 *
 * @module
 */

import { connect } from 'node:net';

/**
 * The read window a raw exchange gets by default in the cross suites. The
 * server holds every byte it will get when the wait starts, so a backend that
 * answers on what it has answers at once, and one that waits for more runs the
 * whole window.
 */
export const RAW_HTTP_READ_TIMEOUT_MS = 2000;

/** What a raw exchange read back, and how it ended. */
export interface RawHttpExchange {
	/** Every byte the server sent, `latin1`-decoded. */
	readonly received: string;
	/**
	 * `true` when the connection ended before the exchange stopped reading —
	 * the server closed it, or it never opened (a refused or unresolvable
	 * address reads as closed, with nothing received).
	 */
	readonly closed_by_server: boolean;
}

/** Options for `raw_http_exchange`. */
export interface RawHttpExchangeOptions {
	/** How long to read before giving up on the server. */
	readonly read_timeout_ms: number;
}

/** One parsed HTTP/1.1 response. */
export interface RawHttpResponse {
	readonly status: number;
	/** Response headers, names lowercased; a repeated name keeps its last value. */
	readonly headers: Readonly<Record<string, string>>;
	/** The response body, with any chunked framing removed. */
	readonly body: string;
}

/**
 * Open a raw TCP socket to `base_url`, write `request_bytes` once, and collect
 * what the server sends back until it closes the connection or
 * `read_timeout_ms` elapses. For the one response to a request, use
 * `raw_http_send`, which doesn't wait for the close.
 *
 * Write errors are swallowed: a server that refuses a request and closes
 * mid-upload surfaces as `EPIPE` / `ECONNRESET` on the unfinished write, and
 * what a caller asserts on is what was read back. A write error also ends the
 * socket, so bytes the server sent just before it can go unread — a caller
 * that needs to read a refusal reliably sends nothing the server will leave
 * unread.
 *
 * @param base_url - the server's base URL; only its host and port are used
 * @param request_bytes - the bytes to send, `latin1`-encoded
 */
export const raw_http_exchange = async (
	base_url: string,
	request_bytes: string,
	options: RawHttpExchangeOptions
): Promise<RawHttpExchange> => {
	const { received, closed_by_server } = await exchange_bytes(
		base_url,
		request_bytes,
		options.read_timeout_ms,
		() => false
	);
	return { received, closed_by_server };
};

/**
 * `raw_http_exchange`, also stopping once `is_done` says what has arrived is
 * enough, and saying whether the socket failed (`failed`), since a reset
 * closes a connection too.
 */
const exchange_bytes = (
	base_url: string,
	request_bytes: string,
	read_timeout_ms: number,
	is_done: (received: string) => boolean
): Promise<RawHttpExchange & { readonly failed: boolean }> =>
	new Promise((resolve) => {
		const url = new URL(base_url);
		const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
		const socket = connect({ host: url.hostname, port });
		let received = '';
		let failed = false;
		let settled = false;
		const finish = (closed_by_server: boolean): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			resolve({ received, closed_by_server, failed });
		};
		const timer = setTimeout(() => finish(false), read_timeout_ms);
		socket.setEncoding('latin1');
		socket.on('connect', () => socket.write(request_bytes, 'latin1'));
		socket.on('data', (chunk: string) => {
			received += chunk;
			if (is_done(received)) finish(false);
		});
		// EPIPE/ECONNRESET on a mid-write close is expected
		socket.on('error', () => {
			failed = true;
		});
		socket.on('close', () => finish(true));
	});

/** Options for `raw_http_send`. */
export interface RawHttpSendOptions {
	/**
	 * How long to wait for the whole response.
	 *
	 * @default RAW_HTTP_READ_TIMEOUT_MS
	 */
	readonly read_timeout_ms?: number;
}

/** A whole response, with the bytes it was parsed from. */
export interface RawHttpAnswer extends RawHttpResponse {
	/**
	 * Every byte read, `latin1`-decoded — for a header the parsed `headers` keep
	 * only the last value of (`raw_http_header_values`).
	 */
	readonly received: string;
}

/**
 * Write `request_bytes` to a fresh raw socket and read the one response the
 * server must answer with, whether or not it then keeps the connection open.
 *
 * A response is whole by its own framing: `Content-Length`, chunked, or no body
 * at all (the answer to a `HEAD`, a `1xx`, `204` or `304`). One with none of
 * those is read to the close.
 *
 * It stops at the first whole response, a `1xx` included, so a second one, or
 * bytes past the first, go unseen, and a request the server may rightly leave
 * unanswered fails here: check those with `raw_http_exchange`.
 *
 * @param base_url - the server's base URL; only its host and port are used
 * @param request_bytes - the bytes to send, `latin1`-encoded (`raw_http_request` frames one request)
 * @param options - how long to wait
 * @returns the response, and the bytes it was read from
 * @throws Error naming the request line and quoting what arrived, when no whole
 *   response did: the connection was refused, closed or reset first, or the
 *   read timed out
 */
export const raw_http_send = async (
	base_url: string,
	request_bytes: string,
	options: RawHttpSendOptions = {}
): Promise<RawHttpAnswer> => {
	const { read_timeout_ms = RAW_HTTP_READ_TIMEOUT_MS } = options;
	const head_request = is_head_request(request_bytes);
	const { received, closed_by_server, failed } = await exchange_bytes(
		base_url,
		request_bytes,
		read_timeout_ms,
		(so_far) => parse_first_response(so_far, head_request)?.framed ?? false
	);
	const parsed = parse_first_response(received, head_request);
	// a response nothing frames is whole only once the connection has closed, and not by a reset
	if (parsed && (parsed.framed || (closed_by_server && !failed))) {
		return { ...parsed.response, received };
	}
	const request_line = request_bytes.split('\r\n', 1)[0]!.slice(0, 200);
	throw new Error(
		`expected a whole response to \`${request_line}\`: ` +
			(closed_by_server
				? received
					? `the server ${failed ? 'reset' : 'closed'} the connection first`
					: 'connection refused or closed before any response'
				: `none arrived within ${read_timeout_ms}ms, so the server may be waiting for more ` +
					'of the request') +
			`. Received: ${received ? received.slice(0, 200) : 'nothing'}`
	);
};

/** One request for `raw_http_request`: its request line, header lines, and body. */
export interface RawHttpRequest {
	/** The request method. */
	readonly method: string;
	/** Request target, e.g. `/api/rpc`. */
	readonly path: string;
	/**
	 * The `Host` to send — a base URL's `host` — or `null` to write no `Host`
	 * line of its own, for a request whose `header_lines` carry the `Host`
	 * lines it means to send.
	 */
	readonly host: string | null;
	/**
	 * The header lines after `Host`, each `Name: value`, written in order and
	 * as given — a name may repeat, which is what `fetch` cannot send. Nothing
	 * is defaulted: no `Origin`, no `Connection`, no credential.
	 */
	readonly header_lines: ReadonlyArray<string>;
	/**
	 * The body, `latin1` (one character a byte). When given, `Content-Length`
	 * is written after the header lines.
	 */
	readonly body?: string;
}

/**
 * Frame an HTTP/1.1 request from its header lines: the request line, `Host`
 * (unless `host` is `null`), each line of `header_lines`, `Content-Length` when there is a body, the
 * blank line, the body.
 *
 * The lines go out as written. A CR or LF inside one ends it early, so a
 * caller that puts one there means to split the line.
 *
 * @param request - the method, target, host, header lines and body
 * @returns the request's bytes, for `raw_http_send` or `raw_http_exchange`
 */
export const raw_http_request = (request: RawHttpRequest): string => {
	const { method, path, host, header_lines, body } = request;
	return (
		`${method} ${path} HTTP/1.1\r\n` +
		(host === null ? '' : `Host: ${host}\r\n`) +
		header_lines.map((line) => `${line}\r\n`).join('') +
		(body === undefined ? '' : `Content-Length: ${body.length}\r\n`) +
		'\r\n' +
		(body ?? '')
	);
};

/**
 * Every value of one header in the first response of a raw byte stream, in
 * the order the server wrote them — `raw_http_parse_response` keeps only the
 * last, which loses all but one `Set-Cookie`.
 *
 * @param raw - the bytes read so far, `latin1`-decoded
 * @param name - the header name, in any case
 * @returns the header's values, outer whitespace stripped; `[]` when the head is incomplete or carries none
 */
export const raw_http_header_values = (raw: string, name: string): Array<string> => {
	const head_end = raw.indexOf('\r\n\r\n');
	if (head_end === -1) return [];
	const lower_name = name.toLowerCase();
	const values: Array<string> = [];
	for (const line of raw.slice(0, head_end).split('\r\n').slice(1)) {
		const colon = line.indexOf(':');
		if (colon > 0 && line.slice(0, colon).trim().toLowerCase() === lower_name) {
			values.push(line.slice(colon + 1).trim());
		}
	}
	return values;
};

/** Lowercased names of the headers `raw_http_send_head` writes itself. */
const SEND_HEAD_WRITTEN_HEADERS: ReadonlyArray<string> = ['host', 'content-length'];

/** One head-only request for `raw_http_send_head`: where it goes and what it declares. */
export interface RawHttpHeadRequest {
	/**
	 * The request method.
	 *
	 * @default 'POST'
	 */
	readonly method?: string;
	/** Request path, e.g. `/api/rpc`. */
	readonly path: string;
	/**
	 * Request headers beyond `Host` and `Content-Length`, which the helper
	 * writes from `host` and `content_length` — naming either here, in any
	 * casing, throws. Nothing else is
	 * defaulted — no `Origin`, no credential — so a request carries exactly
	 * what the caller names.
	 */
	readonly headers: Readonly<Record<string, string>>;
	/** The `Content-Length` to declare; no body byte is sent. */
	readonly content_length: number;
	/**
	 * The `Host` to send, for a probe of a server's host check.
	 *
	 * @default the host of `base_url`
	 */
	readonly host?: string;
	/**
	 * How long to wait for the response.
	 *
	 * @default RAW_HTTP_READ_TIMEOUT_MS
	 */
	readonly read_timeout_ms?: number;
}

/**
 * Send a request head declaring `content_length` body bytes and none of them,
 * then read the one response the server must answer with — the probe for a
 * request the server refuses on its declared length (an over-cap body's `413`).
 *
 * Sending the body instead races the refusal: a server that answers from the
 * head and closes with the upload unread can fail the client's write
 * (`EPIPE`) and lose the response it did send, while one that keeps the
 * connection until the declared body arrives never closes at all. So nothing
 * the server will leave unread is sent, and the read stops at the first whole
 * response rather than at the close.
 *
 * Withholding the body also pins *where* the refusal is made. A server that
 * reads the body before refusing waits for bytes that never arrive and fails
 * the probe on its read timeout; one that carries no cap on the route does the
 * same, or answers whatever the head alone decides. That makes this the wrong
 * tool for a request whose verdict needs body bytes — an under-cap body, an
 * empty one, a chunked upload.
 *
 * @param base_url - the server's base URL; only its host and port are used
 * @param request - the method, path, headers and declared length to send
 * @returns the response, and the bytes it was read from
 * @throws Error when `request.headers` names `Host` or `Content-Length`, when
 * a header name or value or the host holds a CR or LF, or
 * when no whole response arrives (`raw_http_send`) — on the read timeout, a
 * server waiting for the body it should have refused without
 */
export const raw_http_send_head = async (
	base_url: string,
	request: RawHttpHeadRequest
): Promise<RawHttpAnswer> => {
	const {
		method = 'POST',
		path,
		headers,
		content_length,
		host = new URL(base_url).host,
		read_timeout_ms = RAW_HTTP_READ_TIMEOUT_MS
	} = request;
	// a caller-named `Host` or `Content-Length` would replace the helper's line,
	// be dropped under it, or go out beside it as a second one, so the request
	// would no longer be the one the caller describes
	const collision = Object.keys(headers).find((name) =>
		SEND_HEAD_WRITTEN_HEADERS.includes(name.toLowerCase())
	);
	if (collision !== undefined) {
		throw new Error(
			`raw_http_send_head writes Host and Content-Length itself; drop '${collision}' from ` +
				'`headers` and set them through `host` and `content_length`'
		);
	}
	// a CR or LF would end the line early and smuggle a header or a request in
	const broken = [host, ...Object.entries(headers).flat()].find((text) => /[\r\n]/.test(text));
	if (broken !== undefined) {
		throw new Error(
			`raw_http_send_head: a CR or LF in a header name or value or the host: ${JSON.stringify(broken)}`
		);
	}
	const header_lines = raw_http_header_lines({
		Host: host,
		...headers,
		'Content-Length': String(content_length)
	});
	return raw_http_send(base_url, `${method} ${path} HTTP/1.1\r\n${header_lines}\r\n`, {
		read_timeout_ms
	});
};

/**
 * Render request headers as raw HTTP/1.1 header lines, each ending in CRLF.
 *
 * @param headers - header names to values, sent in iteration order
 * @returns the lines, concatenated
 */
export const raw_http_header_lines = (headers: Record<string, string>): string =>
	Object.entries(headers)
		.map(([name, value]) => `${name}: ${value}\r\n`)
		.join('');

/**
 * Parse a response body as JSON.
 *
 * @param body - the body text
 * @returns the parsed value, or `undefined` when the body is not JSON
 */
export const raw_http_parse_json = (body: string): unknown => {
	try {
		return JSON.parse(body);
	} catch {
		return undefined;
	}
};

/**
 * The REST error code of a response body — its `error` member — or `null`
 * for a body that names none (not JSON, no `error` string).
 *
 * @param response - the parsed response
 */
export const raw_http_error_code = (response: RawHttpResponse): string | null => {
	const body = raw_http_parse_json(response.body) as { error?: unknown } | undefined;
	return typeof body?.error === 'string' ? body.error : null;
};

/**
 * Count HTTP response status lines in a raw byte stream. Deliberately
 * **unanchored** (no `^`/`m`): a second pipelined response is concatenated
 * straight after the first response's body, which carries no trailing newline,
 * so a line-anchored match would miss it — and missing a smuggled second
 * response is a silent false negative. It counts exactly the status lines as
 * long as no response header or body contains the literal `HTTP/1.x NNN`.
 */
export const raw_http_count_responses = (raw: string): number =>
	(raw.match(/HTTP\/1\.[01] \d{3}/g) ?? []).length;

/** The status code of the first HTTP response in a raw byte stream, or `null` if none. */
export const raw_http_first_status = (raw: string): number | null => {
	const match = /HTTP\/1\.[01] (\d{3})/.exec(raw);
	return match ? Number(match[1]) : null;
};

/**
 * Remove chunked framing from a body.
 *
 * @returns the decoded body, or `null` when the terminating chunk hasn't arrived or a size is malformed
 */
const decode_chunked = (raw: string): string | null => {
	let body = '';
	let offset = 0;
	for (;;) {
		const line_end = raw.indexOf('\r\n', offset);
		if (line_end === -1) return null;
		// a chunk-size line may carry `;extension`s after the hex size
		const hex_size = /^[0-9a-f]+/i.exec(raw.slice(offset, line_end))?.[0];
		if (hex_size === undefined) return null;
		const size = Number.parseInt(hex_size, 16);
		const data_start = line_end + 2;
		// the last chunk is followed by optional trailers and an empty line
		if (size === 0) return raw.includes('\r\n\r\n', line_end) ? body : null;
		if (raw.length < data_start + size + 2) return null;
		body += raw.slice(data_start, data_start + size);
		offset = data_start + size + 2;
	}
};

/**
 * Parse the first response in a raw byte stream, once all of it has arrived.
 *
 * The body is delimited by `Transfer-Encoding: chunked` or `Content-Length`.
 * A response carrying neither is delimited by the connection closing, which
 * the bytes alone don't show, so its body is whatever followed the head.
 *
 * The answer to a `HEAD`, and a `1xx`, `204` or `304`, has no body whatever its
 * framing headers say (RFC 9112 §6.3): its body is whatever followed the head,
 * which a conforming server leaves empty.
 *
 * @param raw - the bytes read so far, `latin1`-decoded
 * @param options - `head_request`: the request was a `HEAD`
 * @returns the response, or `null` when the head or the framed body is incomplete
 */
export const raw_http_parse_response = (
	raw: string,
	options?: { readonly head_request?: boolean }
): RawHttpResponse | null =>
	parse_first_response(raw, options?.head_request ?? false)?.response ?? null;

/** Whether a request's bytes open with a `HEAD` request line. */
const is_head_request = (request_bytes: string): boolean => request_bytes.startsWith('HEAD ');

/** Whether a response with `status` never carries a body. */
const is_bodiless_status = (status: number): boolean =>
	(status >= 100 && status < 200) || status === 204 || status === 304;

/**
 * `raw_http_parse_response`, saying also whether the bytes alone show the
 * response is whole — `framed` is `false` for one the connection's close
 * delimits.
 */
const parse_first_response = (
	raw: string,
	head_request: boolean
): { readonly response: RawHttpResponse; readonly framed: boolean } | null => {
	const head_end = raw.indexOf('\r\n\r\n');
	if (head_end === -1) return null;
	const [status_line, ...header_lines] = raw.slice(0, head_end).split('\r\n');
	const status_match = /^HTTP\/1\.[01] (\d{3})/.exec(status_line!);
	if (!status_match) return null;
	const headers: Record<string, string> = {};
	for (const line of header_lines) {
		const colon = line.indexOf(':');
		if (colon <= 0) continue;
		headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
	}
	const status = Number(status_match[1]);
	const rest = raw.slice(head_end + 4);
	if (head_request || is_bodiless_status(status)) {
		return { response: { status, headers, body: rest }, framed: true };
	}
	if (headers['transfer-encoding']?.toLowerCase().includes('chunked')) {
		const body = decode_chunked(rest);
		return body === null ? null : { response: { status, headers, body }, framed: true };
	}
	const content_length = headers['content-length'];
	if (content_length !== undefined) {
		const length = Number(content_length);
		if (!Number.isSafeInteger(length) || length < 0 || rest.length < length) return null;
		return { response: { status, headers, body: rest.slice(0, length) }, framed: true };
	}
	return { response: { status, headers, body: rest }, framed: false };
};
