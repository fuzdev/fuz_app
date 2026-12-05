/**
 * Single JSON-RPC 2.0 endpoint from action specs.
 *
 * `create_rpc_endpoint` produces `RouteSpec[]` (GET + POST on one path)
 * with an internal dispatcher. Method name lives in the JSON-RPC envelope
 * (POST body or GET query string), not the URL. Auth is checked per-action
 * inside the dispatcher.
 *
 * Handler signature: `(input: TInput, ctx: ActionContext) => TOutput`
 * where `ActionContext` (`actions/action_types.ts`) provides auth identity,
 * DB, and framework context.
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
 * The `Cache-Control` every answer of the RPC endpoint's `GET` route carries
 * — a read is per caller and per moment, so nothing may store it. Declared as
 * the route's `response_headers`, so the error catch's answer carries it too.
 */
export const RPC_GET_CACHE_CONTROL = 'no-store';

/**
 * The `data.reason` of the RPC `GET`'s `invalid_request` when an escape in
 * its query string doesn't decode (`read_query_pairs`) — before any key is
 * read, so the answer echoes no id. The Rust spine's `rpc_get_handler`
 * answers the same literal.
 */
export const RPC_GET_UNDECODABLE_QUERY_REASON = 'undecodable query string';

/** Options for `create_rpc_endpoint`. */
export interface CreateRpcEndpointOptions {
	/** Mount path for the endpoint (e.g., `/api/rpc`). */
	path: string;
	/** RPC actions to serve. */
	actions: Array<RpcAction>;
	/** Logger instance for handler context. */
	log: Logger;
	/**
	 * Per-IP rate limiter consulted for actions whose spec declares
	 * `rate_limit: 'ip'` or `'both'`. Required, with no default: pass
	 * `null` to turn the IP check off, so an unthrottled endpoint is a
	 * choice the call site states rather than an option it forgot.
	 * `create_app_server` passes its own (a default limiter unless
	 * configured). Share one instance with the WebSocket action dispatcher —
	 * one budget per action, not per transport.
	 */
	action_ip_rate_limiter: RateLimiter | null;
	/**
	 * Per-account rate limiter consulted for actions whose spec declares
	 * `rate_limit: 'account'` or `'both'`. Keyed on
	 * `request_context.account.id` (account-grain — billed to the
	 * authenticated account regardless of which actor was resolved).
	 * Required, with no default: pass `null` to turn the account check off.
	 * Share one instance with the WebSocket action dispatcher.
	 */
	action_account_rate_limiter: RateLimiter | null;
	/**
	 * Per-account rate limiter consulted for actions whose spec declares
	 * `rate_limit: 'mutation'` — the content-write budget, separate from the
	 * account one. Keyed on `request_context.account.id`. Required, with no
	 * default: pass `null` to turn the mutation check off. Share one instance
	 * with the WebSocket action dispatcher.
	 */
	action_mutation_rate_limiter: RateLimiter | null;
	/**
	 * Per-method budgets keyed by `spec.method`, each charged after the class
	 * limiters on the key the spec's class uses (the client IP's rate-limit key
	 * for `'ip'`, the account id for `'account'` and `'mutation'`). Required:
	 * pass an empty map for none. Share the map with the WebSocket action
	 * dispatcher, so each method has one budget across both transports.
	 */
	action_method_rate_limiters: ReadonlyMap<string, RateLimiter>;
	/**
	 * What every handler's `ctx.notification_sender` sends through. Required,
	 * with no default, like the limiters: a sender left out would drop every
	 * notification silently. `create_app_server` passes the backend's
	 * (`AppDeps.notification_sender`), which reaches the WebSocket registries
	 * it mounts; a hand mount with no live connection to reach passes
	 * `noop_notification_sender`.
	 */
	notification_sender: NotificationSender;
	/**
	 * Records a role snapshot refusal — the pre-commit reconfirm's, or a
	 * handler's own (`role_revoked_refusal`) — as the `role_snapshot_refused`
	 * audit row. `create_app_server` passes the audit
	 * emitter's (`create_role_snapshot_refusal_recorder`); `null` records nothing.
	 */
	record_role_snapshot_refusal: RoleSnapshotRefusalRecorder | null;
}

/** The `invalid_params` a `GET` `?params=` that isn't JSON text answers, or one past `MAX_JSON_TOKENS`. */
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
 * Single JSON-RPC 2.0 endpoint — the canonical RPC transport binding.
 *
 * Returns two `RouteSpec` entries (GET + POST on the same path) for
 * `apply_route_specs`. The internal dispatcher handles:
 *
 * 1. **Parse envelope** — POST: JSON body through `classify_jsonrpc_message`. GET: `method`
 *    and `params` from query string.
 * 2. **Lookup method** — find the `RpcAction` by method name.
 * 3. **Pre-authorization auth** — short-circuit `unauthenticated` when no
 *    account is on the request, before any later phase runs.
 * 4. **Authorization phase** — resolve the acting actor (when the action's
 *    auth requires role_grants or its input declares `acting?: ActingActor`)
 *    and build the request context. Runs before input validation so
 *    role-grant-grain auth checks return 403 before 400 invalid_params;
 *    `acting` is read from raw params by `read_acting`, which parses it as
 *    a UUID and treats anything else as omitted.
 * 5. **Post-authorization auth** — enforce role / keeper requirements
 *    against the request context.
 * 6. **Rate limit** — per-action IP / account throttling, ahead of params
 *    validation so a malformed call still charges.
 * 7. **Validate params** — parse input against the action's `input` schema.
 * 8. **Dispatch** — acquire DB handle (transaction for mutations, pool for reads),
 *    construct `ActionContext`, call handler, return JSON-RPC response.
 *
 * GET is restricted to `side_effects: false` actions, and every answer of the
 * GET route, its refusals and the error catch's included, carries
 * `Cache-Control: no-store` (`RPC_GET_CACHE_CONTROL`, its `response_headers`)
 * — a refusal by middleware ahead of the route does not.
 * All errors use JSON-RPC format: `{jsonrpc, id, error: {code, message, data?}}`.
 *
 * The RouteSpecs use `auth: {type: 'none'}` because auth is checked per-action
 * inside the dispatcher, and `transaction: false` because transaction scope
 * is per-action (mutations get a transaction, reads get pool). They are
 * marked `reads_credential`, since the dispatcher reads the resolved
 * credential, so assembly refuses the pair mounted outside the auth
 * middleware's scope (`assert_credential_routes_in_auth_scope`) whether it
 * arrives as `rpc_endpoints` or through `create_route_specs`.
 *
 * @param options - endpoint path, actions, logger, the two action rate limiters, and the notification sender
 * @returns route specs (GET + POST) ready for `apply_route_specs`
 * @throws Error if two actions share the same `spec.method` (registration-time
 *   duplicate detection); also throws if any action's `spec.input` is a null
 *   schema (`literal(null)`; JSON-RPC 2.0 §4.2 forbids
 *   `params: null` on the wire — use a void schema for parameterless methods)
 *   or its `spec.output` is a void schema.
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
	 * HTTP-shape dispatch shim — the GET/POST entry points share this:
	 *
	 * 1. Resolve the action by method name (HTTP-shape `method_not_found` envelope).
	 * 2. Reject GET requests for `side_effects: true` actions (HTTP-only constraint).
	 * 3. Hand off to `perform_action` for the post-parse pipeline.
	 * 4. Bind the result through `serialize_action_result` — `'ok'` returns the
	 *    result envelope, `'error'` the error envelope at the `result.status`
	 *    HTTP code with the headers the error derives (`Retry-After` on
	 *    `rate_limited`), and a result that cannot be serialized `internal_error`
	 *    rather than a throw that would discard the committed action's
	 *    post-commit effects.
	 *
	 * @param restrict_to_reads - `true` for GET (rejects `side_effects: true` actions)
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

		// HTTP RPC has no streaming channel; `ctx.notify` warn-and-drops in DEV.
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
		// `status` is 200 or one of the JSON-RPC → HTTP status codes the
		// dispatcher emits (the value space is verified by
		// `jsonrpc_error_code_to_http_status`). The content type is `c.json`'s;
		// an error whose envelope was written adds the headers it derives
		// (`Retry-After` on `rate_limited`, as REST's 429).
		const headers =
			result.kind === 'error' && status === result.status
				? { ...JSON_CONTENT_TYPE, ...jsonrpc_error_http_headers(result.error) }
				: JSON_CONTENT_TYPE;
		return route_raw({ status, headers, body });
	};

	// POST handler — parse JSON-RPC envelope from body
	const post_handler = async (route: RouteContext): Promise<RouteRaw> => {
		// step 1: parse envelope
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
		// step 1: parse from query string, every escape in it decoded strictly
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

		// parse params from query string (optional — null input schemas need no params)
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
			// the dispatcher reads the resolved credential per action, so the
			// endpoint stays inside the auth middleware's scope however it mounts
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
			// a read answers for one caller at one moment: no cache — the
			// browser's, a proxy's — may keep it and answer a later call, or
			// another caller, with it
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
