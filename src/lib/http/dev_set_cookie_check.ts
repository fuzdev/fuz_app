/**
 * The DEV-only `Set-Cookie` check: an outer middleware that logs a response
 * which does not lead with the `Set-Cookie` line a middleware put on the
 * context for every response.
 *
 * A middleware that writes a line on the context's prepared headers — the
 * session middleware's clear of a stale cookie — records it under
 * `EXPECTED_FIRST_SET_COOKIE_KEY`. Every response built through the context
 * then carries it first: every route result, which the spine emits there,
 * and every middleware and catch layer answering with `c.json` or `c.text`.
 * A response built past the context may not: a consumer's
 * `post_route_middleware`, a `transform_middleware` layer, or a raw Hono route
 * answering with a `Response` it made.
 *
 * An accepted WebSocket upgrade is skipped: `@hono/node-server`'s and
 * `@hono/bun`'s `upgradeWebSocket` return a bodiless `200` placeholder that no
 * client reads. So any bodiless `200` to an `Upgrade: websocket` request goes
 * unchecked.
 *
 * It holds every answer of every path, routed or not, where the DEV error check
 * (`http/dev_route_error_check.ts`), mounted beside it by `create_app_server`,
 * reads only the error answers of a matched route. Logs, never throws — a
 * throw inside it, its logger's included, is swallowed — and leaves the
 * response unchanged. Outside DEV `create_dev_set_cookie_check` returns `null`
 * and nothing is mounted.
 *
 * @module
 */

import type { MiddlewareHandler } from 'hono';
import { DEV } from 'esm-env';
import type { Logger } from '@fuzdev/fuz_util/log.ts';

import { escape_unprintable } from '../log_text.ts';
import { EXPECTED_FIRST_SET_COOKIE_KEY } from '../hono_context.ts';

export interface DevSetCookieCheckOptions {
	/** Receives each response that does not lead with the recorded line. */
	log: Logger;
}

/**
 * Build the DEV `Set-Cookie` check (module doc), or `null` outside DEV.
 *
 * @returns the middleware to mount outermost
 */
export const create_dev_set_cookie_check = (
	options: DevSetCookieCheckOptions
): MiddlewareHandler | null => {
	if (!DEV) return null;
	const { log } = options;
	// named, so an assembled app's route table shows it
	const dev_set_cookie_check: MiddlewareHandler = async (c, next) => {
		await next();
		try {
			const expected = c.get(EXPECTED_FIRST_SET_COOKIE_KEY);
			if (expected === undefined) return;
			const response = c.res;
			// an accepted upgrade's placeholder (module doc)
			if (
				c.req.header('upgrade')?.toLowerCase() === 'websocket' &&
				response.status === 200 &&
				response.body === null
			) {
				return;
			}
			const first = response.headers.getSetCookie()[0];
			if (first === expected) return;
			log.error(
				`Response without the expected first Set-Cookie: ${c.req.method} ${escape_unprintable(c.req.path)} — ${
					first === undefined ? 'it carries no Set-Cookie' : 'another Set-Cookie comes first'
				}`
			);
		} catch (err) {
			try {
				log.error('dev_set_cookie_check failed:', err);
			} catch {
				// the logger itself threw; nothing left to tell
			}
		}
	};
	return dev_set_cookie_check;
};
