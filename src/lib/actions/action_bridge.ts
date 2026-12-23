/**
 * Bridge from a notification `ActionSpec` to the SSE `EventSpec` it pushes as.
 *
 * Request/response actions are served by the RPC and WS dispatchers
 * (`actions/action_rpc.ts`, `actions/register_action_ws.ts`), never as REST
 * routes.
 *
 * @module
 */

import type { ActionSpec } from './action_spec.ts';
import type { EventSpec } from '../realtime/sse.ts';

export interface ActionEventOptions {
	channel?: string;
}

/**
 * The `EventSpec` a `remote_notification` action is pushed as over SSE.
 *
 * @throws Error if `spec` is of another kind
 */
export const create_action_event_spec = (
	spec: ActionSpec,
	options?: ActionEventOptions
): EventSpec => {
	if (spec.kind !== 'remote_notification') {
		throw new Error(
			`Cannot derive event spec from action '${spec.method}': kind is '${
				spec.kind
			}' (must be 'remote_notification')`
		);
	}
	return {
		method: spec.method,
		params: spec.input,
		description: spec.description,
		channel: options?.channel
	};
};
