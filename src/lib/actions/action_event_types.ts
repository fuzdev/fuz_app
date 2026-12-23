/**
 * Action event type definitions — state machine constants and environment interface.
 *
 * @module
 */

import { literals, type Infer } from '@fuzdev/fuz_schema/schema.ts';
import type { Logger } from '@fuzdev/fuz_util/log.ts';

import type { ActionEventPhase, ActionKind, ActionSpecUnion } from './action_spec.ts';

export const ActionExecutor = literals(['frontend', 'backend']);
export type ActionExecutor = Infer<typeof ActionExecutor>;

export const ActionEventStep = literals(['initial', 'parsed', 'handling', 'handled', 'failed']);
export type ActionEventStep = Infer<typeof ActionEventStep>;

// The constants below use `Record<K, V> = {...}` rather than
// `as const satisfies Record<K, V>`. The typed annotation gives full
// completeness checking (TS rejects missing keys, excess keys, and wrong
// value types on the object literal) without narrowing lookups to literal
// tuple types — a `satisfies` shape forces every `X[k]` reader to widen
// back to `ReadonlyArray<V>` themselves to call `.includes(...)`.

export const action_event_step_transitions: Record<
	ActionEventStep,
	ReadonlyArray<ActionEventStep>
> = {
	initial: ['parsed', 'failed'],
	parsed: ['handling', 'failed'],
	handling: ['handled', 'failed'],
	handled: [],
	failed: []
};

export const action_event_phase_by_kind: Record<ActionKind, ReadonlyArray<ActionEventPhase>> = {
	request_response: [
		'send_request',
		'receive_request',
		'send_response',
		'receive_response',
		'send_error',
		'receive_error'
	],
	remote_notification: ['send', 'receive'],
	local_call: ['execute']
};

/**
 * The phase `ActionEvent.transition` moves to from each, or `null` from a terminal
 * one. `send_error` and `receive_error` are nobody's next phase: a failure moves an
 * event there.
 */
export const action_event_phase_transitions: Record<ActionEventPhase, ActionEventPhase | null> = {
	send_request: 'receive_response',
	receive_request: 'send_response',
	send_response: null,
	receive_response: null,
	send_error: null,
	receive_error: null,
	send: null,
	receive: null,
	execute: null
};

export interface ActionEventEnvironment {
	readonly executor: ActionExecutor;
	lookup_action_handler: (
		method: string,
		phase: ActionEventPhase
	) => ((event: any) => any) | undefined;
	lookup_action_spec: (method: string) => ActionSpecUnion | undefined;
	/**
	 * Where dispatch diagnostics go, such as failed sends, and inbound messages with an
	 * unknown method or an input that doesn't parse. A throw in a `receive_request`
	 * handler goes into the reply, and is logged only when production hides its
	 * message there. Unset falls back to `console_action_log`; `null` silences them.
	 */
	readonly log?: ActionLog | null;
}

/** The logging surface the action dispatch path uses. */
export type ActionLog = Pick<Logger, 'error' | 'warn' | 'debug'>;

/**
 * Fallback log for environments that leave `log` unset: warnings and errors
 * go to `console`, so a notification that fails to parse, or whose handler
 * throws, is visible rather than silently dropped; per-message debug chatter
 * is discarded. A plain `console` adapter rather than a `Logger` so it's safe
 * in any runtime, the browser included.
 */
export const console_action_log: ActionLog = {
	error: (...args) => console.error(...args),
	warn: (...args) => console.warn(...args),
	debug: () => {}
};

/**
 * Resolve the log diagnostics go to, from an environment or a transport's options.
 *
 * @returns the owner's `log`, `console_action_log` when it's unset, or
 *   `null` when it's explicitly `null`
 */
export const resolve_action_log = (
	owner: ActionEventEnvironment | { readonly log?: ActionLog | null } | undefined
): ActionLog | null => (owner?.log === undefined ? console_action_log : owner.log);
