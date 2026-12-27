/**
 * The `peer/ping` protocol action, which drives the server→client
 * request/response direction (ActionPeer). A client calls it over its socket. The
 * handler requests `peer/ping` of that same client (`ctx.request_client`), checks
 * the echo and returns it, so the outcome of the round trip is the answer to the
 * one call.
 *
 * The `ERROR_PEER_*` values and the shape of `PingResponse` are the wire contract
 * shared with the Rust twin (`fuz_actions/src/peer_ping.rs`).
 *
 * Safe to import in a frontend: it never imports the dispatch core
 * (`actions/perform_action.ts`), which would pull the server's auth and query
 * modules into any frontend that imports `protocol_action_specs`.
 *
 * @module
 */

import {
	min_value,
	number,
	object,
	optional,
	parse,
	pipe,
	safe_integer,
	with_default,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';

import { ThrownJsonrpcError, JSONRPC_ERROR_CODES } from '../http/jsonrpc_errors.ts';
import { safe_parse_dropping_unknown_keys } from '../http/schema_helpers.ts';
import type { RequestResponseActionSpec } from './action_spec.ts';
import type { ActionContext, RpcAction } from './action_types.ts';
import { DEFAULT_PEER_REQUEST_TIMEOUT, type PeerRequestError } from './peer_request.ts';

/** Wire method name (both directions). Twin of the Rust `PEER_PING_METHOD`. */
export const PEER_PING_METHOD = 'peer/ping';

/**
 * Wire-protocol version reported in `peer/ping` replies
 * (`PingResponse.protocol_version`). Bump it with a breaking peer-protocol
 * change. The far side validates the reply's *shape*, not this value, so it's
 * informational.
 */
export const PEER_PROTOCOL_VERSION = 1;

// --- `data.reason` discriminators (cross-impl wire contract) ---

/** The peer did not reply within the deadline. */
export const ERROR_PEER_TIMEOUT = 'peer_timeout';
/** The connection ended before the peer replied, or the request couldn't be sent. */
export const ERROR_PEER_CONNECTION_GONE = 'peer_connection_gone';
/** No return socket — the action ran over a transport that can't initiate a server→client request (HTTP RPC). */
export const ERROR_PEER_NO_TRANSPORT = 'peer_no_transport';
/** The per-connection in-flight server→client request cap was hit. */
export const ERROR_PEER_TOO_MANY_IN_FLIGHT = 'peer_too_many_in_flight';
/** The peer replied, but the payload failed `PingResponse` validation. */
export const ERROR_PEER_PING_INVALID_REPLY = 'peer_ping_invalid_reply';
/** The peer replied with a `PingResponse` whose nonce didn't echo the issued one. */
export const ERROR_PEER_PING_NONCE_MISMATCH = 'peer_ping_nonce_mismatch';

/**
 * Input to the client→server `peer/ping` invocation. Both fields optional
 * (mirrors the Rust `PingActionInput`): `nonce` defaults to a server-issued
 * value, `timeout_ms` to `DEFAULT_PEER_REQUEST_TIMEOUT` (clamped shorten-only).
 */
export const PingActionInput = with_default(
	object({
		nonce: optional(pipe(number, safe_integer)),
		timeout_ms: optional(pipe(number, safe_integer, min_value(1)))
	}),
	// the default reads an omitted input (`undefined`) as `{}`: both fields are
	// optional, so an empty invocation is valid (server-issued nonce, default
	// timeout). The server reads absent `params` as `{}` before the schema; the
	// client's pre-send parse of `app.api['peer/ping']()` reaches the default.
	// `with_default` hands out one shared value, so it is frozen: a write to
	// it throws rather than leaking into every later call
	Object.freeze({})
);
export type PingActionInput = Infer<typeof PingActionInput>;

/** Params of the server→client `peer/ping` request frame. Twin of the Rust `PingRequest`. */
export const PingRequestParams = object({
	nonce: pipe(number, safe_integer)
});
export type PingRequestParams = Infer<typeof PingRequestParams>;

/**
 * The client's reply shape — also the action's output (the handler returns the
 * validated echo). Twin of the Rust `PingResponse`.
 */
export const PingResponse = object({
	nonce: pipe(number, safe_integer),
	protocol_version: pipe(number, safe_integer)
});
export type PingResponse = Infer<typeof PingResponse>;

/**
 * The spec of `peer/ping`. Public, since an echo tells nothing and the upgrade
 * already authenticated the socket.
 *
 * `rate_limit: 'ip'` is the one throttle an
 * unauthenticated method can be given (there is no account to key on). It
 * bounds the pending requests and frames an address can make the server hold,
 * at parity with the Rust spec's `RateLimitClass::Ip`. Neither spine's dispatch
 * checks out a database client for the call.
 */
export const peer_ping_action_spec = {
	method: PEER_PING_METHOD,
	kind: 'request_response',
	initiator: 'both',
	auth: { account: 'none', actor: 'none' },
	side_effects: false,
	input: PingActionInput,
	output: PingResponse,
	async: true,
	rate_limit: 'ip',
	description:
		'Liveness round-trip — the handler pings the originating client back over its socket, ' +
		'validates the echo, and returns it. Refused as no-transport over HTTP RPC.'
} satisfies RequestResponseActionSpec;

/** Monotonic fallback nonce when the caller omits one — mirrors the Rust `next_nonce`. */
let next_ping_nonce = 0;

/** Map a transport-level `PeerRequestError` to the thrown JSON-RPC error the caller sees. */
const peer_request_error_to_jsonrpc = (error: PeerRequestError): ThrownJsonrpcError => {
	switch (error.kind) {
		case 'timeout':
			return new ThrownJsonrpcError(JSONRPC_ERROR_CODES.timeout, 'peer request timed out', {
				reason: ERROR_PEER_TIMEOUT
			});
		case 'connection_gone':
			return new ThrownJsonrpcError(
				JSONRPC_ERROR_CODES.service_unavailable,
				'peer connection gone',
				{ reason: ERROR_PEER_CONNECTION_GONE }
			);
		case 'too_many_in_flight':
			return new ThrownJsonrpcError(
				JSONRPC_ERROR_CODES.queue_overflow,
				'too many in-flight peer requests',
				{ reason: ERROR_PEER_TOO_MANY_IN_FLIGHT }
			);
		case 'client_error':
			// the client's error, already read to a base-set code and a string
			// message (`parse_inbound_jsonrpc_error`), reaches the caller as is; the
			// dispatcher logs one with the `internal_error` code, as any thrown one
			return new ThrownJsonrpcError(error.error.code, error.error.message, error.error.data);
	}
};

/**
 * Handler — initiates a `peer/ping` request back to the originating client,
 * awaits the reply, validates it against `PingResponse`, and returns it.
 *
 * @throws ThrownJsonrpcError with `data.reason` of `peer_no_transport` (no
 *   `ctx.request_client`, as over HTTP),
 *   `peer_timeout` / `peer_connection_gone` / `peer_too_many_in_flight`
 *   (transport failures), or `peer_ping_invalid_reply` /
 *   `peer_ping_nonce_mismatch` (bad echo). A client that answers with an error
 *   has that error thrown, its `data` as sent, so with any `reason` or none.
 */
export const peer_ping_handler = async (
	input: PingActionInput,
	ctx: ActionContext
): Promise<PingResponse> => {
	if (!ctx.request_client) {
		throw new ThrownJsonrpcError(
			JSONRPC_ERROR_CODES.invalid_request,
			'peer/ping has no return transport',
			{ reason: ERROR_PEER_NO_TRANSPORT }
		);
	}

	const nonce = input.nonce ?? ++next_ping_nonce;
	// Shorten-only clamp: a remote caller may make the server give up sooner,
	// never hold the pending entry longer than the default.
	const timeout_ms =
		input.timeout_ms == null
			? DEFAULT_PEER_REQUEST_TIMEOUT
			: Math.min(input.timeout_ms, DEFAULT_PEER_REQUEST_TIMEOUT);

	const request_params: PingRequestParams = { nonce };
	const outcome = await ctx.request_client(PEER_PING_METHOD, request_params, { timeout_ms });
	if (!outcome.ok) throw peer_request_error_to_jsonrpc(outcome.error);

	// the reply is remote-authored — a newer client may add fields
	const parsed = safe_parse_dropping_unknown_keys(PingResponse, outcome.value);
	if (!parsed.ok) {
		throw new ThrownJsonrpcError(
			JSONRPC_ERROR_CODES.validation_error,
			'peer/ping reply failed validation',
			{ reason: ERROR_PEER_PING_INVALID_REPLY }
		);
	}
	if (parsed.value.nonce !== nonce) {
		throw new ThrownJsonrpcError(
			JSONRPC_ERROR_CODES.validation_error,
			'peer/ping reply nonce mismatch',
			{ reason: ERROR_PEER_PING_NONCE_MISMATCH }
		);
	}
	return parsed.value;
};

/**
 * Answer an inbound server→client `peer/ping` request, on the client, with the
 * request's nonce. `FrontendWebsocketTransport` already does. A malformed request,
 * one with an extra field included, is answered `nonce: 0`, which the server reads
 * as a nonce mismatch unless it issued 0.
 */
export const peer_ping_responder = (params: unknown): PingResponse => {
	const parsed = parse(PingRequestParams, params);
	return { nonce: parsed.ok ? parsed.value.nonce : 0, protocol_version: PEER_PROTOCOL_VERSION };
};

/**
 * The `peer/ping` action. A WebSocket endpoint gets it from `protocol_actions`
 * (`actions/protocol.ts`). List it on the HTTP RPC endpoint itself, for a call
 * there to be refused `peer_no_transport` rather than `method_not_found`.
 */
export const peer_ping_action: RpcAction = {
	spec: peer_ping_action_spec,
	handler: peer_ping_handler
};
