/**
 * ActionEvent — state machine for action lifecycle management.
 *
 * Manages an action through its phases (send_request → receive_response, etc.)
 * and steps (initial → parsed → handling → handled/failed).
 *
 * @module
 */
import { parse, type SchemaIssue, type AnySchema } from '@fuzdev/fuz_schema/schema.ts';

import { create_uuid } from '../primitive_schemas.ts';
import { to_error_message } from '@fuzdev/fuz_util/error.ts';

import type { ActionEventPhase, ActionKind, ActionSpecUnion } from './action_spec.ts';
import {
	create_jsonrpc_request,
	create_jsonrpc_response,
	create_jsonrpc_error_response,
	create_jsonrpc_notification,
	to_jsonrpc_params,
	is_jsonrpc_error_response
} from '../http/jsonrpc_helpers.ts';
import {
	dev_only,
	jsonrpc_error_messages,
	to_thrown_jsonrpc_error,
	UNKNOWN_ERROR_MESSAGE
} from '../http/jsonrpc_errors.ts';
import { safe_parse_dropping_unknown_keys } from '../http/schema_helpers.ts';
import { resolve_issues_invalid_reason } from '../schema_meta.ts';
import { format_issues, to_wire_issues, type WireIssue } from '../schema_issues.ts';
import type {
	JsonrpcRequest,
	JsonrpcResponseOrError,
	JsonrpcNotification,
	JsonrpcErrorObject
} from '../http/jsonrpc.ts';
import {
	resolve_action_log,
	type ActionEventEnvironment,
	type ActionEventStep
} from './action_event_types.ts';
import type { ActionEventData, ActionEventDataUnion } from './action_event_data.ts';
import {
	validate_step_transition,
	validate_phase_transition,
	should_validate_output,
	is_action_complete,
	create_initial_data,
	get_initial_phase,
	is_request_response,
	is_send_request_with_parsed_input,
	is_notification_send_with_parsed_input
} from './action_event_helpers.ts';

/**
 * `error.data.reason` on the `internal_error` a client reports when a
 * response's `result` fails `spec.output` — a remote bug, distinct from the
 * `invalid_params` / `validation_error` a caller's own bad input produces.
 */
export const ERROR_RESPONSE_OUTPUT_INVALID = 'response_output_invalid' as const;

/**
 * `error.data` for a local input parse failure: the issues as `WireIssue`s,
 * and the declared `invalid_reason` of the first issue's field — the reason
 * the server would answer the same input with, so a caller matching
 * `data.reason` reads one value whichever side refused.
 */
const to_local_invalid_params_data = (
	input: AnySchema,
	issues: Array<SchemaIssue>,
	value: unknown
): { validation_errors: Array<WireIssue>; reason?: string } => {
	const reason = resolve_issues_invalid_reason(input, issues, value);
	const validation_errors = to_wire_issues(issues);
	return reason === undefined ? { validation_errors } : { validation_errors, reason };
};

// TODO maybe just use runes in this module and remove `observe`
export type ActionEventChangeObserver<TMethod extends string = string> = (
	new_data: ActionEventDataUnion<TMethod>,
	old_data: ActionEventDataUnion<TMethod>,
	event: ActionEvent<TMethod>
) => void;

/**
 * Action event that manages the lifecycle of an action through its state machine.
 */
export class ActionEvent<
	TMethod extends string = string,
	TPhase extends ActionEventPhase = ActionEventPhase,
	TStep extends ActionEventStep = ActionEventStep
> {
	#data: ActionEventDataUnion<TMethod>;
	#listeners: Set<ActionEventChangeObserver<TMethod>> = new Set();

	/**
	 * Whether this event answers a remote caller's request, so an error it ends on
	 * is sent to them. Fixed by the phase it starts in: `send_error` alone can't
	 * tell a request received from one that failed to send.
	 */
	readonly #answers_remote: boolean;

	readonly environment: ActionEventEnvironment;
	/**
	 * `method` narrows to `TMethod` so consumers passing a typed `TApi` to
	 * `create_rpc_client` get `event.spec.method` typed as the union of
	 * their API's method names rather than plain `string`. The runtime
	 * value comes from `lookup_action_spec(method)` keyed off the Proxy
	 * get trap, so the narrowing matches the dispatched method.
	 */
	readonly spec: ActionSpecUnion & { method: TMethod };

	get data(): ActionEventDataUnion<TMethod> & { phase: TPhase; step: TStep } {
		return this.#data as ActionEventDataUnion<TMethod> & { phase: TPhase; step: TStep };
	}

	constructor(
		environment: ActionEventEnvironment,
		spec: ActionSpecUnion,
		data: ActionEventDataUnion<TMethod>
	) {
		this.environment = environment;
		this.spec = spec as ActionSpecUnion & { method: TMethod };
		this.#data = data;
		this.#answers_remote =
			data.kind === 'request_response' &&
			(data.phase === 'receive_request' || data.phase === 'send_response');
	}

	toJSON(): ActionEventDataUnion<TMethod> {
		return structuredClone(this.#data);
	}

	// TODO rethink the reactivity of this class, maybe just use `$state` or `$state.raw`?
	// does that have any negative implications when used on the backend?
	/**
	 * Subscribe a listener fired on every `data` transition.
	 *
	 * @param listener - called with `(new_data, old_data, event)` after each mutation
	 * @returns unsubscribe function
	 * @mutates this - adds `listener` to the internal observer set
	 */
	observe(listener: ActionEventChangeObserver<TMethod>): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/**
	 * Replace the event's `data` and notify observers.
	 *
	 * @mutates this - sets `data` and fires every registered observer in insertion order
	 */
	set_data(new_data: ActionEventDataUnion<TMethod>): void {
		const old_data = this.#data;
		this.#data = new_data;

		// Notify listeners
		for (const listener of this.#listeners) {
			listener(new_data, old_data, this);
		}
	}

	/**
	 * Parse the event's payload against the action's schemas — `spec.input`
	 * for outgoing and incoming calls, `spec.output` for a received response.
	 *
	 * A received response's `result` is validated like any other inbound data,
	 * except that keys `spec.output` doesn't declare are dropped rather than
	 * refused (`safe_parse_dropping_unknown_keys`). On success `output` becomes
	 * the parsed value (brands, defaults, and transforms applied); on any
	 * other mismatch the event moves to `receive_error` with an
	 * `internal_error` whose `data.reason` is `ERROR_RESPONSE_OUTPUT_INVALID`
	 * (the remote broke its contract — not the caller's input), the same path
	 * an error response takes.
	 *
	 * A received `remote_notification`'s params drop undeclared keys the same
	 * way; a missing or mistyped key still fails the event (`failed`, with
	 * `invalid_params`). Every other input is parsed strictly.
	 *
	 * @returns `this` for chaining with `handle_async` / `handle_sync`
	 * @mutates this - transitions step from `initial` to `parsed` (or to
	 *   `failed` / `receive_error` on validation or response error)
	 * @throws Error if called from a step other than `initial`
	 */
	parse(): this {
		if (this.#data.step !== 'initial') {
			throw new Error(`cannot parse from step '${this.#data.step}' - must be 'initial'`);
		}

		// Check for error in response - transition to receive_error instead of failing
		if (is_jsonrpc_error_response(this.#data.response)) {
			if (this.#data.kind === 'request_response' && this.#data.phase === 'receive_response') {
				// Transition to receive_error instead of failing
				this.#transition_to_error_phase('receive_error', this.#data.response.error);
				return this;
			}
			// Fallback for unexpected phases
			this.#fail(this.#data.response.error);
			return this;
		}

		if (this.#data.kind === 'request_response') {
			// The remote's result is untrusted — validate it like inbound input,
			// tolerating keys a newer remote added (`safe_parse_dropping_unknown_keys`).
			// Input was already validated in the predecessor phase.
			if (this.#data.phase === 'receive_response') {
				const parsed = safe_parse_dropping_unknown_keys(this.spec.output, this.#data.output);
				if (parsed.ok) {
					this.#transition_step('parsed', { output: parsed.value });
				} else {
					this.#transition_to_error_phase(
						'receive_error',
						jsonrpc_error_messages.internal_error(
							`response failed output validation for ${this.spec.method}: ${format_issues(
								parsed.issues
							)}`,
							{
								reason: ERROR_RESPONSE_OUTPUT_INVALID,
								validation_errors: to_wire_issues(parsed.issues)
							}
						)
					);
				}
				return this;
			}
			// Output was validated when the handler completed in `receive_request`.
			if (this.#data.phase === 'send_response') {
				this.#transition_step('parsed');
				return this;
			}
		}

		// A pushed notification is the remote's data like a response's result:
		// keys a newer remote added are dropped, so it doesn't break an older
		// tab. Every other input (a call's own, a received request's) is strict.
		const parsed =
			this.#data.kind === 'remote_notification' && this.#data.phase === 'receive'
				? safe_parse_dropping_unknown_keys(this.spec.input, this.#data.input)
				: parse(this.spec.input, this.#data.input);
		if (parsed.ok) {
			this.#transition_step('parsed', { input: parsed.value });
		} else {
			// Input validation errors fail immediately without transitioning to error phases.
			// Design decision: Input validation failures are client-side programming errors
			// that should be caught during development, not runtime errors requiring error handlers.
			// Handler errors (network, server, business logic) DO transition to error phases.
			this.#fail(
				// no need to protect this info
				jsonrpc_error_messages.invalid_params(
					`failed to parse input: ${format_issues(parsed.issues)}`,
					to_local_invalid_params_data(this.spec.input, parsed.issues, this.#data.input)
				)
			);
		}

		return this;
	}

	/**
	 * Execute the handler for the current phase.
	 *
	 * @mutates this - transitions step `parsed → handling → handled`, or to
	 *   `failed` / `send_error` / `receive_error` on handler throw. No-op
	 *   when already `failed`.
	 * @throws Error if called from a step other than `parsed` (or `failed`,
	 *   which no-ops). Handler-thrown `ThrownJsonrpcError` is caught and
	 *   routed through error phases; other throws are wrapped as
	 *   `internal_error` carrying the thrown message (see `#to_handler_error`).
	 */
	// TODO add timeout support
	// TODO add cancellation support
	async handle_async(): Promise<void> {
		if (this.#data.step === 'failed') {
			return; // already failed, no-op
		}
		if (this.#data.step !== 'parsed') {
			throw new Error(`cannot handle from step '${this.#data.step}' - must be 'parsed'`);
		}

		this.#transition_step('handling', this.#create_handling_updates());

		const handler = this.environment.lookup_action_handler(this.spec.method, this.#data.phase);
		if (!handler) {
			this.#transition_step('handled');
			return;
		}

		try {
			const result = await handler(this);
			this.#complete_handling(result);
		} catch (error) {
			const error_json = this.#to_handler_error(error);

			// If we're already in an error phase, transition to failed
			// Otherwise, transition to appropriate error phase
			if (this.#data.phase === 'send_error' || this.#data.phase === 'receive_error') {
				this.#fail(error_json);
			} else {
				// Transition to appropriate error phase
				const error_phase = this.#get_error_phase_for_current_phase();
				if (error_phase) {
					this.#transition_to_error_phase(error_phase, error_json);
				} else {
					this.#fail(error_json);
				}
			}
		}
	}

	/**
	 * Execute handler synchronously (only for sync `local_call` actions).
	 *
	 * @mutates this - transitions step `parsed → handling → handled`, or to
	 *   `failed` on handler throw. No-op when already `failed`.
	 * @throws Error if the spec is not a sync `local_call`, or if called
	 *   from a step other than `parsed` (or `failed`, which no-ops).
	 */
	handle_sync(): void {
		if (this.spec.kind !== 'local_call' || this.spec.async) {
			throw new Error('handle_sync can only be used with synchronous local_call actions');
		}

		if (this.#data.step === 'failed') {
			return; // already failed, no-op
		}
		if (this.#data.step !== 'parsed') {
			throw new Error(`cannot handle from step '${this.#data.step}' - must be 'parsed'`);
		}

		this.#transition_step('handling', this.#create_handling_updates());

		const handler = this.environment.lookup_action_handler(this.spec.method, this.#data.phase);
		if (!handler) {
			this.#transition_step('handled');
			return;
		}

		try {
			const result = handler(this);
			this.#complete_handling(result);
		} catch (error) {
			const error_json = this.#to_handler_error(error);

			this.#fail(error_json);
		}
	}

	/**
	 * Transition to a new phase.
	 *
	 * @param phase - the next phase to transition into
	 * @mutates this - replaces `data` with a fresh phase-initial record,
	 *   carrying forward `request` and `output`, and building `response`, as
	 *   appropriate for the kind/phase pair
	 * @throws Error if called from a step other than `handled` (or
	 *   `failed`, which no-ops), or if the phase transition is illegal for
	 *   the current phase
	 */
	transition(phase: ActionEventPhase): void {
		if (this.#data.step === 'failed') {
			return; // already failed, no-op
		}
		if (this.#data.step !== 'handled') {
			throw new Error(`cannot transition from step '${this.#data.step}' - must be 'handled'`);
		}

		validate_phase_transition(this.#data.phase, phase);

		// Create new data for the phase
		const new_data = this.#create_phase_data(phase);
		this.set_data(new_data);
	}

	is_complete(): boolean {
		return is_action_complete(this.#data);
	}

	set_request(request: JsonrpcRequest): void {
		this.#validate_protocol_setter('request', {
			kind: 'request_response',
			phase: 'receive_request'
		});
		this.#update_data({ request });
	}

	set_response(response: JsonrpcResponseOrError): void {
		this.#validate_protocol_setter('response', {
			kind: 'request_response',
			phase: 'receive_response'
		});

		const output = 'result' in response ? response.result : null;
		this.#update_data({ response, output });
	}

	set_notification(notification: JsonrpcNotification): void {
		this.#validate_protocol_setter('notification', {
			kind: 'remote_notification',
			phase: 'receive'
		});
		this.#update_data({ notification });
	}

	#transition_step(step: ActionEventStep, updates?: Partial<ActionEventData>): void {
		validate_step_transition(this.#data.step, step);
		this.#update_data({ ...updates, step });
	}

	/** Shallowly merge `updates` with the current data immutably. */
	#update_data(updates: Partial<ActionEventData>): void {
		const new_data = { ...this.#data, ...updates } as ActionEventDataUnion<TMethod>;
		this.set_data(new_data);
	}

	// TODO usage of this in this module is silently swallowing errors, maybe log on the environment?
	#fail(error: JsonrpcErrorObject): void {
		this.#transition_step('failed', { error });
	}

	/**
	 * Normalize a handler throw. A `ThrownJsonrpcError` (from any fuz_app copy,
	 * via `to_thrown_jsonrpc_error`) keeps its code, message, and data;
	 * anything else becomes `internal_error` with the thrown message.
	 * When the event answers a remote caller, in its `send_error` phase too, the
	 * raw message is kept only in development — the same `dev_only` gate the
	 * server dispatch uses, so paths or secrets in an exception message never
	 * cross the wire in production, where the error is logged here instead.
	 */
	#to_handler_error(error: unknown): JsonrpcErrorObject {
		const thrown = to_thrown_jsonrpc_error(error);
		if (thrown) return thrown;
		const message = to_error_message(error) || UNKNOWN_ERROR_MESSAGE;
		return this.#redact_for_remote(() => jsonrpc_error_messages.internal_error(message), error);
	}

	/**
	 * The error `to_error` builds, or in production, when it would be sent to a
	 * remote caller, a bare `internal_error`, with `detail` logged on this side.
	 */
	#redact_for_remote(to_error: () => JsonrpcErrorObject, detail: unknown): JsonrpcErrorObject {
		if (!this.#answers_remote) return to_error();
		const error = dev_only(to_error);
		if (error) return error;
		resolve_action_log(this.environment)?.error(
			`[action_event] ${this.spec.method} failed in ${this.#data.phase}:`,
			detail
		);
		return jsonrpc_error_messages.internal_error();
	}

	/**
	 * The error for a handler's output that doesn't match `spec.output`: this
	 * side's fault, so `internal_error`. It never carries the output, which may
	 * hold what the schema would have kept in, and what a remote caller is told
	 * of the mismatch is kept only in development, as in `#to_handler_error`.
	 */
	#to_output_invalid_error(issues: Array<SchemaIssue>): JsonrpcErrorObject {
		const message = `failed to parse output: ${format_issues(issues)}`;
		return this.#redact_for_remote(
			() =>
				jsonrpc_error_messages.internal_error(message, {
					validation_errors: to_wire_issues(issues)
				}),
			message
		);
	}

	/**
	 * Determine which error phase to transition to based on current phase.
	 */
	#get_error_phase_for_current_phase(): 'send_error' | 'receive_error' | null {
		if (this.#data.kind !== 'request_response') return null;

		switch (this.#data.phase) {
			case 'send_request':
			case 'receive_request':
				return 'send_error';
			case 'receive_response':
				return 'receive_error';
			default:
				return null;
		}
	}

	/**
	 * Transition to an error phase instead of failing.
	 */
	#transition_to_error_phase(
		phase: 'send_error' | 'receive_error',
		error: JsonrpcErrorObject
	): void {
		const new_data = {
			...this.#data,
			phase,
			step: 'parsed' as const,
			error,
			output: null
		};
		this.set_data(new_data as ActionEventDataUnion<TMethod>);
	}

	#validate_protocol_setter(
		field: string,
		requirements: { kind: ActionKind; phase: ActionEventPhase }
	): void {
		if (this.#data.kind !== requirements.kind || this.#data.phase !== requirements.phase) {
			throw new Error(`can only set ${field} in ${requirements.phase} phase`);
		}
		if (this.#data.step !== 'initial') {
			throw new Error(`can only set ${field} at initial step`);
		}
	}

	#create_handling_updates(): Partial<ActionEventData> | undefined {
		// Create protocol messages when transitioning to 'handling' step
		// We check for 'parsed' state since this method is called before the transition
		if (is_send_request_with_parsed_input(this.#data)) {
			return {
				request: create_jsonrpc_request(
					this.spec.method,
					to_jsonrpc_params(this.#data.input),
					create_uuid()
				)
			};
		}

		if (is_notification_send_with_parsed_input(this.#data)) {
			return {
				notification: create_jsonrpc_notification(
					this.spec.method,
					to_jsonrpc_params(this.#data.input)
				)
			};
		}

		return undefined;
	}

	#complete_handling(output: unknown): void {
		if (output !== undefined && should_validate_output(this.spec.kind, this.#data.phase)) {
			const parsed = parse(this.spec.output, output);
			if (parsed.ok) {
				this.#transition_step('handled', { output: parsed.value });
			} else {
				this.#fail(this.#to_output_invalid_error(parsed.issues));
			}
		} else {
			this.#transition_step('handled');
		}
	}

	#create_phase_data(phase: ActionEventPhase): ActionEventDataUnion<TMethod> {
		const base_data = create_initial_data(
			this.#data.kind,
			phase,
			this.#data.method,
			this.#data.executor,
			this.#data.input
		);

		// Carry forward data based on transition
		if (is_request_response(this.#data)) {
			if (phase === 'receive_response' && this.#data.request) {
				// Carry forward the request when transitioning to receive_response
				return { ...base_data, request: this.#data.request } as ActionEventDataUnion<TMethod>;
			} else if (phase === 'send_response' && this.#data.request) {
				// Create the response when transitioning to send_response
				const response = this.#create_response_from_data();
				return {
					...base_data,
					output: this.#data.output,
					request: this.#data.request,
					response
				} as ActionEventDataUnion<TMethod>;
			}
		}

		return base_data as ActionEventDataUnion<TMethod>;
	}

	#create_response_from_data(): JsonrpcResponseOrError {
		if (!is_request_response(this.#data) || !this.#data.request) {
			throw new Error('cannot create response without request');
		}

		if (this.#data.error) {
			return create_jsonrpc_error_response(this.#data.request.id, this.#data.error);
		}

		// any JSON value is a valid result; `undefined` (a handler that returned
		// nothing) has no JSON form, so it goes out as `null`
		return create_jsonrpc_response(this.#data.request.id, this.#data.output ?? null);
	}
}

// TODO not sure about this helper's design/location (should it be internal to the class constructor? a static method?)
/**
 * Create an action event from a spec and initial input.
 *
 * @throws Error if `initial_phase` is omitted and the executor cannot
 *   initiate the action (per `spec.initiator`)
 */
export const create_action_event = <TMethod extends string = string>(
	environment: ActionEventEnvironment,
	spec: ActionSpecUnion,
	input: unknown,
	initial_phase?: ActionEventPhase
): ActionEvent<TMethod> => {
	const phase = initial_phase || get_initial_phase(spec.kind, spec.initiator, environment.executor);
	if (!phase) {
		throw new Error(
			`executor '${environment.executor}' cannot initiate action '${spec.method}' with initiator '${
				spec.initiator
			}'`
		);
	}

	const initial_data = create_initial_data(
		spec.kind,
		phase,
		spec.method,
		environment.executor,
		input
	) as ActionEventDataUnion<TMethod>;

	return new ActionEvent(environment, spec, initial_data);
};
