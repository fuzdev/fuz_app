/**
 * The HTTP binding of the action system: `create_rpc_endpoint` serves a list of
 * actions as one JSON-RPC 2.0 path, with the method named in the envelope, not the
 * URL. `perform_action` runs each call, as it does for the WebSocket endpoint
 * (`register_action_ws`).
 *
 * @module
 */

import { DEV } from 'esm-env';
import { literal, unknown } from '@fuzdev/fuz_schema/schema.ts';
import type { Logger } from '@fuzdev/fuz_util/log.ts';
import { UnreachableError } from '@fuzdev/fuz_util/error.ts';

import type { RpcAction } from './action_types.ts';
import { define_route, type RouteContext, type RouteSpec } from '../http/route_spec.ts';
import { route_raw, type RouteRaw } from '../http/route_result.ts';
import { compile_action_registry } from './compile_action_registry.ts';
import type { JsonrpcRequestId } from '../http/jsonrpc.ts';
import {
	jsonrpc_error_messages,
	jsonrpc_error_code_to_http_status,
	jsonrpc_error_http_headers,
	JSONRPC_ERROR_CODES,
	INBOUND_BUDGET_EXHAUSTED_MESSAGE
} from '../http/jsonrpc_errors.ts';
import {
	classify_jsonrpc_message,
	create_jsonrpc_error_response
} from '../http/jsonrpc_helpers.ts';
import type { RateLimiter } from '../rate_limiter.ts';
import { perform_action, serialize_action_result } from './perform_action.ts';
import type { NotificationSender } from './notification_sender.ts';
import type { RoleSnapshotRefusalRecorder } from '../http/role_snapshot_refusal.ts';
import { admit_request_json_text, parse_json_text } from '../http/json_text.ts';
import { query_first } from '../http/request_target.ts';

/**
 * The `Cache-Control` of every answer of the RPC endpoint's `GET` route. A read is
 * per caller and per moment, so nothing may store it. Declared as the route's
 * `response_headers`, so the error catch's answer carries it too.
 */
export const RPC_GET_CACHE_CONTROL = 'no-store';

/**
 * The `data.reason` of the RPC `GET`'s `invalid_request` when an escape in
 * its query string doesn't decode (`read_query_pairs`). That is found before any key
 * is read, so the answer echoes no id. The Rust spine's `rpc_get_handler`
 * answers the same literal.
 */
export const RPC_GET_UNDECODABLE_QUERY_REASON = 'undecodable query string';

export interface CreateRpcEndpointOptions {
	/** Mount path for the endpoint (e.g., `/api/rpc`). */
	path: string;
	actions: Array<RpcAction>;
	log: Logger;
	/**
	 * The limiter for actions whose spec has `rate_limit: 'ip'` or `'both'`. One
	 * budget per client address (`rate_limit_ip_key`), which all those actions
	 * share. `null` turns it off. It has no default, so an unthrottled endpoint is
	 * stated at the call site.
	 *
	 * Pass the WebSocket action dispatcher the same instance, or a caller gets a
	 * second budget by switching transports.
	 */
	action_ip_rate_limiter: RateLimiter | null;
	/**
	 * The limiter for actions whose spec has `rate_limit: 'account'` or `'both'`.
	 * One budget per account id, which all those actions and every actor of the
	 * account share. `null` turns it off. Share the instance as
	 * `action_ip_rate_limiter` says.
	 */
	action_account_rate_limiter: RateLimiter | null;
	/**
	 * The limiter for actions whose spec has `rate_limit: 'mutation'`: the budget for
	 * content writes, one per account id, apart from the `'account'` one. `null` turns
	 * it off. Share the instance as `action_ip_rate_limiter` says.
	 */
	action_mutation_rate_limiter: RateLimiter | null;
	/**
	 * Budgets for single methods, keyed by `spec.method`, on top of the limiter the
	 * spec's `rate_limit` names. Each is keyed as that limiter is: by the client
	 * address for `'ip'` and `'both'`, by the account id for `'account'` and
	 * `'mutation'`. An entry for an action with no `rate_limit` is never read.
	 *
	 * An empty map is none. Pass the WebSocket action dispatcher the same map, so each
	 * method has one budget across both transports.
	 */
	action_method_rate_limiters: ReadonlyMap<string, RateLimiter>;
	/**
	 * What every handler's `ctx.notification_sender` sends through. It has no default,
	 * since a sender left out would drop every notification silently.
	 * `create_app_server` passes the backend's (`AppDeps.notification_sender`), which
	 * reaches the WebSocket registries it mounts. A hand mount with no live connection
	 * to reach passes `noop_notification_sender`.
	 */
	notification_sender: NotificationSender;
	/**
	 * Writes the `role_snapshot_refused` audit row of a call refused with
	 * `role_revoked_refusal`, whether the check before the commit threw it
	 * (`confirm_role_grants_active`) or a handler did. `create_app_server` passes the
	 * audit emitter's (`create_role_snapshot_refusal_recorder`). `null` records nothing.
	 */
	record_role_snapshot_refusal: RoleSnapshotRefusalRecorder | null;
}

/** The error for a `GET` whose `params` text `parse_json_text` refuses, or is past `MAX_JSON_TOKENS`. */
const params_not_json = () =>
	jsonrpc_error_messages.invalid_params('params query parameter is not valid JSON');

/**
 * The answer to an RPC request the server's in-flight budget on inbound JSON
 * can't hold (`http/inbound_budget.ts`): `service_unavailable` at 503 with
 * `INBOUND_BUDGET_EXHAUSTED_MESSAGE`, as the Rust spine's
 * `fuz_http::inbound_budget_exhausted` answers.
 */
const inbound_budget_exhausted_response = (id: JsonrpcRequestId | null): RouteRaw =>
	envelope_response(
		create_jsonrpc_error_response(
			id,
			jsonrpc_error_messages.service_unavailable(INBOUND_BUDGET_EXHAUSTED_MESSAGE)
		),
		jsonrpc_error_code_to_http_status(JSONRPC_ERROR_CODES.service_unavailable)
	);

/** The `Content-Type` `c.json` writes, which every envelope answers with. */
const JSON_CONTENT_TYPE = { 'Content-Type': 'application/json' } as const;

/**
 * A JSON-RPC envelope answered at `status`, with the bytes and `Content-Type`
 * `c.json` writes, as a raw result: the endpoint answers envelopes, its
 * refusals included, which no REST definition describes.
 */
const envelope_response = (envelope: unknown, status: number): RouteRaw =>
	route_raw({ status, headers: JSON_CONTENT_TYPE, body: JSON.stringify(envelope) });

/**
 * Creates the two routes of a JSON-RPC 2.0 endpoint, a `POST` and a `GET` on one path,
 * for `apply_route_specs`.
 *
 * - **`POST`** takes the envelope as its body. A notification or a response is
 *   refused as `invalid_request`.
 * - **`GET`** reads `method`, `id`, and an optional `params` (JSON text) from the query
 *   string. A missing or empty `method` or `id` is refused as `invalid_request`, and so
 *   is an action with `side_effects: true`. An integer `id` is read as a number when it
 *   is written as JS prints it, else as a string. Every answer of the route carries
 *   `Cache-Control: no-store` (`RPC_GET_CACHE_CONTROL`).
 *
 * An unknown method answers `method_not_found`. `perform_action` runs the rest: the auth
 * gates, the rate limits, the params validation, and the handler. All of these answer a
 * JSON-RPC envelope, with a matching HTTP status. The 415 for a `POST` of another
 * content type and the answer of the route's own error catch are REST bodies.
 *
 * The routes declare `auth: {account: 'none', actor: 'none'}` because each action's auth
 * is checked in the dispatch, and `transaction: false` because only an action with
 * `side_effects` gets a transaction. They are marked `reads_credential`, so assembly
 * refuses them mounted outside the auth middleware's scope
 * (`assert_credential_routes_in_auth_scope`).
 *
 * @throws Error when an action breaks a check of `compile_action_registry`, such as a duplicate method
 */
export const create_rpc_endpoint = (options: CreateRpcEndpointOptions): Array<RouteSpec> => {
	const {
		path: endpoint_path,
		actions,
		log,
		action_ip_rate_limiter,
		action_account_rate_limiter,
		action_mutation_rate_limiter,
		action_method_rate_limiters,
		notification_sender,
		record_role_snapshot_refusal
	} = options;

	const { action_map } = compile_action_registry(actions, 'RPC action');

	/**
	 * Answers one parsed call, from either route: looks up its action, runs
	 * `perform_action`, and serializes the result (`serialize_action_result`).
	 *
	 * @param restrict_to_reads - `true` for `GET`, which refuses an action with
	 *   `side_effects: true`
	 */
	const dispatch = async (
		route: RouteContext,
		method_name: string,
		raw_params: unknown,
		id: JsonrpcRequestId,
		restrict_to_reads: boolean
	): Promise<RouteRaw> => {
		const action = action_map.get(method_name);
		if (!action) {
			return envelope_response(
				create_jsonrpc_error_response(id, jsonrpc_error_messages.method_not_found(method_name)),
				jsonrpc_error_code_to_http_status(JSONRPC_ERROR_CODES.method_not_found)
			);
		}

		if (restrict_to_reads && action.spec.side_effects) {
			return envelope_response(
				create_jsonrpc_error_response(
					id,
					jsonrpc_error_messages.invalid_request({
						reason: `method '${method_name}' has side effects and must use POST`
					})
				),
				jsonrpc_error_code_to_http_status(JSONRPC_ERROR_CODES.invalid_request)
			);
		}

		// HTTP RPC has no channel for a notification: dropped, with a warning under DEV
		const notify = (notify_method: string, _notify_params: unknown): void => {
			if (DEV) {
				log.warn(
					`ctx.notify('${
						notify_method
					}') called on non-streaming transport; notification dropped (method=${method_name})`
				);
			}
		};

		// Test escape hatch: harnesses pre-populate `REQUEST_CONTEXT_KEY` and
		// set `TEST_CONTEXT_PRESET_KEY` to `TEST_CONTEXT_PRESET`. Production middleware never
		// sets the flag; the shim honors it and `perform_action` trusts the
		// pre-baked context instead of running the live authorization phase.
		const preset = route.has_test_context_preset ? { request_context: route.auth } : undefined;

		const result = await perform_action(
			{
				action,
				raw_params,
				request_id: id,
				credential: route.credential,
				client_ip: route.client_ip,
				signal: route.signal,
				notify,
				preset
			},
			{
				db: route.db,
				pending_effects: route.pending_effects,
				post_commit_effects: route.post_commit_effects,
				log,
				notification_sender,
				action_ip_rate_limiter,
				action_account_rate_limiter,
				action_mutation_rate_limiter,
				action_method_rate_limiters,
				record_role_snapshot_refusal
			}
		);

		const { body, status } = serialize_action_result(id, result, method_name, log);
		// The content type is `c.json`'s; an error whose envelope was written adds
		// the headers it derives (`Retry-After` on `rate_limited`, as REST's 429).
		const headers =
			result.kind === 'error' && status === result.status
				? { ...JSON_CONTENT_TYPE, ...jsonrpc_error_http_headers(result.error) }
				: JSON_CONTENT_TYPE;
		return route_raw({ status, headers, body });
	};

	// POST handler — parse JSON-RPC envelope from body
	const post_handler = async (route: RouteContext): Promise<RouteRaw> => {
		// the token scan, the charge to the server's in-flight budget, then the
		// parse (`read_json_body`): past the token cap the answer an unparseable
		// body gets, past the budget `service_unavailable` at 503, id null as
		// nothing is parsed yet
		const read = await route.read_json_body();
		if (!read.ok) {
			if (read.refusal === 'server_busy') return inbound_budget_exhausted_response(null);
			const error = create_jsonrpc_error_response(null, jsonrpc_error_messages.parse_error());
			return envelope_response(error, 400);
		}
		const body = read.value;

		// the classifier the WS path runs; HTTP issues no server-initiated
		// requests and has no notification semantics, so a response or a
		// notification answers `invalid_request` on `id: null`, as on the Rust spine
		const classified = classify_jsonrpc_message(body);
		switch (classified.kind) {
			case 'request': {
				const { method, params, id } = classified.request;
				return dispatch(route, method, params, id, false);
			}
			case 'invalid':
				return envelope_response(
					create_jsonrpc_error_response(classified.id, classified.error),
					400
				);
			case 'notification':
			case 'response':
				return envelope_response(
					create_jsonrpc_error_response(null, jsonrpc_error_messages.invalid_request()),
					400
				);
			default:
				throw new UnreachableError(classified);
		}
	};

	// GET handler — extract method and params from query string
	const get_handler = async (route: RouteContext): Promise<RouteRaw> => {
		// parse from the query string, every escape in it decoded strictly
		// before any key is read, so no key reads a query another would refuse
		const query = route.query_pairs;
		if (!query.ok) {
			const error = create_jsonrpc_error_response(
				null,
				jsonrpc_error_messages.invalid_request({ reason: RPC_GET_UNDECODABLE_QUERY_REASON })
			);
			return envelope_response(error, 400);
		}
		const method_name = query_first(query.value, 'method');
		if (!method_name) {
			const error = create_jsonrpc_error_response(
				null,
				jsonrpc_error_messages.invalid_request({ reason: 'missing method query parameter' })
			);
			return envelope_response(error, 400);
		}

		const id_raw = query_first(query.value, 'id');
		if (!id_raw) {
			const error = create_jsonrpc_error_response(
				null,
				jsonrpc_error_messages.invalid_request({ reason: 'missing id query parameter' })
			);
			return envelope_response(error, 400);
		}

		// parse integer ids so GET ?id=42 matches POST {id: 42} behavior
		// JSON-RPC spec: "Numbers SHOULD NOT contain fractional parts"
		const id_num = Number(id_raw);
		const id: JsonrpcRequestId =
			Number.isInteger(id_num) && String(id_num) === id_raw ? id_num : id_raw;

		// parse params from query string (optional — a void input takes none, and an all-optional object may omit them)
		const params_raw = query_first(query.value, 'params');
		let params: unknown;
		if (params_raw !== undefined) {
			// read as the POST body is: the token scan and the charge to the
			// server's in-flight budget ahead of the parse, the charge held with
			// the request's until the response
			const admitted = admit_request_json_text(route.request, params_raw);
			if (!admitted.ok) {
				if (admitted.refusal === 'server_busy') return inbound_budget_exhausted_response(id);
				return envelope_response(create_jsonrpc_error_response(id, params_not_json()), 400);
			}
			try {
				params = parse_json_text(params_raw);
			} catch {
				return envelope_response(create_jsonrpc_error_response(id, params_not_json()), 400);
			}
		}

		return dispatch(route, method_name, params, id, true);
	};

	return [
		define_route({
			method: 'POST',
			path: endpoint_path,
			auth: { account: 'none', actor: 'none' }, // per-action auth inside dispatcher
			reads_credential: true,
			// answers JSON-RPC envelopes, not REST bodies
			jsonrpc: true,
			handler: post_handler,
			description: `JSON-RPC 2.0 endpoint — ${actions.length} method${
				actions.length === 1 ? '' : 's'
			}`,
			input: literal(null), // dispatcher owns body parsing; rpc_endpoints surface has the real schemas
			output: unknown, // varies by method
			transaction: false // per-action inside dispatcher
		}),
		define_route({
			method: 'GET',
			path: endpoint_path,
			auth: { account: 'none', actor: 'none' }, // per-action auth inside dispatcher
			reads_credential: true,
			// answers JSON-RPC envelopes, not REST bodies
			jsonrpc: true,
			response_headers: { 'Cache-Control': RPC_GET_CACHE_CONTROL },
			handler: get_handler,
			description: `JSON-RPC 2.0 endpoint (side-effect-free reads) — ${actions.length} method${
				actions.length === 1 ? '' : 's'
			}`,
			input: literal(null), // params from query string, validated by dispatcher
			output: unknown, // varies by method
			transaction: false // per-action inside dispatcher
		})
	];
};
