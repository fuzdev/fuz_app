/**
 * Authenticated fetch helper for cookie-based session auth.
 *
 * Wraps the standard `fetch` with `credentials: 'include'` so cookies
 * are sent with every request. Use for all API calls in apps
 * that rely on `@fuzdev/fuz_app` session middleware. A failed response
 * becomes data with `to_request_error_from_response`.
 *
 * @module
 */

/**
 * Fetch with credentials included (sends cookies).
 */
export const ui_fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
	fetch(input, { ...init, credentials: 'include' });
