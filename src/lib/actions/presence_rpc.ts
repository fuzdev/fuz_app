/**
 * The presence verbs over one socket (`create_presence_rpc`), and the presence
 * notifications' `receive` handlers (`to_presence_notification_handlers`). No
 * Svelte here, so a consumer off the browser builds them too.
 *
 * @module
 */

import {
	PRESENCE_NOTIFICATION_METHODS,
	presence_hold_action_spec,
	presence_release_action_spec,
	presence_unwatch_action_spec,
	presence_watch_action_spec,
	type PresenceAdmitInput,
	type PresenceEndInput,
	type PresenceNotificationMethod,
	type PresenceSetIdsOutput,
	type PresenceWatchOutput
} from './presence_action_specs.ts';
import {
	create_ws_rpc_call,
	to_ws_notification_handlers,
	to_ws_rpc_connection,
	type WsNotificationHandler,
	type WsRequestSocket,
	type WsRpcResult
} from './ws_request_rpc.ts';

/**
 * The presence verbs over one socket, and the socket's identity. Each verb
 * takes its `set_ids` (and an `acting` actor, optionally) and answers its
 * parsed output, or the refusal; none throws.
 */
export interface PresenceRpc {
	presence_watch: (input: PresenceAdmitInput) => Promise<WsRpcResult<PresenceWatchOutput>>;
	presence_unwatch: (input: PresenceEndInput) => Promise<WsRpcResult<PresenceSetIdsOutput>>;
	presence_hold: (input: PresenceAdmitInput) => Promise<WsRpcResult<PresenceSetIdsOutput>>;
	presence_release: (input: PresenceEndInput) => Promise<WsRpcResult<PresenceSetIdsOutput>>;
	/**
	 * The open connection — a value that changes each time the socket opens,
	 * compared by identity — or `null` while the socket is down. Watches and
	 * holds belong to one connection; when this changes they are gone.
	 */
	readonly connection: object | null;
}

/**
 * The presence verbs straight over the socket's `request`
 * (`create_ws_rpc_call`: never queued, never over HTTP, each answer parsed
 * forward-compatibly), as `create_room_rpc` builds the room verbs.
 *
 * @param socket - the socket the presence verbs go over
 * @returns the verbs, and `connection` — the open connection, else `null`
 */
export const create_presence_rpc = (socket: WsRequestSocket): PresenceRpc => ({
	presence_watch: create_ws_rpc_call(
		socket,
		presence_watch_action_spec.method,
		presence_watch_action_spec.output
	),
	presence_unwatch: create_ws_rpc_call(
		socket,
		presence_unwatch_action_spec.method,
		presence_unwatch_action_spec.output
	),
	presence_hold: create_ws_rpc_call(
		socket,
		presence_hold_action_spec.method,
		presence_hold_action_spec.output
	),
	presence_release: create_ws_rpc_call(
		socket,
		presence_release_action_spec.method,
		presence_release_action_spec.output
	),
	get connection() {
		return to_ws_rpc_connection(socket);
	}
});

const presence_notification_methods: ReadonlySet<string> = new Set(PRESENCE_NOTIFICATION_METHODS);

/** Whether `method` is one of the `presence_*` notifications the presence registry sends. */
export const is_presence_notification_method = (
	method: string
): method is PresenceNotificationMethod => presence_notification_methods.has(method);

/**
 * A `receive` handler for every presence notification, each handing its
 * params to `receive`. Keyed by `PresenceNotificationMethod`, so a consumer's
 * generated `FrontendActionHandlers` takes it as a spread, and a notification
 * the spine adds reaches the client with no list to keep.
 *
 * @param receive - the client's `receive`
 * @returns a handler per presence notification
 */
export const to_presence_notification_handlers = (
	receive: (method: PresenceNotificationMethod, params: unknown) => void
): Record<PresenceNotificationMethod, WsNotificationHandler> =>
	to_ws_notification_handlers(PRESENCE_NOTIFICATION_METHODS, receive);
