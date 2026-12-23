/**
 * Notifications a backend sends to many WebSocket connections at once, through a typed
 * method for each action spec (`create_broadcast_api`).
 *
 * It is the sending half beside `register_action_ws`, which answers what clients send.
 * Progress on one request goes through `ctx.notify` in its handler instead, which reaches
 * only the connection that asked.
 *
 * @module
 */

import { Logger, type Logger as LoggerType } from '@fuzdev/fuz_util/log.ts';
import { parse } from '@fuzdev/fuz_schema/schema.ts';

import { create_jsonrpc_notification, to_jsonrpc_params } from '../http/jsonrpc_helpers.ts';
import type { ActionSpecUnion } from './action_spec.ts';
import type { ConnectionRegistry, ConnectionIdentity } from './connection_registry.ts';

/**
 * What a broadcast is sent through: the fan-out half of `ConnectionRegistry`, narrow so
 * that a test can stand in for it.
 */
export type BroadcastTarget = Pick<ConnectionRegistry, 'broadcast' | 'broadcast_filtered'>;

/**
 * Whether a connection hears a broadcast. It runs for each admitted connection on every
 * send, so keep it fast. A throw is logged and ends the broadcast, so the connections
 * after that one miss the message.
 *
 * `method` is the spec's, and `input` the payload as its input schema parsed it.
 */
export type ShouldDeliverFn = (
	connection: Readonly<ConnectionIdentity>,
	method: string,
	input: unknown
) => boolean;

export interface CreateBroadcastApiOptions {
	/**
	 * The registry to send on, such as an endpoint's `AppServer.ws_endpoints[path]`, or
	 * the one a `WsEndpointSpec.registry` supplies.
	 */
	registry: BroadcastTarget;
	/**
	 * The specs that each get a method, typically the `remote_notification` ones the
	 * backend initiates. Any kind is accepted: only `method` and `input` are read.
	 */
	specs: ReadonlyArray<ActionSpecUnion>;
	/**
	 * Where a refused input and a failed send are logged. `null` logs nothing.
	 *
	 * @default new Logger('[broadcast]')
	 */
	log?: LoggerType | null;
	/** Which admitted connections hear a broadcast. All of them when omitted. */
	should_deliver?: ShouldDeliverFn;
}

/**
 * Creates an object with a method for each spec, keyed by `spec.method`, that parses its
 * input with the spec's schema and broadcasts it as a JSON-RPC notification.
 *
 * A method never throws or rejects. A refused input is logged and not sent, and a failed
 * send is logged. The registry has the message when the method returns, and a broadcast
 * that reaches no connection is not an error.
 *
 * The parsed input is the notification's `params`. One that isn't an object, such as an
 * array, goes out as `{value: input}`, and a void or `null` one with no `params`.
 *
 * `TApi` is an unchecked cast, so keep the interface and `specs` in step, or generate
 * both (`generate_backend_actions_api`).
 *
 * @example
 * ```ts
 * export interface BackendActionsApi {
 *   filer_change: (input: ActionCallInputs['filer_change']) => Promise<void>;
 *   workspace_changed: (input: ActionCallInputs['workspace_changed']) => Promise<void>;
 * }
 *
 * const api = create_broadcast_api<BackendActionsApi>({
 *   registry: app_server.ws_endpoints['/api/ws']!,
 *   specs: [filer_change_action_spec, workspace_changed_action_spec],
 * });
 * ```
 */
export const create_broadcast_api = <TApi extends object>(
	options: CreateBroadcastApiOptions
): TApi => {
	const { registry, specs, should_deliver } = options;
	const log = options.log === undefined ? new Logger('[broadcast]') : options.log;

	const api: Record<string, (input: unknown) => Promise<void>> = {};

	for (const spec of specs) {
		const { method } = spec;
		const send = (input: unknown): void => {
			try {
				const parsed = parse(spec.input, input);
				if (!parsed.ok) {
					log?.error(`[${method}] input validation failed:`, parsed.issues);
					return;
				}

				const notification = create_jsonrpc_notification(method, to_jsonrpc_params(parsed.value));

				if (should_deliver) {
					registry.broadcast_filtered(notification, (identity) =>
						should_deliver(identity, method, parsed.value)
					);
				} else {
					registry.broadcast(notification);
				}
			} catch (error) {
				log?.error(`[${method}] unexpected error:`, error);
			}
		};
		// the broadcast is synchronous; the method stays `Promise<void>`, the
		// shape `BackendActionsApi` declares
		api[method] = (input: unknown): Promise<void> => {
			send(input);
			return Promise.resolve();
		};
	}

	return api as unknown as TApi;
};
