/**
 * `ActionDispatcher` sends JSON-RPC messages over a `Transports` registry, and
 * dispatches inbound ones to the handlers of an `ActionEventEnvironment`. Sending runs
 * no handler: the client from `create_rpc_client` does that around `send`.
 *
 * @module
 */

import { escape_unprintable } from '../log_text.ts';
import {
	type JsonrpcMessageFromClientToServer,
	type JsonrpcMessageFromServerToClient,
	JsonrpcNotification,
	JsonrpcRequest,
	JsonrpcResponseOrError,
	JsonrpcErrorResponse,
	type JsonrpcErrorCode,
	type JsonrpcRequestId
} from '../http/jsonrpc.ts';
import {
	create_jsonrpc_error_response,
	create_jsonrpc_error_response_from_thrown,
	to_jsonrpc_message_id,
	is_jsonrpc_request,
	is_jsonrpc_notification
} from '../http/jsonrpc_helpers.ts';
import {
	JSONRPC_ERROR_CODES,
	jsonrpc_error_code_to_http_status,
	jsonrpc_error_messages
} from '../http/jsonrpc_errors.ts';
import { to_input_params } from '../http/schema_helpers.ts';
import { create_action_event } from './action_event.ts';
import type { ActionEventDataUnion } from './action_event_data.ts';
import { Transports, type TransportName, type TransportSendOptions } from './transports.ts';
import {
	resolve_action_log,
	type ActionEventEnvironment,
	type ActionLog
} from './action_event_types.ts';

// TODO @api @many refactor frontend_actions_api.ts with action_dispatcher.ts

// TODO the goal is to make this fully symmetric but we're not quite there,
// this does receiving but only part of sending, and some deeper changes may be needed

/**
 * Per-call options for `ActionDispatcher.send`. An unset `transport_name` or
 * `queue` takes the dispatcher's `default_send_options`; `signal` has no default.
 */
export interface ActionDispatcherSendOptions extends TransportSendOptions {
	transport_name?: TransportName;
}

export interface ActionDispatcherOptions {
	environment: ActionEventEnvironment;

	/**
	 * The transports `send` picks from. Omitted, it is an empty registry, enough for
	 * a dispatcher that only receives: a send answers `service_unavailable` until a
	 * transport is registered.
	 */
	transports?: Transports;

	/**
	 * Defaults for the calls that don't set their own. A client-authoritative peer
	 * sets `queue: true` here, and turns it off per call where a stale replay would
	 * be wrong. `signal` is left out because one shared signal would abort every
	 * later call.
	 */
	default_send_options?: Omit<ActionDispatcherSendOptions, 'signal'>;
}

/**
 * The protocol faults among the codes answering 4xx: a malformed message, an
 * unknown method, or params the remote refuses mean the two sides disagree
 * (twin drift, version skew), not a refusal the caller expects.
 */
const PROTOCOL_FAULT_CODES: ReadonlySet<number> = new Set([
	JSONRPC_ERROR_CODES.parse_error,
	JSONRPC_ERROR_CODES.invalid_request,
	JSONRPC_ERROR_CODES.method_not_found,
	JSONRPC_ERROR_CODES.invalid_params
]);

/**
 * Whether an error a send answered is a refusal the caller handles from the
 * result: a code answering 4xx (`unauthenticated`, `forbidden`, `not_found`,
 * `conflict`, `validation_error`, `rate_limited`, `queue_overflow`,
 * `request_cancelled`, a consumer code registered with a 4xx status) other
 * than a protocol fault (`PROTOCOL_FAULT_CODES`). An unregistered consumer code
 * answers 500, so it's never a refusal.
 */
const is_refusal_code = (code: JsonrpcErrorCode): boolean =>
	!PROTOCOL_FAULT_CODES.has(code) && jsonrpc_error_code_to_http_status(code) < 500;

/**
 * The `id` to answer an inbound `message` with, `null` when it has none. A bare string or
 * number is no message, where `to_jsonrpc_message_id` would take it for the id itself.
 */
const to_received_id = (message: unknown): JsonrpcRequestId | null =>
	typeof message === 'object' ? to_jsonrpc_message_id(message) : null;

export class ActionDispatcher {
	readonly environment: ActionEventEnvironment;
	readonly transports: Transports;
	// TODO maybe expand the pattern of using `transports` in send, so what's used in receive?
	// It seems abstracting that out would make this class much simpler and generic, but too much so?
	// What deps should it actually know about, and what gains could we have by making it more decoupled?
	// e.g. don't just decouple for the sake of imagined flexibility!

	default_send_options: Omit<ActionDispatcherSendOptions, 'signal'>;

	constructor(options: ActionDispatcherOptions) {
		this.environment = options.environment;
		this.transports = options.transports ?? new Transports();
		this.default_send_options = options.default_send_options ?? {};
	}

	/** Diagnostics sink — see `resolve_action_log`. */
	get #log(): ActionLog | null {
		return resolve_action_log(this.environment);
	}

	/**
	 * Send a message over the preferred transport, or any ready one when that can't take
	 * it (`Transports.get_transport`). The preferred is the call's `transport_name`, else
	 * the one in `default_send_options`, else the first registered.
	 *
	 * Never throws. With no transport to take the message it answers
	 * `service_unavailable`, and an unexpected throw becomes an error response too.
	 *
	 * With `queue` set (per call, else `default_send_options.queue`, else off), a request
	 * whose preferred transport is disconnected waits there for the reconnect, if that
	 * transport `queues`. The wait has no timeout. It ends in an error response when the
	 * `signal` aborts or the connection rejects its queue, as on `disconnect`. A
	 * notification never queues.
	 *
	 * A failed send is logged at `debug` when the error is a refusal the
	 * caller handles from the result (`is_refusal_code`), else at `error`.
	 *
	 * @returns the response to a request; for a notification, `null` once sent, or
	 *   an error response if the send failed
	 */
	// TODO the transport type option here may be bad magic
	async send(
		message: JsonrpcRequest,
		options?: ActionDispatcherSendOptions
	): Promise<JsonrpcResponseOrError>;
	async send(
		message: JsonrpcNotification,
		options?: ActionDispatcherSendOptions
	): Promise<JsonrpcErrorResponse | null>;
	async send(
		message: JsonrpcMessageFromClientToServer,
		options?: ActionDispatcherSendOptions
	): Promise<JsonrpcMessageFromServerToClient | null> {
		try {
			// resolved once, for requests only: a notification has no queue — it
			// fails fast when its transport is down rather than read as sent
			const is_request = is_jsonrpc_request(message);
			const queue = is_request
				? (options?.queue ?? this.default_send_options.queue ?? false)
				: false;
			const transport = this.transports.get_transport(
				options?.transport_name ?? this.default_send_options.transport_name,
				{ queue }
			);

			if (!transport) {
				this.#log?.error('[peer] send failed: no transport available');
				return create_jsonrpc_error_response(
					to_jsonrpc_message_id(message),
					jsonrpc_error_messages.service_unavailable('no transport available')
				);
			}

			const message_type = is_request ? 'request' : 'notification';
			this.#log?.debug(
				`[peer] send ${message_type}:`,
				message.method,
				`via ${transport.transport_name}`
			);

			const result = await transport.send(message, { signal: options?.signal, queue });

			if (result && 'error' in result) {
				// a refusal is an answer the caller handles from the result, not a fault
				const level = is_refusal_code(result.error.code) ? 'debug' : 'error';
				this.#log?.[level](
					`[peer] send ${message_type} failed:`,
					message.method,
					result.error.message
				);
			}

			return result;
		} catch (error) {
			// TODO add retry handling here?
			this.#log?.error('[peer] send unexpected error:', error);
			return create_jsonrpc_error_response_from_thrown(to_jsonrpc_message_id(message), error);
		} // TODO finally?
	}

	/**
	 * Dispatch an inbound JSON-RPC message of any shape to its action's handlers.
	 * Never throws; unexpected failures become JSON-RPC error responses.
	 *
	 * @returns the response to a request, whose `result` is `null` when the
	 *   `receive_request` handler returned nothing or there is none, whatever
	 *   `spec.output` says. An `invalid_request` error for anything that is neither a
	 *   request nor a notification, such as a request whose `id` isn't a string or
	 *   number, or a JSON-RPC response. A notification answers `null` even when its
	 *   method is unknown or it fails, which is only logged
	 */
	async receive(message: unknown): Promise<JsonrpcMessageFromServerToClient | null> {
		try {
			const result = await this.#receive_message(message);
			return result;
		} catch (error) {
			this.#log?.error('[peer] receive unexpected error:', error);
			// Return appropriate error response based on the message
			return create_jsonrpc_error_response_from_thrown(to_received_id(message), error);
		} // TODO finally?
	}

	async #receive_message(message: unknown): Promise<JsonrpcMessageFromServerToClient | null> {
		const id = to_received_id(message);
		// the guard checks only that `id` is a key, and a request whose id isn't a
		// string or number can't be answered
		if (is_jsonrpc_request(message) && id !== null) {
			return this.#receive_request(message);
		} else if (is_jsonrpc_notification(message)) {
			await this.#receive_notification(message);
			return null;
		} else {
			return create_jsonrpc_error_response(id, jsonrpc_error_messages.invalid_request());
		}
	}

	async #receive_request(request: JsonrpcRequest): Promise<JsonrpcMessageFromServerToClient> {
		const spec = this.environment.lookup_action_spec(request.method);
		if (!spec) {
			this.#log?.warn(
				`[peer] receive request: method not found:`,
				escape_unprintable(request.method)
			);
			return create_jsonrpc_error_response(
				request.id,
				jsonrpc_error_messages.method_not_found(request.method)
			);
		}

		this.#log?.debug(`[peer] receive request:`, request.method);

		try {
			// Create action event in receive_request phase
			const event = create_action_event(
				this.environment,
				spec,
				to_input_params(spec.input, request.params),
				'receive_request'
			);
			event.set_request(request);

			// Parse and handle
			await event.parse().handle_async();

			// Check if we successfully handled the request
			if (event.data.step === 'handled') {
				// Transition to send_response phase
				event.transition('send_response');
				await event.parse().handle_async();

				// the action succeeded, so its response still goes out
				const sent = event.data as ActionEventDataUnion; // `transition` moved it on from `handled`
				if (sent.step === 'failed' && event.data.response) {
					this.#log?.error(`[peer] receive request failed:`, request.method, sent.error);
				}

				// TODO doesn't seem exactly right, shouldn't need the guard, or needs some other tweaks
				// Return the response if any
				if (event.data.response) {
					return event.data.response;
				}
			}

			// Check for terminal failure
			if (event.data.step === 'failed') {
				this.#log?.error(`[peer] receive request failed:`, request.method, event.data.error);
				return create_jsonrpc_error_response(request.id, event.data.error);
			}

			// Check if transitioned to error phase (send_error)
			if (event.data.phase === 'send_error') {
				// Error handler may exist - try to handle it (already parsed)
				await event.handle_async();

				// Return error response (handler may have modified/logged it)
				return create_jsonrpc_error_response(request.id, event.data.error);
			}

			// Fallback for unexpected states
			this.#log?.error(`[peer] receive request: unexpected state:`, request.method, event.data);
			return create_jsonrpc_error_response(
				request.id,
				jsonrpc_error_messages.internal_error('unknown error')
			);
		} catch (error) {
			this.#log?.error(`[peer] receive request exception:`, request.method, error);
			return create_jsonrpc_error_response_from_thrown(request.id, error);
		}
	}

	async #receive_notification(notification: JsonrpcNotification): Promise<void> {
		const spec = this.environment.lookup_action_spec(notification.method);
		if (!spec) {
			this.#log?.warn(
				`[peer] receive notification: method not found:`,
				escape_unprintable(notification.method)
			);
			return;
		}

		this.#log?.debug(`[peer] receive notification:`, notification.method);

		try {
			// Create action event in receive phase
			const event = create_action_event(
				this.environment,
				spec,
				to_input_params(spec.input, notification.params),
				'receive'
			);
			event.set_notification(notification);

			// Parse and handle
			await event.parse().handle_async();

			if (event.data.step === 'failed') {
				this.#log?.error(
					`[peer] receive notification failed:`,
					notification.method,
					event.data.error
				);
			}
		} catch (error) {
			this.#log?.error(`[peer] receive notification exception:`, notification.method, error);
		}
	}
}
