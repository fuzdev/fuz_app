/**
 * `fetch` with `credentials: 'include'`, whatever `init` says, so the session
 * cookie goes with the request. Use it for an app's calls to its own API.
 *
 * As `fetch` does, it resolves with a failed response, which
 * `to_request_error_from_response` turns into data.
 */
export const ui_fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
	fetch(input, { ...init, credentials: 'include' });
