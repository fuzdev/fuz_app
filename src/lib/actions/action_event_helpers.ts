/**
 * Action event helper functions — type guards, validators, and data creation.
 *
 * @module
 */

import type { Result } from '@fuzdev/fuz_util/result.ts';

import {
	type ActionEventStep,
	type ActionExecutor,
	action_event_step_transitions,
	action_event_phase_transitions
} from './action_event_types.ts';
import type {
	ActionEventData,
	ActionEventRequestResponseData,
	ActionEventRemoteNotificationData
} from './action_event_data.ts';
import type { ActionEventPhase, ActionInitiator, ActionKind } from './action_spec.ts';
import type { JsonrpcErrorObject } from '../http/jsonrpc.ts';
import type { ActionEvent } from './action_event.ts';

// Type guards for action kinds
export const is_request_response = (
	data: ActionEventData
): data is ActionEventRequestResponseData => data.kind === 'request_response';

// Type guards for specific states
export const is_send_request = (
	data: ActionEventData
): data is ActionEventRequestResponseData & { phase: 'send_request' } =>
	data.kind === 'request_response' && data.phase === 'send_request';

export const is_notification_send = (
	data: ActionEventData
): data is ActionEventRemoteNotificationData & { phase: 'send' } =>
	data.kind === 'remote_notification' && data.phase === 'send';

// Combined type guards for specific states with parsed input
// These check for 'parsed' or 'handling' steps since protocol messages
// are created when transitioning from 'parsed' to 'handling'
export const is_send_request_with_parsed_input = <TMethod extends string = string>(
	data: ActionEventData
): data is ActionEventRequestResponseData<TMethod> & {
	phase: 'send_request';
	step: 'parsed' | 'handling';
	input: unknown;
} => is_send_request(data) && (data.step === 'parsed' || data.step === 'handling');

export const is_notification_send_with_parsed_input = <TMethod extends string = string>(
	data: ActionEventData
): data is ActionEventRemoteNotificationData<TMethod> & {
	phase: 'send';
	step: 'parsed' | 'handling';
	input: unknown;
} => is_notification_send(data) && (data.step === 'parsed' || data.step === 'handling');

/**
 * Validate that a step transition is legal per `action_event_step_transitions`.
 *
 * @throws Error if `from → to` is not a permitted transition
 */
export const validate_step_transition = (from: ActionEventStep, to: ActionEventStep): void => {
	if (!action_event_step_transitions[from].includes(to)) {
		throw new Error(`Invalid step transition from '${from}' to '${to}'`);
	}
};

/**
 * Validate that a phase chain is legal per `action_event_phase_transitions`.
 *
 * @throws Error if `from → to` is not the permitted next phase (or `from` is terminal)
 */
export const validate_phase_transition = (from: ActionEventPhase, to: ActionEventPhase): void => {
	const expected = action_event_phase_transitions[from];
	if (expected !== to) {
		throw new Error(`Invalid phase transition from '${from}' to '${to}'`);
	}
};

/** The phase `executor` starts an action in, or `null` when it can't initiate one. */
export const get_initial_phase = (
	kind: ActionKind,
	initiator: ActionInitiator,
	executor: ActionExecutor
): ActionEventPhase | null => {
	if (initiator !== 'both' && initiator !== executor) return null;

	switch (kind) {
		case 'request_response':
			return 'send_request';
		case 'remote_notification':
			return 'send';
		case 'local_call':
			return 'execute';
	}
};

export const should_validate_output = (kind: ActionKind, phase: ActionEventPhase): boolean =>
	(kind === 'request_response' && (phase === 'receive_request' || phase === 'receive_response')) ||
	(kind === 'local_call' && phase === 'execute');

/**
 * Whether an action has run its course: `failed`, or `handled` in a phase with
 * none after it. A `send_request` at `handled` still awaits its response.
 */
export const is_action_complete = (data: ActionEventData): boolean => {
	if (data.step === 'failed') return true;
	if (data.step !== 'handled') return false;

	// Check if in terminal phase
	const next_phase = action_event_phase_transitions[data.phase];
	return next_phase === null;
};

export const create_initial_data = (
	kind: ActionKind,
	phase: ActionEventPhase,
	method: string,
	executor: ActionExecutor,
	input: unknown
): ActionEventData => ({
	kind,
	phase,
	step: 'initial',
	method,
	executor,
	input,
	output: null,
	error: null,
	progress: null,
	request: null,
	response: null,
	notification: null
});

/**
 * The `Result` of an action event: its error whenever it holds one, else its
 * output once `handled`.
 *
 * An error phase keeps its error through `handled`, with or without a handler for
 * it, so a caller needs no `receive_error` handler to see the failure.
 *
 * Check `is_action_complete` first: a `send_request` at `handled`, whose response
 * hasn't come, reads as `{ok: true, value: null}`.
 *
 * @throws Error if the event holds no error and isn't `handled`
 */
export const extract_action_result = (
	event: ActionEvent
): Result<{ value: ActionEventData['output'] }, { error: JsonrpcErrorObject }> => {
	const { data } = event;

	// before `handled`: an error phase ends `handled` with its error still set
	if (data.error) {
		return { ok: false, error: data.error };
	}

	if (data.step === 'handled') {
		return { ok: true, value: data.output };
	}

	throw new Error(`cannot extract result: event in non-terminal state (step: ${data.step})`);
};
