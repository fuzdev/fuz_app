/**
 * The typed RPC client over action specs: `create_rpc_client`, whose async
 * methods answer a `Result`, and `create_throwing_api`, which wraps it so they
 * throw instead. `create_frontend_rpc_client` builds both from one call.
 *
 * @module
 */

import { is_promise } from '@fuzdev/fuz_util/async.ts';
import type { Result } from '@fuzdev/fuz_util/result.ts';

import type {
	ActionSpecUnion,
	LocalCallActionSpec,
	RemoteNotificationActionSpec,
	RequestResponseActionSpec
} from './action_spec.ts';
import type { ActionEventEnvironment } from './action_event_types.ts';
import { create_action_event, type ActionEvent } from './action_event.ts';
import {
	is_send_request,
	is_notification_send,
	extract_action_result
} from './action_event_helpers.ts';
import type { ActionDispatcher, ActionDispatcherSendOptions } from './action_dispatcher.ts';
import type { TransportName } from './transports.ts';
import { JSONRPC_ERROR_CODES, jsonrpc_error_messages } from '../http/jsonrpc_errors.ts';
import type { JsonrpcErrorObject } from '../http/jsonrpc.ts';

/**
 * Picks the transport a method prefers, by name, or `undefined` for the
 * dispatcher's default. When the preferred one can't take the call, another
 * ready one does (`Transports.get_transport`).
 *
 * Useful when methods are registered on different backend dispatchers — e.g.
 * a streaming action mounted on the WebSocket endpoint while the rest of the
 * RPC surface lives on HTTP.
 */
export type TransportForMethod = (method: string) => TransportName | undefined;

// TODO @api @many refactor frontend_actions_api.ts with action_dispatcher.ts

// TODO @api think about unification between frontend|backend_actions_api.ts

/** Options for `create_rpc_client`. */
export interface CreateRpcClientOptions<TApi extends object = object> {
	peer: ActionDispatcher;
	environment: ActionEventEnvironment;
	/**
	 * Called with each `ActionEvent` the client's calls create, before the call's
	 * input is parsed. Follow the event with `ActionEvent.observe`, such as to keep
	 * a reactive history. If the callback throws, the call rejects with that error,
	 * or throws it when the method is sync.
	 */
	on_action_event?: (event: ActionEvent<keyof TApi & string>) => void;
	/**
	 * Called when a `request_response` call settles with an `unauthenticated` error, before the
	 * call answers it: a hint that the session ended, and not proof. Typically a
	 * `create_session_recheck` over `AuthState.recheck_session`, which sends no request while no
	 * account is signed in. REST calls through `ui_fetch` don't reach it. If the callback throws,
	 * the call rejects with that error.
	 */
	on_unauthenticated?: () => void;
	/**
	 * Picks the transport each `request_response` and `remote_notification` call
	 * prefers (`TransportForMethod`). A call's own
	 * `RpcClientCallOptions.transport_name` wins over it.
	 */
	transport_for_method?: TransportForMethod;
}

/**
 * Creates a Proxy-based API with a method for each spec the environment looks
 * up. What a call does depends on the spec's kind:
 * - `request_response` sends the request and answers its response as a `Result`.
 * - `remote_notification` sends the notification and answers whether it was sent,
 *   as a `Result` with no value.
 * - `local_call` runs its `'execute'` handler here. An async one answers a
 *   `Result`. A sync one returns its value, or throws a plain `Error` with no
 *   `code` or `data`. With no handler the value is `null`, whatever `spec.output`
 *   says.
 *
 * Input that doesn't parse is an `invalid_params` error with nothing sent, or a
 * throw from a sync `local_call`.
 *
 * Calling a method that only the other side may initiate throws, rejecting when
 * the method is async.
 *
 * `TApi` is the consumer's typed interface, usually the generated
 * `FrontendActionsApi`. It is a cast: nothing checks it against the specs, and a
 * method with no spec is `undefined`.
 *
 * ```ts
 * const api_result = create_rpc_client<FrontendActionsApi>({peer, environment});
 * ```
 */
export const create_rpc_client = <TApi extends object>(
	options: CreateRpcClientOptions<TApi>
): TApi => {
	const { peer, environment, on_action_event, on_unauthenticated, transport_for_method } = options;

	// Internal factories construct broadly-typed `ActionEvent` instances; the
	// public callback narrows `event.spec.method` to `keyof TApi & string`.
	// Cast once here — function parameters are contravariant, so the narrow
	// callback isn't directly assignable to the broad slot the helpers take.
	const broad_on_action_event = on_action_event as ((event: ActionEvent) => void) | undefined;

	return new Proxy(
		{},
		{
			get(_target, method: string) {
				const spec = environment.lookup_action_spec(method);
				if (!spec) {
					return undefined;
				}

				return create_action_method(
					peer,
					environment,
					spec,
					broad_on_action_event,
					transport_for_method,
					on_unauthenticated
				);
			},
			has(_target, method: string) {
				return environment.lookup_action_spec(method) !== undefined;
			}
		}
	) as unknown as TApi;
};

const create_action_method = (
	peer: ActionDispatcher,
	environment: ActionEventEnvironment,
	spec: ActionSpecUnion,
	on_action_event?: (event: ActionEvent) => void,
	transport_for_method?: TransportForMethod,
	on_unauthenticated?: () => void
) => {
	switch (spec.kind) {
		case 'local_call':
			return spec.async
				? create_async_local_call_method(environment, spec, on_action_event)
				: create_sync_local_call_method(environment, spec, on_action_event);
		case 'request_response':
			return create_request_response_method(
				peer,
				environment,
				spec,
				on_action_event,
				transport_for_method,
				on_unauthenticated
			);
		case 'remote_notification':
			return create_remote_notification_method(
				peer,
				environment,
				spec,
				on_action_event,
				transport_for_method
			);
	}
};

/** Sync local-call dispatch — returns the value directly; throws a plain `Error` on error (no Result wrapping). */
const create_sync_local_call_method = (
	environment: ActionEventEnvironment,
	spec: LocalCallActionSpec,
	on_action_event?: (event: ActionEvent) => void
) => {
	return (input?: unknown) => {
		const event = create_action_event(environment, spec, input);
		on_action_event?.(event);

		event.parse().handle_sync();

		const result = extract_action_result(event);
		if (result.ok) {
			return result.value;
		} else {
			throw new Error(`${spec.method} failed: ${result.error.message}`);
		}
	};
};

/**
 * Per-call options of every method but a sync `local_call`, which takes none.
 * `transport_name` wins over `CreateRpcClientOptions.transport_for_method`. An
 * async `local_call` reads only `signal`, and only before it starts. A
 * notification never queues, whatever `queue` says.
 */
export interface RpcClientCallOptions extends ActionDispatcherSendOptions {}

/** Async local-call dispatch — returns Result. */
const create_async_local_call_method = (
	environment: ActionEventEnvironment,
	spec: LocalCallActionSpec,
	on_action_event?: (event: ActionEvent) => void
) => {
	return async (input?: unknown, options?: RpcClientCallOptions) => {
		if (options?.signal?.aborted) {
			return {
				ok: false as const,
				error: jsonrpc_error_messages.request_cancelled(`${spec.method} aborted before execution`)
			};
		}

		const event = create_action_event(environment, spec, input);
		on_action_event?.(event);

		await event.parse().handle_async();

		return extract_action_result(event);
	};
};

/** Whether an event moved to `receive_error` and its handler is still to run. */
const is_unhandled_receive_error = (event: ActionEvent): boolean =>
	event.data.phase === 'receive_error' && event.data.step === 'parsed';

const create_request_response_method = (
	peer: ActionDispatcher,
	environment: ActionEventEnvironment,
	spec: RequestResponseActionSpec,
	on_action_event?: (event: ActionEvent) => void,
	transport_for_method?: TransportForMethod,
	on_unauthenticated?: () => void
) => {
	const settle = (event: ActionEvent) => {
		const result = extract_action_result(event);
		if (!result.ok && result.error.code === JSONRPC_ERROR_CODES.unauthenticated) {
			on_unauthenticated?.();
		}
		return result;
	};

	return async (input?: unknown, options?: RpcClientCallOptions) => {
		const event = create_action_event(environment, spec, input);
		on_action_event?.(event);

		await event.parse().handle_async();

		// Check if we're in send_error phase before type narrowing
		if (event.data.kind === 'request_response' && event.data.phase === 'send_error') {
			await event.handle_async(); // Call send_error handler
			return settle(event);
		}

		// TODO @many maybe make this an assertion helper?
		if (!is_send_request(event.data)) {
			throw Error(
				`rpc_client: a parsed '${spec.method}' request must be in its send_request phase, got ${event.data.kind} ${event.data.phase}`
			);
		}

		if (event.data.step !== 'handled') {
			return settle(event);
		}

		const response = await peer.send(event.data.request, {
			transport_name: options?.transport_name ?? transport_for_method?.(spec.method),
			signal: options?.signal,
			queue: options?.queue
		});

		event.transition('receive_response');

		// TODO @api shouldn't this happen in the peer like the other method calls?
		event.set_response(response);

		event.parse(); // May transition to receive_error

		await event.handle_async();

		// A `receive_response` handler that threw moved the event to `receive_error`,
		// whose handler hasn't run yet
		if (is_unhandled_receive_error(event)) {
			await event.handle_async();
		}

		return settle(event);
	};
};

const create_remote_notification_method = (
	peer: ActionDispatcher,
	environment: ActionEventEnvironment,
	spec: RemoteNotificationActionSpec,
	on_action_event?: (event: ActionEvent) => void,
	transport_for_method?: TransportForMethod
) => {
	return async (input?: unknown, options?: RpcClientCallOptions) => {
		const event = create_action_event(environment, spec, input);
		on_action_event?.(event);

		await event.parse().handle_async();

		// TODO @many maybe make this an assertion helper?
		if (!is_notification_send(event.data)) {
			throw Error(
				`rpc_client: a parsed '${spec.method}' notification must be in its send phase, got ${event.data.kind} ${event.data.phase}`
			);
		}

		if (event.data.step === 'handled') {
			const send_result = await peer.send(event.data.notification, {
				transport_name: options?.transport_name ?? transport_for_method?.(spec.method),
				signal: options?.signal,
				queue: options?.queue
			});
			// a failed send, already logged by the dispatcher at its level
			if (send_result !== null) {
				return { ok: false, error: send_result.error };
			}
			return { ok: true, value: undefined };
		}

		return extract_action_result(event);
	};
};

/**
 * `TApi` as `create_throwing_api` returns it: a method that returns a promise of
 * a `Result`, as every async method of `create_rpc_client` does, returns a
 * promise of its value instead. Any other member, such as a sync `local_call`,
 * keeps its type.
 */
// rest args, so a method whose input is required matches too
export type ThrowingApi<TApi> = {
	[K in keyof TApi]: TApi[K] extends (
		...args: infer TArgs
	) => Promise<Result<{ value: infer TValue }, { error: JsonrpcErrorObject }>>
		? (...args: TArgs) => Promise<TValue>
		: TApi[K];
};

/**
 * The `Error` a `ThrowingApi` call throws for a JSON-RPC error: the error's
 * `message`, with only its `code` and `data` copied on, so an attacker-shaped
 * error can't overwrite `name` or `stack`. Catch blocks read
 * `err.data?.reason`, since `data` is optional.
 */
export const to_rpc_call_error = (
	error: JsonrpcErrorObject
): Error & Pick<JsonrpcErrorObject, 'code' | 'data'> =>
	Object.assign(new Error(error.message), { code: error.code, data: error.data });

/** The value of a `Result`, or a throw of its error; anything else as it is. */
const unwrap_result = (result: unknown): unknown => {
	if (result === null || typeof result !== 'object') return result;
	const r = result as { ok?: unknown; value?: unknown; error?: unknown };
	if (r.ok === true) return r.value;
	if (r.ok === false && r.error && typeof r.error === 'object') {
		throw to_rpc_call_error(r.error as JsonrpcErrorObject);
	}
	return result;
};

/**
 * Wraps the client `create_rpc_client` returns, so every async call resolves to
 * the value of its `Result`, or rejects with the `Result`'s error as an `Error`
 * with its `code` and `data` (`to_rpc_call_error`). A call that rejects
 * underneath rejects with that same error, which may have no `code`.
 *
 * A sync `local_call` is unchanged.
 *
 * An unknown string key, `then` aside, reads as a function that throws
 * `rpc method not found` when called, though `in` answers `false` for it. That
 * covers `toString` and `toJSON`, so stringifying the Proxy throws.
 */
export const create_throwing_api = <TApi extends object>(api_result: TApi): ThrowingApi<TApi> => {
	return new Proxy(api_result as Record<string | symbol, unknown>, {
		get(target, prop) {
			const fn = target[prop];
			if (typeof fn === 'function') {
				return (...args: Array<unknown>) => {
					const returned = (fn as (...args: Array<unknown>) => unknown).apply(target, args);
					// only an async method answers a `Result`; a sync one returns its value
					return is_promise(returned) ? returned.then(unwrap_result) : returned;
				};
			}
			if (fn !== undefined) return fn;
			// Underlying api has no member by this name. Symbol props and
			// `then` must stay undefined — `await tapi` reads `then` and
			// would otherwise trip the thrower.
			if (typeof prop !== 'string' || prop === 'then') return undefined;
			return () => {
				throw new Error(`rpc method not found: ${prop}`);
			};
		}
	}) as unknown as ThrowingApi<TApi>;
};
