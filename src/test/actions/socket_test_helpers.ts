/**
 * The URL and response frames of the `FrontendWebsocketClient` tests.
 *
 * @module
 */

export const TEST_URL = 'ws://localhost:1234/ws';

export const make_response = (id: number, result: unknown): string =>
	JSON.stringify({ jsonrpc: '2.0', id, result });

export const make_error_response = (
	id: number,
	code: number,
	message: string,
	data?: unknown
): string => JSON.stringify({ jsonrpc: '2.0', id, error: { code, message, data } });
