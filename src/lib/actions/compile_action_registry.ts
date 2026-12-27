/**
 * The checks both action dispatchers run on their specs at registration:
 * `create_rpc_endpoint` over HTTP and `register_action_ws` over WebSocket. The first
 * that fails throws an error naming the problem.
 *
 * - On every spec: a `method` that isn't empty and that no other spec has, whatever the
 *   kind and with or without a handler, and an `input` and `output` that are
 *   `@fuzdev/fuz_schema` schemas.
 * - On a spec whose `auth` isn't `null`: the invariants of `RouteAuth`, no
 *   `auth.required_scope`, `auth.account: 'required'` for a `rate_limit` other than
 *   `'ip'`, and no `side_effects` when `account` and `actor` are both `'optional'`.
 * - On a `request_response` with a handler, the only kind that is dispatched: no null
 *   `input` schema and no void `output` schema.
 * - On a `remote_notification`: no null `input` schema.
 *
 * @module
 */

import type { Action, RpcAction } from './action_types.ts';
import {
	assert_route_auth_acting_biconditional,
	assert_route_auth_invariants
} from '../http/auth_shape.ts';
import { is_null_schema, is_void_schema } from '../http/schema_helpers.ts';
import { assert_validation_schema } from '../schema_issues.ts';

export interface ActionRegistryCompileResult {
	/**
	 * The actions to dispatch, by method: each `request_response` with a handler. The
	 * others are checked and left out.
	 */
	action_map: Map<string, RpcAction>;
}

/**
 * Checks a dispatcher's actions (the module comment lists the checks) and maps the ones it
 * dispatches by method.
 *
 * @param actions - any kind, with or without a handler
 * @param ctx_label - what a thrown message calls the action, such as `'RPC action'`
 * @throws Error on the first spec that fails a check, naming its method unless that is empty
 */
export const compile_action_registry = (
	actions: ReadonlyArray<Action>,
	ctx_label: string
): ActionRegistryCompileResult => {
	const action_map: Map<string, RpcAction> = new Map();
	const seen_methods: Set<string> = new Set();
	for (const action of actions) {
		const { spec } = action;
		const ctx = `${ctx_label} "${spec.method}"`;
		if (spec.method === '') {
			throw new Error(`${ctx_label} has an empty method name`);
		}
		if (seen_methods.has(spec.method)) {
			throw new Error(`Duplicate ${ctx_label} method: ${spec.method}`);
		}
		seen_methods.add(spec.method);
		assert_validation_schema(spec.input, `${ctx}: input`);
		assert_validation_schema(spec.output, `${ctx}: output`);
		// Auth-shape invariants apply to any spec with non-null auth (which
		// per the spec union means `kind === 'request_response'`).
		if (spec.auth !== null) {
			assert_route_auth_invariants(spec.auth, ctx);
			assert_route_auth_acting_biconditional(spec.auth, { input: spec.input }, ctx);
			if (spec.auth.required_scope !== undefined) {
				throw new Error(
					`${ctx} declares auth.required_scope: '${spec.auth.required_scope}' — that slot is for route specs only. Actions dispatch through the RPC endpoint, where a narrowed token is gated per method by the scope check in perform_action, which derives the capability from the method name. Remove the field.`
				);
			}
			if (
				(spec.rate_limit === 'account' ||
					spec.rate_limit === 'both' ||
					spec.rate_limit === 'mutation') &&
				spec.auth.account !== 'required'
			) {
				throw new Error(
					`${ctx} declares rate_limit: '${
						spec.rate_limit
					}' but auth.account !== 'required' — no account guaranteed for account-keyed limiting. Use 'ip' or set auth.account: 'required'.`
				);
			}
			if (spec.side_effects && spec.auth.account === 'optional' && spec.auth.actor === 'optional') {
				throw new Error(
					`${ctx} pairs an identity-optional auth (auth.account: 'optional', auth.actor: 'optional') with side_effects: true — an identity-optional spec must be read-only, or an anonymous caller would reach the write. Require the account, or resolve no actor (auth.actor: 'none') for a deliberate anonymous write.`
				);
			}
		}
		const dispatched = spec.kind === 'request_response' && action.handler;
		// a receiver reads absent params as `{}` (`to_input_params`), which a null schema refuses
		if ((dispatched || spec.kind === 'remote_notification') && is_null_schema(spec.input)) {
			throw new Error(
				`${
					ctx
				} uses a null schema for input (literal(null)) — JSON-RPC 2.0 §4.2 forbids "params": null on the wire. Use a void schema (s.void) for parameterless methods.`
			);
		}
		// Only request_response specs with a handler reach the dispatch
		// map. Notifications (e.g. WS `cancel`) and handler-less specs
		// stay registry-only.
		if (spec.kind === 'request_response' && action.handler) {
			if (is_void_schema(spec.output)) {
				throw new Error(
					`${
						ctx
					} uses a void schema for output (s.void) — a JSON-RPC response always carries a result, and clients validate it against spec.output, so no response could match. Use a null schema (literal(null)) for methods with nothing to return.`
				);
			}
			action_map.set(spec.method, { spec, handler: action.handler });
		}
	}
	return { action_map };
};
