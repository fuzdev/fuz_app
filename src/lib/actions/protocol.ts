/**
 * Canonical bundles of fuz_app's protocol actions (`heartbeat`, `cancel`, and
 * `peer/ping`): wire-protocol concerns fuz_app ships, not consumer domain logic.
 *
 * A new protocol action goes in `protocol_actions`, and its method in the codegen's
 * `PROTOCOL_ACTION_METHODS`.
 *
 * @module
 */

import type { ActionSpecUnion } from './action_spec.ts';
import type { Action } from './action_types.ts';
import { cancel_action } from './cancel.ts';
import { heartbeat_action } from './heartbeat.ts';
import { peer_ping_action } from './peer_ping.ts';
import { role_grant_offer_create_action_spec } from '../auth/role_grant_offer_action_specs.ts';
import { role_grant_offer_notification_actions } from '../auth/role_grant_offer_notifications.ts';

/**
 * The protocol actions for a WebSocket endpoint's `actions`. An endpoint without
 * them answers `heartbeat` and `peer/ping` with `method_not_found`. The dispatcher
 * honors `cancel` either way (`cancel_action`).
 *
 * ```ts
 * register_action_ws({actions: [...protocol_actions, ...consumer_actions], ...})
 * ```
 */
export const protocol_actions: ReadonlyArray<Action> = [
	heartbeat_action,
	cancel_action,
	peer_ping_action
];

/**
 * The specs of `protocol_actions`, for `ActionRegistry` construction on the
 * frontend. Spread them beside the generated `action_specs`, which leaves them out
 * unless `include_protocol_actions` is set (`actions/action_codegen.ts`):
 *
 * ```ts
 * new ActionRegistry([...protocol_action_specs, ...action_specs])
 * ```
 */
export const protocol_action_specs: ReadonlyArray<ActionSpecUnion> = protocol_actions.map(
	(a) => a.spec
);

const PROTOCOL_METHODS: ReadonlySet<string> = new Set(protocol_actions.map((a) => a.spec.method));

/**
 * The WebSocket action set for an RPC action list: `protocol_actions` first,
 * then every action of `rpc_actions` that is not a protocol action — so one
 * set of handler closures serves both transports, and a protocol action the
 * RPC list carries (`peer_ping_action`, which an HTTP caller must reach to be
 * refused `peer_no_transport`) is not registered twice.
 *
 * When `rpc_actions` carries the role_grant_offer actions (it holds
 * `role_grant_offer_create`), the role_grant_offer notifications follow, as
 * the handler-less `role_grant_offer_notification_actions`, so the WS
 * endpoint's surface lists what those actions push. A request naming one is
 * answered `method_not_found`.
 *
 * What a `WsEndpointSpec` that omits `actions` serves, from the server's sole
 * RPC endpoint (`actions/ws_endpoint_spec.ts`).
 */
export const to_ws_actions = (rpc_actions: ReadonlyArray<Action>): Array<Action> => {
	const actions = [
		...protocol_actions,
		...rpc_actions.filter((a) => !PROTOCOL_METHODS.has(a.spec.method))
	];
	if (rpc_actions.some((a) => a.spec.method === role_grant_offer_create_action_spec.method)) {
		actions.push(...role_grant_offer_notification_actions);
	}
	return actions;
};
