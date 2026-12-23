import '../assert_dev_env.ts';

/**
 * Where a spawned backend's WebSocket endpoint is, and how the cross suites
 * open a socket on it as one account's session.
 *
 * `open_session_ws` covers a fixture account's session. A socket on another
 * credential, such as a daemon token or a bearer, opens with
 * `create_ws_transport` or `create_admitted_ws_transport`.
 *
 * @module
 */

import { assert } from 'vitest';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';

import {
	create_admitted_ws_transport,
	create_ws_transport,
	WsUpgradeRefusedError,
	type WsTransportClient,
	type WsTransportOptions
} from '../transports/ws_transport.ts';

/** Where a backend's WebSocket endpoint is. */
export interface WsEndpointTarget {
	/** Base URL the backend is reachable at (e.g. `http://localhost:1178`). */
	readonly base_url: string;
	/** WebSocket endpoint path on the backend (e.g. `/api/ws`). */
	readonly ws_path: string;
	/** `Origin` for a browser-context upgrade. Defaults to `base_url`. */
	readonly origin?: string;
}

/** An account a session socket opens as — a fixture or a minted account. */
export interface WsSessionAccount {
	/** Build request headers carrying the account's session cookie. */
	readonly create_session_headers: (extra?: Record<string, string>) => Record<string, string>;
}

/** Options for `open_session_ws`. */
export interface OpenSessionWsOptions extends Pick<
	WsTransportOptions,
	'default_timeout_ms' | 'on_request' | 'headers'
> {
	/**
	 * Round-trip `heartbeat` before resolving, so the backend has admitted the
	 * connection (`create_admitted_ws_transport`) — needed by a case that waits
	 * for a push or relies on registration order. `false` resolves once the
	 * socket is open (`create_ws_transport`), for a case that only round-trips
	 * or counts its own requests.
	 */
	readonly admitted: boolean;
}

/** The account's session cookie (`<name>=<value>`), asserted present. */
export const to_session_cookie = (account: WsSessionAccount): string => {
	const { cookie } = account.create_session_headers();
	assert.ok(cookie, 'expected a session cookie for the WS upgrade');
	return cookie;
};

/**
 * Open a real-upgrade socket on `target` as `account`'s session: its session
 * cookie on the upgrade, `target.origin` (or `base_url`) as the `Origin`.
 *
 * The cookie is the static one `account.create_session_headers` carries, not
 * whatever `fixture.transport`'s jar holds now, so a case that rotates the
 * session through `fixture.transport` first upgrades on the stale cookie.
 *
 * @throws Error if the account carries no session cookie, before a promise is
 *   returned. A failed upgrade or admission heartbeat rejects instead
 */
export const open_session_ws = (
	target: WsEndpointTarget,
	account: WsSessionAccount,
	options: OpenSessionWsOptions
): Promise<WsTransportClient> => {
	const { admitted, ...transport_options } = options;
	const open = admitted ? create_admitted_ws_transport : create_ws_transport;
	return open({
		base_url: target.base_url,
		ws_path: target.ws_path,
		cookies: [to_session_cookie(account)],
		origin: target.origin ?? target.base_url,
		...transport_options
	});
};

/**
 * Assert `open` fails as an upgrade the server refused with `status` — not a
 * network error, and not a refusal at another status. Matching the status on
 * the error's message would also match a port or path in the URL it names.
 *
 * @returns the refusal, for a case asserting its body
 */
export const assert_ws_upgrade_refused = async (
	open: () => Promise<unknown>,
	status: number
): Promise<WsUpgradeRefusedError> => {
	const error = await assert_rejects(open);
	assert.ok(
		error instanceof WsUpgradeRefusedError,
		`expected the upgrade refused with ${status}, got: ${error.message}`
	);
	assert.strictEqual(error.status, status, `refusal body: ${error.body.slice(0, 200)}`);
	return error;
};
