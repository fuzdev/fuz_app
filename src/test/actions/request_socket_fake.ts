/**
 * A fake `WsRequestSocket` for the socket RPC client tests.
 *
 * @module
 */

import type { WsRequestSocket } from '#lib/actions/ws_request_rpc.ts';

export interface FakeRequestSocket {
	socket: WsRequestSocket & { connected: boolean; ws: object | null };
	requests: Array<{ method: string; params: unknown; options: unknown }>;
}

/** A connected socket whose requests are recorded and answered by `respond`. */
export const create_request_socket = (
	respond: (method: string, params: unknown) => unknown
): FakeRequestSocket => {
	const requests: FakeRequestSocket['requests'] = [];
	const socket: FakeRequestSocket['socket'] = {
		connected: true,
		ws: {},
		request: async (method, params, options) => {
			requests.push({ method, params, options });
			return respond(method, params);
		}
	};
	return { socket, requests };
};
