/**
 * Bearer auth middleware for API token authentication.
 *
 * Bearer tokens are discarded when `Origin` or `Referer` headers are present —
 * browser code is expected to use cookie auth. This reduces attack surface: a
 * stolen token authenticates no request the browser marks. Defense in depth, not
 * proof that the caller is no browser (`is_browser_context`). The discard is
 * silent on the wire (anti-enumeration) and logged at debug.
 *
 * Token generation and hashing utilities live in `auth/api_token.ts`.
 *
 * @module
 */

import type { MiddlewareHandler } from 'hono';
import type { Logger } from '@fuzdev/fuz_util/log.ts';

import { RESOLVED_AUTH_KEY } from '../hono_context.ts';
import { credential_deadline_after } from './credential_deadline.ts';
import { get_resolved_auth } from './resolved_auth.ts';
import { read_bearer_token } from './credential_headers.ts';
import { query_api_token_touch, query_validate_api_token } from './api_token_queries.ts';
import { query_account_by_id } from './account_queries.ts';
import type { QueryDeps } from '../db/query_deps.ts';
import { get_client_ip } from '../http/client_ip.ts';
import { get_header_lines } from '../http/header_lines.ts';
import { is_browser_context } from '../http/request_headers.ts';

/**
 * Create middleware that authenticates via bearer token.
 *
 * Every token it won't take soft-fails: `next()` with no identity set, as for a
 * request with no credential, so the auth gates downstream answer and public
 * actions still run. That covers a malformed or unknown token, an expired one, one
 * whose stored scope is unreadable, one whose account is deleted, and any token
 * sent with an `Origin` or `Referer` header. A header that `read_bearer_token`
 * reads no token from costs no database work. A database error in a lookup is not
 * a soft-fail: it throws out of the middleware.
 *
 * On success, sets the `api_token` arm of `ResolvedAuth` (`RESOLVED_AUTH_KEY`):
 * the account, the token id, its scope, and its deadline. The acting actor is
 * resolved later, by the authorization phase. The use is recorded without waiting
 * for it, and a failure is only logged.
 *
 * The last leg of the chain: it skips when an earlier one (the daemon token or a
 * session cookie) already resolved the request, so a token sent beside a winning
 * credential is never looked up and records no use.
 *
 * There is deliberately **no rate limit on this path**. Guessing a token is
 * bounded by its entropy, and a limiter would refuse concurrent requests that
 * carry a valid one. See `docs/security.md` §Why bearer auth is not rate limited.
 *
 * @param deps - query dependencies (pool-level db for middleware)
 * @mutates Hono context - sets `RESOLVED_AUTH_KEY` on success
 * @mutates `api_token` row - sets `last_used_at` and `last_used_ip` on success
 */
export const create_bearer_auth_middleware = (deps: QueryDeps, log: Logger): MiddlewareHandler => {
	return async (c, next): Promise<Response | void> => {
		// an earlier leg (daemon token, session cookie) already resolved the request
		if (get_resolved_auth(c) !== null) {
			await next();
			return;
		}

		// absent, another scheme, malformed, or sent twice: no database work
		const authorization_lines = get_header_lines(c, 'Authorization');
		const raw_token = read_bearer_token(authorization_lines);
		if (raw_token === null) {
			if (authorization_lines.length > 0) log.debug('bearer auth soft-fail: no token read');
			await next();
			return;
		}

		// Discards in browser context rather than returning 403, so that the RPC
		// dispatcher can still handle public actions.
		if (is_browser_context(get_header_lines(c, 'origin'), get_header_lines(c, 'referer'))) {
			// silent on the wire by design: a stolen-token probe gets an
			// indistinguishable 401, not a "your token was dropped" signal
			log.debug('bearer auth rejected: browser context (Origin/Referer present)');
			await next();
			return;
		}

		const api_token = await query_validate_api_token({ ...deps, log }, raw_token);
		if (!api_token) {
			// Invalid or expired token — soft-fail, indistinguishable from
			// sending no credential at all.
			log.debug('bearer auth soft-fail: token not found or expired');
			await next();
			return;
		}
		// a tombstoned account authenticates nothing — its token resolves as no
		// credential, the anonymous caller, as on the Rust spine
		const account = await query_account_by_id(deps, api_token.account_id);
		if (!account) {
			log.debug('bearer auth soft-fail: account not found or deleted');
			await next();
			return;
		}

		// Fire-and-forget usage tracking, once the token has authenticated —
		// after the account check, so a token on a tombstoned account records
		// no use. `ip` feeds `last_used_ip`, not a limiter.
		const touch = query_api_token_touch(deps, api_token.id, get_client_ip(c)).catch((err) => {
			log.error('Failed to update last_used_at:', err);
		});
		c.var.pending_effects?.push(touch);

		c.set(RESOLVED_AUTH_KEY, {
			credential_type: 'api_token',
			account,
			api_token_id: api_token.id,
			// Parsed by the query, which refuses a token whose stored scope is
			// unreadable — there is no default to fall back to.
			scope: api_token.scope,
			// the row's expiry, read on the database clock; none for an eternal token
			credential_deadline: credential_deadline_after([api_token.expires_in_ms])
		});

		await next();
	};
};
