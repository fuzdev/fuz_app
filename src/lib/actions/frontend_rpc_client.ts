/**
 * A frontend's typed RPC client from one call: `create_frontend_rpc_client` builds the registry,
 * environment, transports, and dispatcher that `create_rpc_client` and `create_throwing_api` need.
 *
 * ```ts
 * const {api, api_result} = create_frontend_rpc_client<MyActionsApi>({
 *   specs: all_specs,
 * });
 * // throws on error:  await api.account_verify()
 * // a `Result`:       const r = await api_result.account_verify(); if (!r.ok) { … }
 * ```
 *
 * The caller builds and connects the WebSocket client, so an HTTP-only bundle never imports
 * `actions/socket.svelte.ts`.
 *
 * @module
 */

import { ActionRegistry } from './action_registry.ts';
import { ActionDispatcher } from './action_dispatcher.ts';
import { Transports, type Transport } from './transports.ts';
import { FrontendHttpTransport } from './transports_http.ts';
import { FrontendWebsocketTransport, type WebsocketRpcConnection } from './transports_ws.ts';
import {
	create_rpc_client,
	create_throwing_api,
	type ThrowingApi,
	type TransportForMethod
} from './rpc_client.ts';
import type { ActionEvent } from './action_event.ts';
import type { ActionEventEnvironment } from './action_event_types.ts';
import type { ActionEventPhase, ActionSpecUnion } from './action_spec.ts';

type PhaseHandler = (event: any) => any;

type LooseActionHandlers = Readonly<
	Record<string, Partial<Record<ActionEventPhase, PhaseHandler>> | undefined>
>;

/**
 * The handler `handlers` holds for `method` and `phase`, or `undefined`. It reads the map at each
 * call, so a handler added later is found.
 *
 * @param handlers - by method then phase, such as the generated `FrontendActionHandlers`
 */
export const lookup_frontend_action_handler = (
	handlers: object,
	method: string,
	phase: ActionEventPhase
): PhaseHandler | undefined => (handlers as LooseActionHandlers)[method]?.[phase];

/**
 * The bound for a handler map by method then phase, used as `T extends ActionHandlerMap<T>`. It
 * is keyed by `T`'s own keys, so an interface such as the generated `FrontendActionHandlers`
 * fits, which it wouldn't with an index signature.
 */
export type ActionHandlerMap<T> = {
	readonly [K in keyof T]?: Partial<Record<ActionEventPhase, (event: never) => unknown>>;
};

/**
 * The phases whose handler's return value becomes the action's `output`, so
 * `merge_frontend_action_handlers` refuses two handlers at one.
 */
const RESULT_READ_PHASES: ReadonlySet<ActionEventPhase> = new Set([
	'receive_request',
	'receive_response',
	'execute'
]);

/**
 * Merge handler maps into one. Where several maps handle the same method and phase, one async
 * handler runs them in the order given, awaiting each. A throw doesn't stop the ones after it,
 * and the first error is rethrown once all have run. What the handlers return is dropped.
 *
 * The maps are read once, here: a handler added to one later isn't found, unlike in the map
 * passed as `CreateFrontendRpcClientOptions.action_handlers`.
 *
 * @param handler_maps - each by method then phase, such as the generated `FrontendActionHandlers`
 * @throws Error when two handlers share a method and a phase whose result the dispatcher reads
 *   (`receive_request`, `receive_response`, `execute`), since their results can't be combined
 */
export const merge_frontend_action_handlers = <T extends ActionHandlerMap<T>>(
	...handler_maps: Array<T>
): T => {
	// a `Map` and `Object.fromEntries`, so a method named like an `Object.prototype`
	// member is an entry like any other
	const merged: Map<string, Partial<Record<ActionEventPhase, Array<PhaseHandler>>>> = new Map();
	for (const handlers of handler_maps) {
		for (const [method, phases] of Object.entries(handlers as LooseActionHandlers)) {
			let target = merged.get(method);
			if (!target) merged.set(method, (target = {}));
			for (const [phase, handler] of Object.entries(phases ?? {})) {
				if (handler) (target[phase as ActionEventPhase] ??= []).push(handler);
			}
		}
	}
	const result: Array<[string, Partial<Record<ActionEventPhase, PhaseHandler>>]> = [];
	for (const [method, phases] of merged) {
		const entry: Partial<Record<ActionEventPhase, PhaseHandler>> = {};
		for (const [phase, list] of Object.entries(phases) as Array<
			[ActionEventPhase, Array<PhaseHandler>]
		>) {
			if (list.length > 1 && RESULT_READ_PHASES.has(phase)) {
				throw new Error(
					`merge_frontend_action_handlers: ${list.length} handlers for ${method} '${phase}', ` +
						"whose result the dispatcher reads — their results can't be combined, so give the phase one handler"
				);
			}
			entry[phase] =
				list.length === 1
					? list[0]
					: async (event: unknown) => {
							let failure: { error: unknown } | null = null;
							for (const handler of list) {
								try {
									await handler(event);
								} catch (error) {
									failure ??= { error };
								}
							}
							if (failure) throw failure.error;
						};
		}
		result.push([method, entry]);
	}
	return Object.fromEntries(result) as T;
};

export interface CreateFrontendRpcClientOptions<TApi extends object = object> {
	/**
	 * The actions the client knows, for its calls and for what the server pushes. A pushed
	 * notification whose spec is missing is logged and dropped, handler or not.
	 *
	 * Nothing checks this list against `TApi`. A method missing from it is `undefined` on
	 * `api_result`, and on `api` a function that throws `rpc method not found` when called.
	 *
	 * Codegen leaves the protocol actions (`heartbeat`, `cancel`, `peer/ping`) out of the generated
	 * `action_specs`, unless `include_protocol_actions` is set (`actions/action_codegen.ts`). To call
	 * one, spread `protocol_action_specs` here: `[...protocol_action_specs, ...action_specs]`. A list
	 * that already spreads them needs nothing more. `FrontendWebsocketClient`'s own heartbeats and
	 * cancels, and the answer to a server's `peer/ping`, don't need them.
	 */
	specs: ReadonlyArray<ActionSpecUnion>;
	/**
	 * HTTP RPC endpoint path for the built-in `FrontendHttpTransport`. Ignored when `transports` is
	 * given.
	 *
	 * @default '/api/rpc'
	 */
	path?: string;
	/** Extra headers on every HTTP RPC call — see `FrontendHttpTransportOptions.headers`. */
	http_headers?: Record<string, string>;
	/**
	 * The longest path and query a read is sent as a `GET` with — see
	 * `FrontendHttpTransportOptions.max_get_url_length`.
	 */
	max_get_url_length?: number;
	/**
	 * Adds a WebSocket transport over `client`, which every `request_response` method goes out on
	 * by default (`transport_for_method`). While the socket is down a request goes over HTTP, or
	 * waits for the reconnect with `FrontendRpcClientWsOptions.queue`.
	 *
	 * What the server pushes on the socket goes to the handlers of `action_handlers` or
	 * `lookup_action_handler`, but for `peer/ping`, which the transport answers itself.
	 */
	ws?: FrontendRpcClientWsOptions;
	/**
	 * Transports to use in place of the built-in ones, the first being the default. At least one has
	 * to be ready for a call to go out. Exclusive with `ws`, `http_headers`, and
	 * `max_get_url_length`, which configure the built-in ones.
	 */
	transports?: ReadonlyArray<Transport>;
	/**
	 * Picks the transport a method goes out on, by name, or `undefined` for the default one, which
	 * is HTTP unless `transports` says otherwise. A call's own `RpcClientCallOptions.transport_name`
	 * wins over it.
	 *
	 * Unset, `ws` sends every `request_response` method over the WebSocket. A selector replaces that
	 * rule whole, so with `ws` it has to return `'frontend_websocket_rpc'` for each method that
	 * should use it.
	 */
	transport_for_method?: TransportForMethod;
	/**
	 * Called with every live `ActionEvent` that calls through `api` and `api_result` create, such
	 * as to keep a reactive history. What the server pushes doesn't reach it.
	 *
	 * `event.spec.method` and `event.data.method` narrow to `keyof TApi & string`.
	 */
	on_action_event?: (event: ActionEvent<keyof TApi & string>) => void;
	/**
	 * Called when a call through `api` or `api_result` settles `unauthenticated` — see
	 * `CreateRpcClientOptions.on_unauthenticated`.
	 */
	on_unauthenticated?: () => void;
	/**
	 * Handlers by method then phase, such as the generated `FrontendActionHandlers`. The map is
	 * read at each dispatch, so a handler added to it later is found. Exclusive with
	 * `lookup_action_handler`.
	 */
	action_handlers?: object;
	/**
	 * Finds the handler for a method and phase, for a frontend that resolves handlers its own way.
	 * A plain map is `action_handlers`, which this is exclusive with. With neither, no action has a
	 * handler, which is fine for a frontend that hears no server-pushed notification.
	 *
	 * The phases a frontend usually handles are `'receive'`, a notification the server pushed, and
	 * `'receive_error'`, for retries or telemetry. A call answers its error with or without a
	 * `'receive_error'` handler.
	 */
	lookup_action_handler?: ActionEventEnvironment['lookup_action_handler'];
	/**
	 * Where dispatch diagnostics go, the WebSocket transport's included. Unset falls back to
	 * `console_action_log`, and `null` silences them.
	 */
	log?: ActionEventEnvironment['log'];
}

export interface FrontendRpcClientWsOptions {
	/**
	 * The WebSocket client — typically a `FrontendWebsocketClient` over
	 * `to_same_origin_ws_url('/api/ws')`. The caller owns its lifecycle
	 * (`connect()` in the browser, `close()`).
	 */
	client: WebsocketRpcConnection;
	/**
	 * Whether a request made while the socket is down waits in the client's durable queue for the
	 * reconnect, rather than going over HTTP. It still goes over HTTP when no reconnect is coming.
	 * For a client-authoritative app. Per call, `RpcClientCallOptions.queue` overrides it.
	 *
	 * @default false
	 */
	queue?: boolean;
	/** See `FrontendWebsocketTransportOptions.max_message_bytes`. */
	max_message_bytes?: number | null;
}

export interface FrontendRpcClient<TApi> {
	/**
	 * Typed throwing Proxy. `await api.method(input)` returns the unwrapped value, or throws an
	 * `Error` with the `{code, data}` of the JSON-RPC error. See `create_throwing_api`.
	 */
	api: ThrowingApi<TApi>;
	/**
	 * Typed Result-shaped Proxy. `await api_result.method(input)` returns
	 * `Result<{value}, {error: JsonrpcErrorObject}>`. Use it when a call site inspects
	 * `error.data.reason` without try/catch, or when an `Error` allocated per failure would be
	 * wasteful. A sync `local_call` instead returns its value or throws a plain `Error`, as it does
	 * on `api`. See `create_rpc_client`.
	 */
	api_result: TApi;
	/** The dispatcher under both Proxies, for registering more transports or sending raw messages. */
	peer: ActionDispatcher;
	/** The `ws.client` passed in, or `null` without one. */
	socket: WebsocketRpcConnection | null;
	/** The environment `peer` and both Proxies dispatch in, for sharing with other code. */
	environment: ActionEventEnvironment;
}

/**
 * Builds a frontend's typed RPC client, over HTTP, with a WebSocket too when `ws` is given.
 *
 * `TApi` is the consumer's generated actions interface. It is a cast: nothing checks it against
 * `options.specs`.
 *
 * A `local_call` with no handler for its `'execute'` phase does nothing and succeeds with a
 * `null` value, whatever its `output` schema says.
 *
 * @throws Error when `action_handlers` and `lookup_action_handler` are both given, or
 *   `transports` with any of `ws`, `http_headers`, and `max_get_url_length`, or a
 *   `ws.max_message_bytes` that `FrontendWebsocketTransport` refuses
 */
export const create_frontend_rpc_client = <TApi extends object>(
	options: CreateFrontendRpcClientOptions<TApi>
): FrontendRpcClient<TApi> => {
	const { ws, action_handlers } = options;
	if (action_handlers && options.lookup_action_handler) {
		throw new Error(
			'create_frontend_rpc_client: `action_handlers` and `lookup_action_handler` both resolve handlers — pass one'
		);
	}
	if (
		options.transports &&
		(ws || options.http_headers !== undefined || options.max_get_url_length !== undefined)
	) {
		throw new Error(
			'create_frontend_rpc_client: `transports` replaces the built-in transports, which `ws`, `http_headers`, and `max_get_url_length` configure — pass one or the other'
		);
	}
	const registry = new ActionRegistry([...options.specs]);
	const environment: ActionEventEnvironment = {
		executor: 'frontend',
		lookup_action_spec: (method) => registry.spec_by_method.get(method),
		lookup_action_handler:
			options.lookup_action_handler ??
			(action_handlers
				? (method, phase) => lookup_frontend_action_handler(action_handlers, method, phase)
				: () => undefined),
		log: options.log
	};
	const transports = new Transports();
	const peer = new ActionDispatcher({
		environment,
		transports,
		default_send_options: ws?.queue ? { queue: true } : undefined
	});
	let ws_transport: FrontendWebsocketTransport | null = null;
	if (options.transports) {
		for (const t of options.transports) transports.register_transport(t);
	} else {
		transports.register_transport(
			new FrontendHttpTransport({
				url: options.path ?? '/api/rpc',
				headers: options.http_headers,
				lookup_action_spec: environment.lookup_action_spec,
				max_get_url_length: options.max_get_url_length
			})
		);
		if (ws) {
			ws_transport = new FrontendWebsocketTransport(ws.client, (data) => peer.receive(data), {
				max_message_bytes: ws.max_message_bytes,
				log: options.log
			});
			transports.register_transport(ws_transport);
		}
	}
	const ws_transport_name = ws_transport?.transport_name;
	const transport_for_method: TransportForMethod | undefined =
		options.transport_for_method ??
		(ws_transport_name
			? (method) =>
					registry.spec_by_method.get(method)?.kind === 'request_response'
						? ws_transport_name
						: undefined
			: undefined);
	const api_result = create_rpc_client<TApi>({
		peer,
		environment,
		on_action_event: options.on_action_event,
		on_unauthenticated: options.on_unauthenticated,
		transport_for_method
	});
	const api = create_throwing_api(api_result);
	return { api, api_result, peer, socket: ws?.client ?? null, environment };
};
