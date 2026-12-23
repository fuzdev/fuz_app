/**
 * The Hono middleware that reads and verifies a request's session cookie, and clears
 * one that fails.
 *
 * The cookie is read and written by `auth/session_cookie.ts`, with no framework cookie
 * parser or serializer, so nothing is percent-decoded on the way in or percent-encoded
 * on the way out. A route sets or clears the cookie by returning the line on its success
 * (`route_ok(value, {set_cookie})`), never by writing on the context.
 *
 * @module
 */

import type { MiddlewareHandler } from 'hono';

import type { Keyring } from './keyring.ts';
import { format_session_clear_cookie, parse_session_from_cookies } from './session_cookie.ts';
import {
	EXPECTED_FIRST_SET_COOKIE_KEY,
	SESSION_COOKIE_EXPIRES_AT_KEY,
	SESSION_TOKEN_KEY
} from '../hono_context.ts';
import { get_header_lines } from '../http/header_lines.ts';

/**
 * Create the middleware that verifies the session cookie, puts its token and signed
 * expiry on the context, both `null` without a valid cookie, and clears a cookie that
 * fails verification.
 *
 * It reads no `auth_session` row: `create_request_context_middleware` finds the session
 * by the token. A cookie that verifies but names no live session is not cleared.
 *
 * The clear is a `Set-Cookie` line put on the context's headers before the handler runs,
 * for a cookie that is present and invalid, an empty value (`name=`) included. It is sent
 * whichever credential authenticates the request. Every response built through the
 * context carries it: whatever a route spec answers, the refusals of the middleware
 * behind this one, the 404, and the error handler's answer.
 *
 * A `Set-Cookie` appended later follows it, so a login carrying a stale cookie keeps its
 * new one. One set without appending replaces it.
 *
 * A response built outside the context may carry no clear: a `Response` that a consumer's
 * own middleware or a raw Hono route makes or passes through, or an accepted WebSocket
 * upgrade's. The browser then keeps the stale cookie until a later response clears it. In
 * DEV, `create_dev_set_cookie_check` logs a response that doesn't lead with the clear,
 * accepted upgrades aside.
 *
 * The Rust twin is a response layer (`fuz_http/src/cookie_clear.rs`), which clears on
 * every response that passes it but a `101`.
 *
 * @param session_cookie_name - not checked here: a name outside the RFC 6265 grammar throws on each request whose cookie fails verification (`create_app_server` refuses one at boot)
 * @mutates Hono context - sets `SESSION_TOKEN_KEY` and `SESSION_COOKIE_EXPIRES_AT_KEY`, and for a clear the `Set-Cookie` header and `EXPECTED_FIRST_SET_COOKIE_KEY`
 */
export const create_session_middleware = (
	keyring: Keyring,
	session_cookie_name: string
): MiddlewareHandler => {
	return async (c, next) => {
		const read = await parse_session_from_cookies(
			get_header_lines(c, 'Cookie'),
			keyring,
			session_cookie_name
		);
		const cookie = read.kind === 'valid' ? read.cookie : null;

		// always set, `null` included, so a reader never meets `undefined`
		c.set(SESSION_TOKEN_KEY, cookie?.token ?? null);
		// the signed expiry rides beside it, for the credential deadline
		c.set(SESSION_COOKIE_EXPIRES_AT_KEY, cookie?.expires_at ?? null);

		// Before the handler, so the clear precedes any `Set-Cookie` a success carries,
		// and on the context's headers, never on the finished response: a handler may
		// return one `Response` object to every request, so a line written on it would
		// reach other callers, and a rebuild would take its body.
		// Recorded, so the DEV `Set-Cookie` check can see a response that lost it.
		if (read.kind === 'invalid') {
			const clear = format_session_clear_cookie(session_cookie_name);
			c.header('Set-Cookie', clear, { append: true });
			c.set(EXPECTED_FIRST_SET_COOKIE_KEY, clear);
		}

		await next();
	};
};
