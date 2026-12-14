/**
 * Shared registration loop for action-dispatcher endpoints.
 *
 * `create_rpc_endpoint` (HTTP RPC) and `register_action_ws` (WebSocket)
 * both build a `Map<method, RpcAction>` from a list of action specs and
 * gate the build on the same checks, in this order (named rather than
 * numbered — "registry-time invariant N" elsewhere in the codebase refers to
 * the `RouteAuth` cross-axis set in `http/auth_shape.ts`, a different list):
 *
 * - **Schema slots** — `input` and `output` each hold a
 *   `@fuzdev/fuz_schema` schema (`assert_validation_schema`); a value that
 *   is no schema throws naming the action and the slot. Fires for every
 *   spec, before the checks that read the schemas.
 * - **Auth-shape cross-axis invariants** — per `assert_route_auth_invariants`
 *   in `http/auth_shape.ts`: roles imply a required actor, no accountless
 *   actor, nothing to gate on unrestricted auth, no empty gate (that set's
 *   invariants 1, 3, 4, and 5). Fires for every spec with non-null auth.
 * - **Auth-shape biconditional** — per `assert_route_auth_acting_biconditional`
 *   in `http/auth_shape.ts`: `auth.actor !== 'none' ⟺ input declares
 *   acting?: ActingActor` (that set's invariant 2). Fires for every spec with
 *   non-null auth.
 * - **No `auth.required_scope` on an action** — `ActionSpec.auth` is the same
 *   `RouteAuth` a route spec carries, so the field parses here, but only
 *   `apply_route_specs` mounts a guard from it and `perform_action` never
 *   reads it. Declaring it on an action would be a security control that
 *   silently does nothing, which is the exact shape token scoping was built
 *   to refuse. Rejected loudly instead; actions are governed by the
 *   per-method scope gate inside `perform_action`, which derives the same
 *   `rpc:<method>` capability from `spec.method` rather than trusting a
 *   hand-written one.
 * - **Rate-limit / account axis** — `rate_limit: 'account' | 'both'`
 *   requires `auth.account === 'required'`; without an account on the
 *   request there is no key for the per-account bucket.
 * - **Identity-optional is read-only** — `auth.account === 'optional' &&
 *   auth.actor === 'optional'` (an actor resolved when a credential is
 *   present, none required) refuses `side_effects: true`: an anonymous
 *   caller would reach the write. A deliberate anonymous write resolves no
 *   actor (`auth.actor: 'none'`); otherwise require the account.
 * - **JSON-RPC §4.2 wire validity** — `request_response` specs whose
 *   handler will reach the dispatch map must not use a null schema
 *   (`literal(null)`) for input (the wire format forbids `"params": null`;
 *   use a void schema, `s.void`, for parameterless methods), nor a void schema for output (a
 *   response always carries a `result`, which clients validate against
 *   `spec.output`; use a null schema for methods with nothing to return).
 * - **Duplicate method names** — JSON-RPC keys on `method`, so every
 *   spec in the array must declare a unique `method` regardless of
 *   kind / handler presence.
 *
 * Pre-consolidation each dispatcher inlined these checks; the comment
 * in `actions/register_action_ws.ts` literally said "mirrors the HTTP RPC
 * registration check" but nothing kept them mirrored. Centralizing the
 * loop closes the most likely future drift surface.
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

/** Result returned by `compile_action_registry`. */
export interface ActionRegistryCompileResult {
	/**
	 * Method → `RpcAction` lookup for dispatch. Only `request_response`
	 * specs with a handler land here — kind-polymorphic input arrays
	 * (the WebSocket dispatcher's `actions: ReadonlyArray<Action>`)
	 * pass `remote_notification` / handler-less specs through unchanged.
	 */
	action_map: Map<string, RpcAction>;
}

/**
 * Validate registry-time invariants and build the dispatcher's
 * method → action lookup.
 *
 * @param actions - polymorphic action array; HTTP RPC passes `RpcAction[]` (narrower), WebSocket passes `Action[]` (kind-polymorphic — handler-less notification specs are accepted)
 * @param ctx_label - per-spec error-message prefix, e.g. `'RPC action'` or `'WS action'`. Combined with the spec method as `${ctx_label} "${method}"`.
 * @throws Error on a schema slot holding a value that is no schema, a cross-axis invariant or biconditional violation, rate-limit/account-axis mismatch, an identity-optional spec with side effects, JSON-RPC null-input or void-output, or duplicate method.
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
		// Only request_response specs with a handler reach the dispatch
		// map. Notifications (e.g. WS `cancel`) and handler-less specs
		// stay registry-only and bypass JSON-RPC wire-validity checks.
		if (spec.kind === 'request_response' && action.handler) {
			if (is_null_schema(spec.input)) {
				throw new Error(
					`${
						ctx
					} uses a null schema for input (literal(null)) — JSON-RPC 2.0 §4.2 forbids "params": null on the wire. Use a void schema (s.void) for parameterless methods.`
				);
			}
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
