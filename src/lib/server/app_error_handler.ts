/**
 * The assembled app's `onError`: what a throw that escapes every route catch
 * answers.
 *
 * Route handlers and the RPC dispatcher map their own throws
 * (`http/route_spec.ts`, `actions/perform_action.ts`). What reaches here is mostly a
 * throw from middleware, such as a credential's failed read, which ends the
 * request rather than reading as anonymous. Three answers:
 *
 * - the server is unavailable for now (`is_service_unavailable_error`: a failed pool
 *   checkout, a timed-out statement, a deadlock's victim, or a capability at
 *   capacity): 503 `{"error": "service_unavailable"}`
 * - an `HTTPException`: its own response
 * - anything else: 500 `Internal Server Error` as plain text
 *
 * The last two are the answers of Hono's default handler. The Rust spine's
 * `CredentialReadFault` answers a failed credential read with the same 503 or 500.
 *
 * @module
 */

import type { Context, ErrorHandler } from 'hono';
import type { Logger } from '@fuzdev/fuz_util/log.ts';

import { escape_unprintable } from '../log_text.ts';
import {
	is_service_unavailable_error,
	log_service_unavailable
} from '../http/service_unavailable.ts';
import { ERROR_SERVICE_UNAVAILABLE } from '../http/error_schemas.ts';

/**
 * Build the `onError` handler `create_app_server` registers (the module comment has
 * its answers).
 *
 * @param log - receives each error at `error`, or at `warn` for a capability at capacity. One answered 500 is logged with the request's method and path. An `HTTPException` isn't logged.
 */
export const create_app_error_handler =
	(log: Logger): ErrorHandler =>
	(err: Error, c: Context): Response => {
		if (is_service_unavailable_error(err)) {
			log_service_unavailable(log, err);
			return c.json({ error: ERROR_SERVICE_UNAVAILABLE }, 503);
		}
		// Hono's default handler (`hono-base.js` `errorHandler`), byte for byte
		if ('getResponse' in err) {
			const res = (err as { getResponse: () => Response }).getResponse();
			return c.newResponse(res.body, res);
		}
		log.error(`unhandled error: ${c.req.method} ${escape_unprintable(c.req.path)}`, err);
		return c.text('Internal Server Error', 500);
	};
