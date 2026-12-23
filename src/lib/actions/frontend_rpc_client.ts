/**
 * Frontend-only typed RPC client factory.
 *
 * Bundles the `ActionRegistry + ActionEventEnvironment + Transports +
 * ActionDispatcher + create_rpc_client + create_throwing_api` boilerplate every
 * consumer repeats. Handlers default to none (HTTP-only frontends rarely
 * need them); pass `options.action_handlers` — a handler map by method then
 * phase, the generated `FrontendActionHandlers` — or, for a resolver of
 * your own, `options.lookup_action_handler`, to wire WS-pushed
 * `remote_notification` dispatch or a `receive_error` / `local_call` hook.
 * `merge_frontend_action_handlers` folds several maps into one.
 *
 * Transports: always a `FrontendHttpTransport` on `path` — a read
 * (`side_effects: false`) goes as a `GET` unless its input carries a
 * sensitive value (`'secret'` or `'personal'`) or its URL runs long, both
 * derived from `specs` — and, with `ws`, a
 * `FrontendWebsocketTransport` over the WebSocket client the caller passes,
 * which every `request_response` method routes to. The caller builds and
 * connects the client (`FrontendWebsocketClient`, its URL from
 * `to_same_origin_ws_url`), so an HTTP-only bundle never imports the socket.
 *
 * Returns both Proxy shapes from one factory call:
 *
 * - `api` — typed throwing Proxy. `await api.foo(input)` returns the
 *   unwrapped value or throws an `Error` carrying `{code, data}` from the
 *   JSON-RPC error. Use at hot-path call sites.
 * - `api_result` — typed Result-shaped Proxy. `await api_result.foo(input)`
 *   returns `Result<{value}, {error: JsonrpcErrorObject}>`. Use when call
 *   sites want to inspect `error.data.reason` without try/catch — and
 *   anywhere allocating an `Error` per `{ok: false}` is wasteful (e.g.
 *   reconnect-storm `service_unavailable` paths). Result is the protocol
 *   primitive; the throwing form is a wrapper over it. Both share the
 *   same underlying transport — pick per call site, no construction cost.
 *
 * Generic `TApi` is the consumer's typed Proxy interface. The `as unknown
 * as TApi` double cast happens inside the helper so call sites get a
 * typed return value without the cast hostility. `api`'s type is
 * `ThrowingApi<TApi>` — the mapped type strips the Result wrapper.
 *
 * ```ts
 * const {api, api_result} = create_frontend_rpc_client<MyActionsApi>({
 *   specs: all_specs,
 * });
 * // hot path:    await api.account_verify()
 * // rare branch: const r = await api_result.account_verify(); if (!r.ok) { … }
 * ```
 *
 * Returns the underlying `peer` and `environment` alongside the two api
 * shapes so advanced consumers (zzz-style frontends needing extra
 * transports / WS notification handlers / action-history wiring) can
 * extend without recreating the bundle.
 *
 * `local_call` specs in `specs` no-op unless `lookup_action_handler`
 * resolves a handler for the `'execute'` phase. Frontend-side `local_call`
 * is uncommon; the factory targets wire-dispatched actions by default.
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

/** One handler, as the dispatcher calls it. */
type PhaseHandler = (event: any) => any;

/** A handler map read loosely, by method then phase. */
type LooseActionHandlers = Readonly<
	Record<string, Partial<Record<ActionEventPhase, PhaseHandler>> | undefined>
>;

/**
 * The handler `handlers` holds for `method` and `phase`, read at each call,
 * so a handler added to the map later is found.
 *
 * @param handlers - a handler map by method then phase, the generated `FrontendActionHandlers`
 * @param method - the action's method
 * @param phase - the phase dispatching
 * @returns the handler, or `undefined`
 */
export const lookup_frontend_action_handler = (
	handlers: object,
	method: string,
	phase: ActionEventPhase
): PhaseHandler | undefined => (handlers as LooseActionHandlers)[method]?.[phase];

/**
 * A handler map by method then phase, checked against itself — what a
 * generated `FrontendActionHandlers` interface satisfies, and a value that
 * isn't such a map doesn't.
 */
export type ActionHandlerMap<T> = {
	readonly [K in keyof T]?: Partial<Record<ActionEventPhase, (event: never) => unknown>>;
};

/**
 * The phases whose handler's result the dispatcher reads: the output of a
 * `request_response` handler (`receive_request`, `receive_response`) and of a
 * `local_call` (`execute`), which a sync `local_call` also needs at once.
 * Several handlers' results can't be combined into one, so
 * `merge_frontend_action_handlers` refuses to merge two at one of these.
 */
const RESULT_READ_PHASES: ReadonlySet<ActionEventPhase> = new Set([
	'receive_request',
	'receive_response',
	'execute'
]);

/**
 * Merge handler maps, for the notification-style phases: where several
 * handle the same method and phase, each runs, in the order given, even when
 * one before it throws, and the first failure surfaces once all have run —
 * so two views of one notification both hear it. The merged handler is async
 * and answers nothing.
 *
 * @param handler_maps - the maps to merge, each by method then phase (the generated `FrontendActionHandlers`)
 * @returns one map with every handler
 * @throws Error - when two handlers share a method and a phase whose result
 *   the dispatcher reads (`receive_request`, `receive_response`, `execute`):
 *   their results can't be combined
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

/** Options for `create_frontend_rpc_client`. */
export interface CreateFrontendRpcClientOptions<TApi extends object = object> {
	/**
	 * Action specs the typed Proxy can dispatch. Methods absent from this
	 * list silently return `undefined` from the Proxy — the generic `TApi`
	 * cannot constrain runtime membership, so consumers must keep this list
	 * in sync with the typed surface (codegen recommended).
	 *
	 * Protocol actions (`heartbeat`, `cancel`, `peer/ping`) are **not** auto-spread —
	 * they're filtered out of generated `action_specs` by codegen's
	 * `include_protocol_actions: false` default and consumers spread them
	 * in explicitly so the contract stays visible at every registration
	 * site. For WS-using consumers, spread `protocol_action_specs` from
	 * `actions/protocol.ts` here:
	 * `specs: [...protocol_action_specs, ...action_specs]`. HTTP-only
	 * consumers can omit them.
	 */
	specs: ReadonlyArray<ActionSpecUnion>;
	/**
	 * HTTP RPC endpoint path for the default `FrontendHttpTransport`.
	 * Defaults to `/api/rpc`. Ignored when `transports` is provided.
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
	 * A WebSocket lane: a `FrontendWebsocketTransport` over `client`, registered
	 * after the HTTP transport, which every `request_response` method routes to
	 * unless `transport_for_method` says otherwise — the HTTP transport stays
	 * the fallback while the socket is down. Server-pushed requests and
	 * notifications on the socket dispatch through the peer
	 * (`lookup_action_handler`).
	 */
	ws?: FrontendRpcClientWsOptions;
	/**
	 * Optional explicit transport list. When provided, the default
	 * `FrontendHttpTransport(path)` is **not** registered — the caller is
	 * responsible for at least one ready transport. Exclusive with `ws`,
	 * `http_headers`, and `max_get_url_length`, which configure the built-in
	 * transports.
	 */
	transports?: ReadonlyArray<Transport>;
	/**
	 * Optional per-method transport selector — pure pass-through to
	 * `create_rpc_client`. Return the transport name to use for a given
	 * method, or `undefined` to fall back to the peer's default selection.
	 * With `ws` set it defaults to routing every `request_response` method to
	 * the WebSocket.
	 *
	 * Useful when methods are registered on different backend dispatchers
	 * (e.g. streaming actions on WS, REST RPC on HTTP) — a tx-style mixed
	 * setup. Per-call `RpcClientCallOptions.transport_name` overrides this
	 * for individual dispatches.
	 */
	transport_for_method?: TransportForMethod;
	/**
	 * Optional callback fired once per dispatched action — pure pass-through
	 * to `create_rpc_client`. Used by zzz-style consumers that thread the
	 * `ActionEvent` into a reactive cell (`add_from_json` + `listen_to_action_event`)
	 * for `pending` / `failed` / `value` derivations.
	 *
	 * `event.spec.method` and `event.data.method` narrow to
	 * `keyof TApi & string` — drop the `as ActionMethod` cast at the call
	 * site when `TApi` is a generated `ActionsApi` interface.
	 */
	on_action_event?: (event: ActionEvent<keyof TApi & string>) => void;
	/**
	 * Handlers by method then phase — the generated `FrontendActionHandlers` —
	 * read at each dispatch (`lookup_frontend_action_handler`), so a handler
	 * added to the map later is found. Exclusive with `lookup_action_handler`.
	 */
	action_handlers?: object;
	/**
	 * Optional handler resolver, for a frontend that resolves handlers its own
	 * way; a plain map is `action_handlers`. Wired onto `environment.lookup_action_handler`
	 * — the registry the dispatcher uses to find handlers for inbound
	 * messages and lifecycle phases. Defaults to `() => undefined`, which
	 * is fine for HTTP-only frontends that never receive a server-pushed
	 * notification or register a `receive_error` recovery hook.
	 *
	 * Common reasons to provide this:
	 * - **Server-pushed notifications over WS** — return a handler for
	 *   `(method, 'receive')` so a `remote_notification` arriving on the
	 *   socket dispatches to your subscriber bus (tx-style).
	 * - **Per-method retry / telemetry on errors** — return a handler for
	 *   `(method, 'receive_error')`. Note that as of the
	 *   `extract_action_result` fix, a missing handler already produces
	 *   `{ok: false, error}` — the stub is no longer required just to
	 *   surface server errors.
	 */
	lookup_action_handler?: ActionEventEnvironment['lookup_action_handler'];
	/**
	 * Where dispatch diagnostics go — `environment.log`, and the WebSocket
	 * transport's `log`. Unset falls back to `console_action_log`; `null`
	 * silences them (see `resolve_action_log`).
	 */
	log?: ActionEventEnvironment['log'];
}

/** The WebSocket lane of `create_frontend_rpc_client`. */
export interface FrontendRpcClientWsOptions {
	/**
	 * The WebSocket client — typically a `FrontendWebsocketClient` over
	 * `to_same_origin_ws_url('/api/ws')`. The caller owns its lifecycle
	 * (`connect()` in the browser, `close()`).
	 */
	client: WebsocketRpcConnection;
	/**
	 * The peer's default `queue` — `true` for a client-authoritative app whose
	 * requests should wait out a disconnect in the socket's durable queue
	 * rather than fail. Per call, `RpcClientCallOptions.queue` overrides it.
	 *
	 * @default false
	 */
	queue?: boolean;
	/** See `FrontendWebsocketTransportOptions.max_message_bytes`. */
	max_message_bytes?: number | null;
}

/** Bundle returned by `create_frontend_rpc_client`. */
export interface FrontendRpcClient<TApi> {
	/**
	 * Typed throwing Proxy. `await api.method(input)` returns the unwrapped
	 * value or throws an `Error` with `{code, data}` from the JSON-RPC
	 * error. Default for call sites that don't inspect errors.
	 */
	api: ThrowingApi<TApi>;
	/**
	 * Typed Result-shaped Proxy. `await api_result.method(input)` returns
	 * `Result<{value}, {error: JsonrpcErrorObject}>`. Use when call sites
	 * inspect `error.data.reason` without try/catch, or when Error
	 * allocation per `{ok: false}` would be wasteful.
	 */
	api_result: TApi;
	/** Underlying peer — exposed for consumers that need to register more transports or send raw messages. */
	peer: ActionDispatcher;
	/** The `ws.client` the WebSocket lane runs over, or `null` without one. */
	socket: WebsocketRpcConnection | null;
	/** Action environment — exposed for consumers that need to share it (e.g. attach a notification handler registry). */
	environment: ActionEventEnvironment;
}

/** Build a frontend-only typed RPC client. See module doc for the bundle's design. */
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
		transport_for_method
	});
	const api = create_throwing_api(api_result);
	return { api, api_result, peer, socket: ws?.client ?? null, environment };
};
