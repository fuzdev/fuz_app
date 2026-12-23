/**
 * Action specs: the contract of an action, which the dispatchers, the typed client, and
 * the codegen all read.
 *
 * A spec is a plain object, written with `satisfies`
 * (`satisfies RequestResponseActionSpec`) so its literal types survive. Nothing parses
 * a spec at runtime. `compile_action_registry` checks the ones a server registers.
 *
 * @see `actions/action_rpc.ts` for the JSON-RPC dispatcher
 * @see `actions/register_action_ws.ts` for the WebSocket dispatcher
 *
 * @module
 */

import {
	literals,
	type Infer,
	type void as fuz_void,
	type AnySchema
} from '@fuzdev/fuz_schema/schema.ts';

import type { RateLimitKey } from '../rate_limiter.ts';
import type { RouteAuth } from '../http/auth_shape.ts';

export const ACTION_KINDS = ['request_response', 'remote_notification', 'local_call'] as const;
export const ActionKind = literals(ACTION_KINDS);
export type ActionKind = Infer<typeof ActionKind>;

export const ACTION_INITIATORS = ['frontend', 'backend', 'both'] as const;
export const ActionInitiator = literals(ACTION_INITIATORS);
export type ActionInitiator = Infer<typeof ActionInitiator>;

/** The fields every action spec carries; each kind narrows some of them. */
export interface ActionSpec {
	method: string;
	kind: ActionKind;
	/**
	 * Which side starts the action. The client and the codegen read it, and the server's
	 * dispatchers don't: a `request_response` action they hold a handler for answers a
	 * client even when this is `'backend'`.
	 */
	initiator: ActionInitiator;
	/**
	 * Who may call the action. `null` for a `remote_notification` or a `local_call`,
	 * which no auth gate covers.
	 */
	auth: RouteAuth | null;
	/**
	 * Whether the action writes. `true` runs a `request_response` handler in a transaction
	 * and refuses the call over `GET`. `false` runs it with no transaction.
	 */
	side_effects: boolean;
	input: AnySchema;
	/** The server checks a result against it only under DEV, where a mismatch is logged. */
	output: AnySchema;
	async: boolean;
	description: string;
	/**
	 * The method of the `remote_notification` this action's handler sends as progress,
	 * with `ctx.notify`. The codegen leaves that method out of the broadcast API. Nothing
	 * checks that a spec of that name exists.
	 */
	streams?: string;
	/**
	 * The codes this action's handler may answer in `error.data.reason`, written as the
	 * constants it throws (`ERROR_ROLE_GRANT_OFFER_*`). Nothing checks them at runtime.
	 * Leave it unset for an action that answers only the standard errors.
	 */
	error_reasons?: ReadonlyArray<string>;
	/**
	 * The limiter this action is charged to (`RateLimitKey`), over HTTP and WebSocket
	 * alike. Unset, the action isn't rate limited. Read only on a `request_response`.
	 * Every value but `'ip'` needs `auth.account: 'required'`.
	 *
	 * A call is charged once the auth gates and the limiters admit it, whatever comes of
	 * it: invalid params, a failed handler, and a success all count.
	 */
	rate_limit?: RateLimitKey;
}

/** A request answered with a response, through the auth gate. */
export interface RequestResponseActionSpec extends ActionSpec {
	kind: 'request_response';
	auth: RouteAuth;
	async: true;
}

/** A one-way message; its output is fuz_schema's void schema, `s.void`. */
export interface RemoteNotificationActionSpec extends ActionSpec {
	kind: 'remote_notification';
	auth: null;
	side_effects: true;
	output: typeof fuz_void;
	async: true;
}

/**
 * A call the client runs itself, through its own handler, such as one that wraps an API
 * outside the action system. With `async: false` the client's method returns the value or
 * throws, not a promise of a `Result`.
 */
export interface LocalCallActionSpec extends ActionSpec {
	kind: 'local_call';
	auth: null;
}

/** Any action spec, discriminated by `kind`. */
export type ActionSpecUnion =
	RequestResponseActionSpec | RemoteNotificationActionSpec | LocalCallActionSpec;

/** Whether `value` looks like an action spec: it has a `method`, of any type, and one of the `ACTION_KINDS`. */
export const is_action_spec = (value: unknown): value is ActionSpecUnion =>
	value !== null &&
	typeof value === 'object' &&
	'method' in value &&
	'kind' in value &&
	(ACTION_KINDS as ReadonlyArray<unknown>).includes(value.kind);

export const ACTION_EVENT_PHASES = [
	'send_request',
	'receive_request',
	'send_response',
	'receive_response',
	'send_error',
	'receive_error',
	'send',
	'receive',
	'execute'
] as const;
export const ActionEventPhase = literals(ACTION_EVENT_PHASES);
export type ActionEventPhase = Infer<typeof ActionEventPhase>;
