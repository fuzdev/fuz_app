/**
 * Request body size limit — rejects an oversized body with `413`, and a
 * `Content-Length` it cannot read with `400`, before auth and validation.
 *
 * The check is on the header first, then on what arrives:
 *
 * - A `Content-Length` that is not a plain run of ASCII digits (`abc`, `-1`,
 *   `+5`, `1e9`, `0x1F4`, empty, or a combined `5, 500`) is refused with `400`
 *   `{error: 'invalid_content_length'}`. A cap cannot be applied to a length
 *   that does not parse.
 *   The runtimes' HTTP parsers answer their own bodiless `400` to most of
 *   these before the application sees them, so this branch is defense in
 *   depth where they do and the refusal where they do not: Node's refuses
 *   them all; Bun hands over a repeated equal header as one combined value
 *   (`50, 50`) and refuses the rest (observed on Node 24.14.1, Bun 1.5.0).
 *   The Rust spine's parser (hyper) refuses a malformed value and differing
 *   repeats, and accepts an equal repeat as the one value.
 * - A request whose `Content-Length` exceeds the cap is refused with `413`
 *   `{error: 'payload_too_large'}`, whatever its method. A digit run of any
 *   length compares as a number, so one too long to represent exactly is over
 *   the cap, never unreadable.
 * - Both refusals answer on the header alone — without touching
 *   `c.req.raw.body` — and carry `Connection: close`, as every refusal here
 *   does.
 * - A request with a well-formed `Content-Length` beside `Transfer-Encoding`,
 *   or with no `Content-Length`, is measured by the bytes that arrive: with
 *   `Transfer-Encoding` the declared length does not frame the body. The body is
 *   read into memory, up to the cap, **before** the next middleware runs
 *   (`buffer_inbound_body`), so that `413` — sent once more than the cap has
 *   been read, the rest unread, with `Connection: close` — also comes ahead of
 *   the origin check, auth and the handler. On a request bound to the server's
 *   in-flight budget the read stops at the first chunk the budget can't hold,
 *   and the request goes on. The Rust spine orders these refusals differently
 *   (`docs/security.md` §Body Size Limiting).
 *   The Node and Bun parsers refuse a request carrying both headers
 *   with their own `400`; hyper accepts one, drops its `Content-Length`,
 *   frames the body as chunked, and closes the connection after the response.
 * - A well-formed `Content-Length` within the cap is trusted to frame the
 *   body, as the runtime's HTTP parser enforces.
 *
 * What the connection does after the header `413` is the runtime's:
 *
 * - **Node** (`@hono/node-server`) closes at once, the body unread. The
 *   `Connection: close` header is what does it: without one the adapter
 *   holds the connection for a drain window and then closes or, the body
 *   untouched and arriving within the window, reads it off and serves the
 *   next request.
 * - **Bun** closes at once, the body unread, honouring the header. An older
 *   Bun kept the connection open: `docs/security.md` §Body Size Limiting has
 *   the version to run.
 *
 * @module
 */

import type { Context, MiddlewareHandler } from 'hono';

import { ERROR_INVALID_CONTENT_LENGTH, ERROR_PAYLOAD_TOO_LARGE } from './error_schemas.ts';
import { buffer_inbound_body } from './json_text.ts';
import type { MiddlewareSpec } from './middleware_spec.ts';
import { body_limit_middleware_shape } from './body_limit_schema.ts';

/** A well-formed `Content-Length` value: one or more ASCII digits and nothing else. */
const CONTENT_LENGTH_DIGITS = /^[0-9]+$/;

/**
 * The `413`. The rest of the body is still on the socket: closing keeps a
 * client still uploading from holding the connection through the runtime's
 * drain.
 */
const payload_too_large = (c: Context): Response =>
	c.json({ error: ERROR_PAYLOAD_TOO_LARGE }, 413, { connection: 'close' });

/**
 * Create the body size limit middleware.
 *
 * On a request bound to the server's in-flight budget
 * (`bind_inbound_json_budget`), a body with no declared length is charged as it
 * is buffered. Past what the budget can hold, the rest goes on unbuffered and
 * the request continues: `read_json_body` answers `server_busy`, and a handler
 * that streams the body itself gets all of it, up to the cap.
 *
 * @param max_size - the largest accepted body, in bytes; a safe integer, `0` or more
 * @returns middleware answering `413` `{error: 'payload_too_large'}` past the cap and `400` `{error: 'invalid_content_length'}` to a `Content-Length` that is not a run of digits
 * @throws Error when `max_size` is not a safe integer `0` or more — a `NaN` cap
 *   compares false against every length and would admit any body
 */
export const create_body_limit_middleware = (max_size: number): MiddlewareHandler => {
	if (!Number.isSafeInteger(max_size) || max_size < 0) {
		throw new Error(
			`create_body_limit_middleware: max_size must be a safe integer 0 or more, got ${max_size}`
		);
	}
	return async (c, next) => {
		const content_length = c.req.header('content-length');
		if (content_length !== undefined) {
			if (!CONTENT_LENGTH_DIGITS.test(content_length)) {
				return c.json({ error: ERROR_INVALID_CONTENT_LENGTH }, 400, { connection: 'close' });
			}
			if (!c.req.header('transfer-encoding')) {
				// `Number` of a digit run is never `NaN`; past exact precision it is
				// still a huge number (or `Infinity`), so it compares as over the cap
				return Number(content_length) > max_size ? payload_too_large(c) : next();
			}
		}
		const { raw } = c.req;
		if (!raw.body) return next();
		const buffered = await buffer_inbound_body(raw, raw.body, max_size);
		if (!buffered) return payload_too_large(c);
		c.req.raw = buffered.request;
		await next();
		if (buffered.past_max_size()) {
			// a handler's own read ran past the cap, whatever it answered
			c.res = undefined;
			c.res = payload_too_large(c);
		}
	};
};

/**
 * Create the body size limit as a middleware spec on every path, so each
 * route's error map carries its `413` and `400`. `create_app_server` mounts it
 * (`AppServerOptions.max_body_size`). An app assembled by hand mounts it ahead of
 * its other middleware.
 *
 * @param max_size - the largest accepted body, in bytes; a safe integer, `0` or more
 * @throws Error when `max_size` is not a safe integer `0` or more
 */
export const create_body_limit_middleware_spec = (max_size: number): MiddlewareSpec => ({
	...body_limit_middleware_shape,
	handler: create_body_limit_middleware(max_size)
});
