/**
 * The `cancel` protocol action: a client's notification that aborts one of its requests
 * in flight, `{jsonrpc, method: 'cancel', params: {request_id}}`.
 *
 * The WebSocket dispatcher acts on it itself, so it is a spec with no handler: it aborts
 * the `ctx.signal` of the pending request with that id on the same socket. An id that
 * isn't pending is ignored, so a cancel that crosses the response is safe. Invalid params
 * are ignored too. `FrontendWebsocketClient.request` sends one when its `signal` aborts.
 *
 * @module
 */

import { object, void as fuz_void, type Infer } from '@fuzdev/fuz_schema/schema.ts';

import { JsonrpcRequestId } from '../http/jsonrpc.ts';
import type { RemoteNotificationActionSpec } from './action_spec.ts';
import type { Action } from './action_types.ts';

export const CancelNotificationParams = object({
	request_id: JsonrpcRequestId
});
export type CancelNotificationParams = Infer<typeof CancelNotificationParams>;

export const cancel_action_spec = {
	method: 'cancel',
	kind: 'remote_notification',
	initiator: 'frontend',
	auth: null,
	side_effects: true,
	input: CancelNotificationParams,
	output: fuz_void,
	async: true,
	description:
		'Client-initiated cancellation of an in-flight request by id. Dispatcher-handled: aborts the ctx.signal of the matching pending request on the same socket. Unknown or completed ids no-op.'
} satisfies RemoteNotificationActionSpec;

/**
 * `cancel_action_spec` as an `Action`, a member of `protocol_actions`. The WebSocket
 * dispatcher honors a `cancel` whether or not this is registered. Registering it lists the
 * method among the endpoint's actions.
 */
export const cancel_action: Action = { spec: cancel_action_spec };
