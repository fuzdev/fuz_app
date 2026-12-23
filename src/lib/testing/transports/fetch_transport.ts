import '../assert_dev_env.ts';

/**
 * An HTTP transport with a cookie jar, for cross-process tests. It is an `RpcTestTransport`,
 * so a suite that takes one can run against a spawned backend.
 *
 * The jar is keyed by cookie name alone, and the last write wins. It deletes a cookie whose
 * `Max-Age` is zero or less, and ignores `Domain`, `Path`, `Expires` and `SameSite`.
 *
 * @module
 */

import type { RpcTestTransport } from '../rpc_helpers.ts';
import { parse_set_cookie_line, set_cookie_max_age } from '../set_cookie.ts';

/** The request headers that carry a credential of their own, besides `Cookie`. */
const CREDENTIAL_HEADERS = ['Authorization', 'X-Daemon-Token'] as const;

export interface FetchTransportOptions {
	/** Base URL the backend is reachable at, with no trailing slash — e.g. `http://localhost:8788`. */
	readonly base_url: string;
	/**
	 * Cookies to seed the jar with, each a `name=value` pair as `FetchTransport.cookies` returns
	 * it, or a whole `Set-Cookie` line.
	 */
	readonly initial_cookies?: ReadonlyArray<string>;
	/**
	 * The `Origin` of every request that doesn't set its own.
	 *
	 * `null` sends none, which a bearer or daemon-token request needs: a backend ignores either
	 * token beside an `Origin` or a `Referer`, and treats the request as if it had none.
	 *
	 * @default base_url
	 */
	readonly origin?: string | null;
}

/** An `RpcTestTransport` with a cookie jar that can be read. */
export interface FetchTransport extends RpcTestTransport {
	/**
	 * Every cookie in the jar now, as `name=value` pairs without attributes: what
	 * `create_ws_transport` and `create_sse_transport` take as `cookies`.
	 */
	readonly cookies: () => ReadonlyArray<string>;
}

/**
 * Apply one `Set-Cookie` line to a jar: set the cookie's `name=value`, or delete it on a
 * `Max-Age` of zero or less, which is how both spines clear the session cookie. A line
 * `parse_set_cookie_line` refuses changes nothing.
 */
const apply_set_cookie = (jar: Map<string, string>, line: string): void => {
	const cookie = parse_set_cookie_line(line);
	if (!cookie) return;
	const max_age = set_cookie_max_age(cookie);
	if (max_age !== null && max_age <= 0) jar.delete(cookie.name);
	else jar.set(cookie.name, `${cookie.name}=${cookie.value}`);
};

/**
 * Create a transport that sends to `options.base_url` and keeps cookies between requests.
 *
 * - A URL starting with `http://` or `https://` is sent to as given, and any other is
 *   appended to `base_url`. The jar's cookies and the default `Origin` go to another host too,
 *   and the cookies it sets enter the same jar.
 * - `Cookie` is the whole jar, unless the request sets its own.
 * - Each response's `Set-Cookie` lines update the jar. Those of a redirect that `fetch`
 *   follows are lost: pass `redirect: 'manual'` to keep them.
 *
 * @throws Error on a request that names `Authorization` or `X-Daemon-Token` and
 *   no `Cookie`, while the jar is non-empty
 */
export const create_fetch_transport = (options: FetchTransportOptions): FetchTransport => {
	const { base_url, initial_cookies, origin } = options;
	const jar: Map<string, string> = new Map();
	if (initial_cookies) {
		for (const raw of initial_cookies) apply_set_cookie(jar, raw);
	}
	const default_origin = origin === null ? null : (origin ?? base_url);

	const cookies = (): ReadonlyArray<string> => Array.from(jar.values());

	const transport = (async (url: string, init: RequestInit): Promise<Response> => {
		const target = /^https?:\/\//i.test(url) ? url : `${base_url}${url}`;
		const headers = new Headers(init.headers);
		if (default_origin !== null && !headers.has('Origin')) {
			headers.set('Origin', default_origin);
		}
		if (!headers.has('Cookie') && jar.size > 0) {
			const named = CREDENTIAL_HEADERS.find((name) => headers.has(name));
			if (named !== undefined) {
				throw new Error(
					`fetch_transport: ${init.method ?? 'GET'} ${url} names its own credential (${named}) ` +
						`but no Cookie, and the jar holds ${Array.from(jar.keys()).join(', ')} — ` +
						'the jar would ride along and the request could authenticate as its principal. ' +
						'Send it over a cookie-free transport (`fixture.fresh_transport()`), ' +
						'or pass `Cookie` explicitly to send both credentials on purpose'
				);
			}
			headers.set('Cookie', Array.from(jar.values()).join('; '));
		}
		const response = await fetch(target, { ...init, headers });
		// `get('Set-Cookie')` would join several cookies into one string
		const set_cookies = response.headers.getSetCookie();
		for (const raw of set_cookies) apply_set_cookie(jar, raw);
		return response;
	}) as FetchTransport;

	Object.defineProperty(transport, 'cookies', { value: cookies, enumerable: false });

	return transport;
};
