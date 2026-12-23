/**
 * The shared heartbeat, a protocol action whose spec and handler fuz_app ships.
 *
 * `FrontendWebsocketClient` sends a `heartbeat` request once either direction has been idle for
 * its interval. On both ends any inbound frame counts as life, so the handler keeps no state:
 * the request resets the server's receive timeout, and the answer resets the client's.
 *
 * @module
 */

import { object, void as fuz_void } from '@fuzdev/fuz_schema/schema.ts';

import type { RequestResponseActionSpec } from './action_spec.ts';
import type { Action } from './action_types.ts';

/**
 * The spec of `heartbeat_action`. It resolves no actor and gates on no role: the upgrade resolved
 * the actor and applied the endpoint's role gate, if it has one.
 */
export const heartbeat_action_spec = {
	method: 'heartbeat',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'none' },
	side_effects: false,
	input: fuz_void,
	output: object({}),
	async: true,
	description: 'Shared activity ping — keeps the socket alive and exercises the dispatch path.'
} satisfies RequestResponseActionSpec;

export const heartbeat_handler = (): Record<string, never> => ({});

/**
 * The heartbeat's spec and handler, for a server's `actions`. `protocol_actions` includes it. A
 * server without it answers each heartbeat with an error, which keeps the socket alive as well.
 */
export const heartbeat_action: Action = {
	spec: heartbeat_action_spec,
	handler: heartbeat_handler
};
