/**
 * The room verbs over one socket (`create_room_rpc`), what `RoomClient`
 * (`actions/room_client.svelte.ts`) sends through, and the room notifications'
 * `receive` handlers (`to_room_notification_handlers`). No Svelte here, so a
 * consumer off the browser builds them too.
 *
 * @module
 */

import {
	ROOM_NOTIFICATION_METHODS,
	room_join_action_spec,
	room_leave_action_spec,
	room_send_action_spec,
	room_state_set_action_spec,
	room_unwatch_action_spec,
	room_watch_action_spec,
	type RoomIdInput,
	type RoomJoinInput,
	type RoomJoinOutput,
	type RoomLeaveOutput,
	type RoomNotificationMethod,
	type RoomOccupancy,
	type RoomSendInput,
	type RoomStateSetInput,
	type RoomStateSetOutput,
	type RoomUnwatchOutput,
	type RoomWatchInput
} from './room_action_specs.ts';
import {
	create_ws_rpc_call,
	to_ws_notification_handlers,
	to_ws_rpc_connection,
	type WsNotificationHandler,
	type WsRequestSocket,
	type WsRpcResult
} from './ws_request_rpc.ts';

/**
 * The room verbs over one socket, and the socket's identity — what
 * `RoomClient` needs of the connection. `create_room_rpc` builds it over a
 * `WsRequestSocket`; a test passes a fake.
 */
export interface RoomRpc {
	room_join: (input: RoomJoinInput) => Promise<WsRpcResult<RoomJoinOutput>>;
	room_leave: (input: RoomIdInput) => Promise<WsRpcResult<RoomLeaveOutput>>;
	room_send: (input: RoomSendInput) => Promise<WsRpcResult<null>>;
	room_state_set: (input: RoomStateSetInput) => Promise<WsRpcResult<RoomStateSetOutput>>;
	room_watch: (input: RoomWatchInput) => Promise<WsRpcResult<RoomOccupancy>>;
	room_unwatch: (input: RoomIdInput) => Promise<WsRpcResult<RoomUnwatchOutput>>;
	/**
	 * The open connection — a value that changes each time the socket opens,
	 * compared by identity — or `null` while the socket is down. Seats and
	 * watches belong to one connection; when this changes they are gone.
	 * Reactive when it reads reactive state, so an `$effect` calling
	 * `RoomClient.sync_connection` reruns on a change.
	 */
	readonly connection: object | null;
}

/**
 * The room verbs straight over the socket's `request` (`create_ws_rpc_call`:
 * never queued, never over HTTP, each answer parsed forward-compatibly).
 *
 * @param socket - the socket the room verbs go over
 * @returns the verbs, and `connection` — the open connection, else `null`
 */
export const create_room_rpc = (socket: WsRequestSocket): RoomRpc => ({
	room_join: create_ws_rpc_call(socket, room_join_action_spec.method, room_join_action_spec.output),
	room_leave: create_ws_rpc_call(
		socket,
		room_leave_action_spec.method,
		room_leave_action_spec.output
	),
	room_send: create_ws_rpc_call(socket, room_send_action_spec.method, room_send_action_spec.output),
	room_state_set: create_ws_rpc_call(
		socket,
		room_state_set_action_spec.method,
		room_state_set_action_spec.output
	),
	room_watch: create_ws_rpc_call(
		socket,
		room_watch_action_spec.method,
		room_watch_action_spec.output
	),
	room_unwatch: create_ws_rpc_call(
		socket,
		room_unwatch_action_spec.method,
		room_unwatch_action_spec.output
	),
	get connection() {
		return to_ws_rpc_connection(socket);
	}
});

const room_notification_methods: ReadonlySet<string> = new Set(ROOM_NOTIFICATION_METHODS);

/** Whether `method` is one of the `room_*` notifications `RoomClient.receive` takes. */
export const is_room_notification_method = (method: string): method is RoomNotificationMethod =>
	room_notification_methods.has(method);

/**
 * A `receive` handler for every room notification, each handing its params to
 * `receive` (`RoomClient.receive`). Keyed by `RoomNotificationMethod`, so a
 * consumer's generated `FrontendActionHandlers` takes it as a spread, and a
 * notification the spine adds reaches the client with no list to keep:
 *
 * ```ts
 * const handlers: FrontendActionHandlers = {
 *   ...to_room_notification_handlers((method, params) => rooms.receive(method, params))
 * };
 * ```
 *
 * @param receive - the client's `receive`
 * @returns a handler per room notification
 */
export const to_room_notification_handlers = (
	receive: (method: RoomNotificationMethod, params: unknown) => void
): Record<RoomNotificationMethod, WsNotificationHandler> =>
	to_ws_notification_handlers(ROOM_NOTIFICATION_METHODS, receive);
