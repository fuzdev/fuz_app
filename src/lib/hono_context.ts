/**
 * fuz_app's variables on the Hono context: the `ContextVariableMap`
 * augmentation the auth, http, server, and testing modules share, and its keys.
 *
 * `server/app_server.ts` imports it, and so do the auth middleware modules, so a
 * consumer needs an import of its own only when it bypasses the standard server
 * assembly.
 *
 * @module
 */

import type { Context } from 'hono';

import type { RequestContext } from './auth/request_context.ts';
import type { ResolvedAuth } from './auth/resolved_auth.ts';

/**
 * Hono context variable name for the request's resolved credential
 * (`ResolvedAuth`), the one value every auth middleware leg writes, read
 * through `get_resolved_auth`.
 *
 * The daemon-token, session, and bearer legs run in that order, and the first
 * that authenticates sets it. The legs after it see it set and skip. `null` or
 * unset for an unauthenticated request.
 */
export const RESOLVED_AUTH_KEY = 'resolved_auth';

/**
 * Hono context variable name for the session token — set by the session
 * middleware (`create_session_middleware`) to the token a verified, unexpired
 * session cookie carries, `null` otherwise, and read by the session leg of the
 * auth middleware (`create_request_context_middleware`), which hashes it to
 * find the `auth_session` row.
 */
export const SESSION_TOKEN_KEY = 'auth_session_id';

/**
 * Hono context variable name for the session cookie's signed expiry, in
 * seconds since the Unix epoch — set by the session middleware on a cookie
 * that verified and has not expired, `null` otherwise. The request-context
 * middleware folds it into the session's `ResolvedAuth.credential_deadline`.
 */
export const SESSION_COOKIE_EXPIRES_AT_KEY = 'auth_session_cookie_expires_at';

/**
 * Hono context variable name for the connection's peer address — what the
 * trusted-proxy middleware's `get_connection_ip` returned, before any
 * `X-Forwarded-For` resolution; `null` when the runtime gave none. What
 * `RouteContext.connection_ip` reads.
 */
export const CONNECTION_IP_KEY = 'connection_ip';

/**
 * Hono context variable name for the `Set-Cookie` line a response must lead
 * with — set by a middleware that put that line on the context's prepared
 * headers (the session middleware's clear of a stale cookie), so every
 * response built through the context carries it first. The DEV `Set-Cookie`
 * check (`http/dev_set_cookie_check.ts`) reads it after the request and logs
 * a response that doesn't — one built past the context, by a layer the route
 * system doesn't own.
 */
export const EXPECTED_FIRST_SET_COOKIE_KEY = 'expected_first_set_cookie';

/**
 * Hono context variable name for the flag a test harness sets with a context of
 * its own under `REQUEST_CONTEXT_KEY`.
 *
 * Set to `TEST_CONTEXT_PRESET`, it makes the authorization phase trust that
 * `RequestContext` rather than resolve the actor from the database. A context
 * under `REQUEST_CONTEXT_KEY` alone never does, so production code that sets one
 * can't bypass the live resolution. Production middleware never sets this key.
 * Read it with `has_test_context_preset`.
 */
export const TEST_CONTEXT_PRESET_KEY = 'test_context_preset';

/**
 * The one value that sets the test-harness preset (`TEST_CONTEXT_PRESET_KEY`).
 * A symbol, so only code that imports it can set the flag: a string, a
 * `true`, or any other value a misconfiguration or a request could put under
 * the key reads as unset. For tests only.
 */
export const TEST_CONTEXT_PRESET: unique symbol = Symbol('test_context_preset');

/**
 * Whether a test harness supplied this request's context: the key holds the
 * `TEST_CONTEXT_PRESET` symbol itself. Every transport then skips the live
 * authorization phase and the re-reads of the credential and the roles.
 */
export const has_test_context_preset = (c: Context): boolean =>
	c.get(TEST_CONTEXT_PRESET_KEY) === TEST_CONTEXT_PRESET;

declare module 'hono' {
	interface ContextVariableMap {
		/** Resolved client IP, set by the trusted proxy middleware. */
		client_ip: string;
		/** The connection's peer address (`CONNECTION_IP_KEY`), set by the trusted proxy middleware. */
		connection_ip: string | null;
		/** The `Set-Cookie` line every response must lead with (`EXPECTED_FIRST_SET_COOKIE_KEY`). */
		expected_first_set_cookie: string;
		/** The session token (`SESSION_TOKEN_KEY`), set by the session middleware. */
		auth_session_id: string | null;
		request_context: RequestContext | null;
		validated_input: unknown;
		validated_params: unknown;
		validated_query: unknown;
		/**
		 * The credential the auth middleware resolved (`RESOLVED_AUTH_KEY`);
		 * `null` or unset for an unauthenticated request. Read it with
		 * `get_resolved_auth`.
		 */
		resolved_auth: ResolvedAuth | null;
		/** The session cookie's signed expiry, epoch seconds (`SESSION_COOKIE_EXPIRES_AT_KEY`). */
		auth_session_cookie_expires_at: number | null;
		/**
		 * Pool writes already in flight for this request (failure audit rows, api-token
		 * usage tracking). Producers push the `Promise<void>` directly. The flush middleware
		 * drains it with `flush_pending_effects` after the handler returns. Initialized by
		 * `create_app_server`. In test mode (`await_pending_effects: true`),
		 * every promise resolves before the response returns.
		 */
		pending_effects: Array<Promise<void>>;
		/**
		 * Thunks to run after the handler's transaction commits, pushed with
		 * `emit_after_commit`, or `emit_revocation` for a revocation, never directly. The
		 * flush middleware runs them after the handler returns. Which ones a rollback or
		 * a failed commit discards is told in `http/pending_effects.ts`. Initialized by
		 * `create_app_server`. In test mode (`await_pending_effects: true`), every thunk
		 * completes before the response returns.
		 */
		post_commit_effects: Array<() => void | Promise<void>>;
		/**
		 * Set by test harnesses that supply `request_context` themselves
		 * (`TEST_CONTEXT_PRESET_KEY`). Read it with `has_test_context_preset`.
		 */
		test_context_preset: typeof TEST_CONTEXT_PRESET;
	}
}
