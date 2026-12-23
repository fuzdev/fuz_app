import '../assert_dev_env.ts';

/**
 * Cross-backend **credential-header robustness** probe, the auth sibling of
 * `testing/cross_backend/body_size_smuggling.ts`.
 *
 * What a control-character or oversized credential header does is up to each
 * spine's HTTP parser, which may refuse the request or pass on a value the spine
 * then reads as no token. So this suite asserts only what must hold either way:
 *
 * - a CRLF or a bare CR inside an `X-Daemon-Token` value frames no second
 *   request (at most one response comes back) and never authenticates
 * - after a request with a 64 KiB `X-Daemon-Token`, whatever became of it, a
 *   normal request on a fresh connection still gets a response
 *
 * Credential headers sent *twice* are rows of
 * `testing/cross_backend/credential_conformance_wire.ts`.
 *
 * Raw-socket by necessity (`fetch` can't emit malformed headers), so
 * **cross-process only**, and fixture-free: every credential it sends is garbage.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import { DAEMON_TOKEN_HEADER } from '../../auth/daemon_token.ts';
import {
	raw_http_count_responses,
	raw_http_exchange,
	raw_http_first_status,
	raw_http_request,
	raw_http_send,
	RAW_HTTP_READ_TIMEOUT_MS
} from '../transports/raw_http.ts';
import { CREDENTIAL_WIRE_VERIFY_BODY } from './credential_wire.ts';
import { SPINE_RPC_PATH } from './spine_surface_constants.ts';

export interface CredentialHeaderRobustnessCrossTestOptions {
	/** Base URL the spawned backend is reachable at (e.g. `http://localhost:1178`). */
	readonly base_url: string;
	/**
	 * RPC endpoint path to target. It must serve `account_verify`, or the check that
	 * a garbage token never authenticates can't fail.
	 *
	 * @default '/api/rpc'
	 */
	readonly rpc_path?: string;
}

/** Fails the daemon token's shape check, so it is never a real credential. */
const GARBAGE_TOKEN = 'not-a-real-credential-value';

/** Write `request_bytes` to a fresh raw socket and read until the server closes or the read times out. */
const send_raw = async (base_url: string, request_bytes: string): Promise<string> =>
	(await raw_http_exchange(base_url, request_bytes, { read_timeout_ms: RAW_HTTP_READ_TIMEOUT_MS }))
		.received;

const is_success_status = (status: number): boolean => status >= 200 && status < 300;

/**
 * Frame a raw HTTP/1.1 POST with the given extra header lines + JSON body.
 * `Connection: close` so the server closes after one response (the response
 * count is then unambiguous).
 */
const rpc_post = (
	host: string,
	path: string,
	header_lines: ReadonlyArray<string>,
	body: string
): string =>
	raw_http_request({
		method: 'POST',
		path,
		host,
		header_lines: ['Content-Type: application/json', ...header_lines, 'Connection: close'],
		body
	});

export const describe_credential_header_robustness_cross_tests = (
	options: CredentialHeaderRobustnessCrossTestOptions
): void => {
	const { base_url } = options;
	const rpc_path = options.rpc_path ?? SPINE_RPC_PATH;
	const host = new URL(base_url).host;

	describe('credential-header robustness', () => {
		test('control-char-injected credential header (CR/LF) cannot smuggle or authenticate', async () => {
			// The CRLF makes two well-formed header lines, the garbage token and
			// `X-Injected`. The bare CR is malformed: a parser may refuse it, close with
			// no response (which passes too), or cut the value short. Neither may answer
			// 2xx, which `account_verify` gives any authenticated caller.
			const malformed: ReadonlyArray<{ readonly label: string; readonly value: string }> = [
				{ label: 'CRLF header-split', value: `${GARBAGE_TOKEN}\r\nX-Injected: 1` },
				{ label: 'bare CR', value: `${GARBAGE_TOKEN}\rX-Injected: 1` }
			];
			for (const { label, value } of malformed) {
				const req = rpc_post(
					host,
					rpc_path,
					[`${DAEMON_TOKEN_HEADER}: ${value}`],
					CREDENTIAL_WIRE_VERIFY_BODY
				);
				const raw = await send_raw(base_url, req);
				assert.ok(
					raw_http_count_responses(raw) <= 1,
					`${label}: a control-char-injected credential header must not frame a second ` +
						`request (no smuggle). Raw head: ${raw.slice(0, 120)}`
				);
				const status = raw_http_first_status(raw);
				assert.ok(
					status === null || !is_success_status(status),
					`${label}: a malformed credential header must never authenticate (got ${status})`
				);
			}
		});

		test('oversized credential header does not crash or wedge the server', async () => {
			// 64 KiB is over Node's cap on a head and under hyper's default, so the
			// answer differs by backend and isn't asserted
			const oversized = 'a'.repeat(64 * 1024);
			const req = rpc_post(
				host,
				rpc_path,
				[`${DAEMON_TOKEN_HEADER}: ${oversized}`],
				CREDENTIAL_WIRE_VERIFY_BODY
			);
			await send_raw(base_url, req);

			// no crash, and no wedged accept loop
			const probe = `GET ${rpc_path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`;
			await raw_http_send(base_url, probe);
		});
	});
};
