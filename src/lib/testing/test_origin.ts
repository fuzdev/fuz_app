import './assert_dev_env.ts';

/**
 * The origin a test request comes from, and the headers such a request starts
 * from. Dependency-free, so a cross-process suite can import it.
 *
 * @module
 */

/**
 * The origin an in-process test request comes from — the dev server's, and
 * the one origin `create_loopback_app_server_options` allows, so a request
 * carrying it passes the origin check. `rpc_call` and
 * `create_test_request_headers` send it cross-process too, so a spawned
 * backend must allow it.
 */
export const TEST_ORIGIN = 'http://localhost:5173';

/**
 * The headers of a test request sent as a browser would: `host: localhost` and
 * `TEST_ORIGIN` as its `origin`, in a fresh object. Don't add a bearer or a daemon
 * token to them: the backend discards either beside an `Origin`, so the request
 * would be anonymous.
 *
 * @param extra - headers added after, replacing either of the defaults
 */
export const create_test_request_headers = (
	extra?: Record<string, string>
): Record<string, string> => ({
	host: 'localhost',
	origin: TEST_ORIGIN,
	...extra
});
