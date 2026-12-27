/**
 * The auth shape shared by action specs (`ActionSpec.auth`) and route specs
 * (`RouteSpec.auth`): `RouteAuth`, the predicates over it, and the checks
 * registration runs on it.
 *
 * @module
 */

import { literals, parse, type AnySchema, type Infer } from '@fuzdev/fuz_schema/schema.ts';
import { get_schema_entries } from '@fuzdev/fuz_schema/introspect.ts';

import { ActingActor } from '../primitive_schemas.ts';
import {
	BUILTIN_CREDENTIAL_TYPES,
	type BuiltinCredentialType
} from '../auth/credential_type_schema.ts';

/**
 * Read an `acting` selector out of an unvalidated value: the actor id,
 * lowercased, or `undefined` when the value is absent or isn't a UUID.
 *
 * A malformed selector reads as omitted, not as an error, because the
 * authorization phase runs before input validation. It grants nothing: `acting`
 * only picks among the account's own actors. Where an input schema declares
 * `acting`, a request that passes the authority gates is then refused as invalid.
 * Two readers have no such schema. On the WebSocket upgrade, an account with
 * several actors is refused `actor_required`, and one with a single actor proceeds
 * as it. The account status route checks the raw value too, and answers a malformed
 * one with no actor.
 *
 * Twin of the Rust `read_acting` (`fuz_actions/src/perform_action.rs`).
 *
 * @param value - the raw `acting` field, from the query or the body
 */
export const parse_acting = (value: unknown): string | undefined => {
	const parsed = parse(ActingActor, value);
	return parsed.ok ? parsed.value : undefined;
};

/**
 * How the dispatcher treats the account or the acting actor of a request
 * (`RouteAuth.account`, `RouteAuth.actor`):
 *
 * - `'none'` — left out of the request's auth, even when its credential has one.
 * - `'optional'` — resolved when it can be, `null` otherwise. For the actor, that
 *   includes an account with several actors and no `acting`. Some actor failures
 *   are still refused, such as an `acting` that names no actor of the account
 *   (`apply_authorization_phase`).
 * - `'required'` — the request is refused when it can't be resolved: 401 without
 *   a credential, and for the actor the refusals `derive_route_errors` lists
 *   under `auth.actor`.
 */
export const AuthAxisState = literals(['none', 'optional', 'required']);
export type AuthAxisState = Infer<typeof AuthAxisState>;

/** One broken invariant: the offending field and why. */
interface RouteAuthInvariantViolation {
	path: 'roles' | 'actor' | 'credential_types';
	message: string;
}

/**
 * The invariants 1, 3, 4, 5, and 6 an auth shape breaks, in that order — the
 * implementation behind `assert_route_auth_invariants`.
 */
const route_auth_invariant_violations = (auth: {
	account: AuthAxisState;
	actor: AuthAxisState;
	roles?: ReadonlyArray<string>;
	credential_types?: ReadonlyArray<BuiltinCredentialType>;
}): Array<RouteAuthInvariantViolation> => {
	const violations: Array<RouteAuthInvariantViolation> = [];
	// invariant 1: roles imply actor
	if (auth.roles?.length && auth.actor !== 'required') {
		violations.push({
			path: 'roles',
			message:
				"auth.roles requires auth.actor === 'required' (role checks read the actor's role_grants)"
		});
	}
	// invariant 3: no accountless actors yet
	if (auth.account === 'none' && auth.actor !== 'none') {
		violations.push({
			path: 'actor',
			message:
				"auth.account === 'none' && auth.actor !== 'none' is not yet supported — accountless credentials (agent-token, group-actor) are out of scope for v1"
		});
	}
	// invariant 4: unrestricted is leaf
	if (auth.account === 'none' && auth.actor === 'none') {
		if (auth.roles?.length) {
			violations.push({
				path: 'roles',
				message:
					"unrestricted auth (account === 'none' && actor === 'none') cannot declare roles — nothing to gate"
			});
		}
		if (auth.credential_types?.length) {
			violations.push({
				path: 'credential_types',
				message:
					"unrestricted auth (account === 'none' && actor === 'none') cannot declare credential_types — nothing to gate"
			});
		}
	}
	// invariant 5: no empty gate
	if (auth.roles?.length === 0) {
		violations.push({
			path: 'roles',
			message: 'auth.roles is empty, which reads as a gate and checks nothing — omit it instead'
		});
	}
	if (auth.credential_types?.length === 0) {
		violations.push({
			path: 'credential_types',
			message:
				'auth.credential_types is empty, which reads as a gate and checks nothing — omit it instead'
		});
	}
	// invariant 6: only builtin credential types. The type refuses the same entries, so
	// this is for a caller that casts, or that isn't typechecked.
	for (const credential_type of auth.credential_types ?? []) {
		if (!BUILTIN_CREDENTIAL_TYPES.includes(credential_type)) {
			violations.push({
				path: 'credential_types',
				message: `auth.credential_types="${credential_type}" is not one of ${BUILTIN_CREDENTIAL_TYPES.join(', ')}`
			});
		}
	}
	return violations;
};

/**
 * The auth an action or a route requires.
 *
 * Registration (`apply_route_specs`, `compile_action_registry`) throws on a shape
 * that breaks one of these invariants. Thrown messages cite invariant 2 by its
 * number.
 *
 * 1. **Roles imply actor.** `roles?.length` ⟹ `actor === 'required'`.
 *    Role checks read the actor's role_grants.
 * 2. **An actor implies `acting`, and the reverse.** `actor !== 'none'` ⟺ the
 *    input or query declares `acting?: ActingActor`. Checked apart from the
 *    others, since it reads the spec's schemas
 *    (`assert_route_auth_acting_biconditional`).
 * 3. **No accountless actors.** `account === 'none'` ⟹ `actor === 'none'`.
 * 4. **Unrestricted is leaf.** `account === 'none' && actor === 'none'`
 *    ⟹ no `roles`, no `credential_types` (nothing left to gate). The same
 *    rule covers `required_scope`, which `fuz_auth_guard_resolver` checks.
 * 5. **No empty gate.** An empty `roles` or `credential_types` is refused. The
 *    guards read a list's length, so an empty one, which a list built at
 *    runtime could be, would open the spec while looking like a gate.
 * 6. **Credential types are builtin.** Each entry of `credential_types` is one of
 *    `BUILTIN_CREDENTIAL_TYPES`. No request authenticates as any other, so a
 *    misspelled entry would refuse the callers it meant to admit.
 *
 * An identity-optional shape (`account` and `actor` both `'optional'`) is for
 * reads: registration also refuses it on an action with `side_effects: true` and on
 * a route whose method isn't `GET`.
 */
export interface RouteAuth {
	account: AuthAxisState;
	actor: AuthAxisState;
	/** The roles that admit: the actor must hold one of them globally. Absent is no role check. */
	roles?: ReadonlyArray<string> | undefined;
	/** The credential types that admit, such as `'session'`. Absent admits any. */
	credential_types?: ReadonlyArray<BuiltinCredentialType> | undefined;
	/**
	 * Refuses every scope-narrowed api token, whatever methods its scope lists.
	 * The value is `surface:<name>`. The name only labels the refusal (403
	 * `token_scope_required`), so a consumer picks its own. A malformed value
	 * throws at registration (`fuz_auth_guard_resolver`).
	 *
	 * Declare it on a route that serves account data or carries authority and
	 * that a bearer token can reach: without it a narrowed token gets in. A
	 * `reads_credential` route answers anonymous callers and can't declare it, so
	 * its handler, the RPC endpoint's aside, reads the account through
	 * `get_public_account`.
	 *
	 * Route specs only: an action declaring it throws at registration, since the
	 * dispatcher checks a token's scope against each method. See
	 * `docs/security.md` §Token scoping.
	 */
	required_scope?: string | undefined;
}

// --- Predicates over the shape ---

/** True iff both axes are `'none'`: the route is public and skips the authorization phase. */
export const is_public_auth = (auth: RouteAuth): boolean =>
	auth.account === 'none' && auth.actor === 'none';

/**
 * True iff the authorization phase may resolve an acting actor: `auth.actor` is
 * `'optional'` or `'required'`.
 */
export const needs_actor = (auth: RouteAuth): boolean => auth.actor !== 'none';

/** True iff the route declares any role gate (`auth.roles?.length`). */
export const is_role_auth = (auth: RouteAuth): boolean => !!auth.roles?.length;

/** True iff the route declares any credential-type gate (`auth.credential_types?.length`). */
export const is_credential_gated_auth = (auth: RouteAuth): boolean =>
	!!auth.credential_types?.length;

/**
 * True iff the route's credential-type gate admits `daemon_token`, the keeper's
 * channel, alone or beside other types. `roles` isn't read.
 */
export const is_keeper_auth = (auth: RouteAuth): boolean =>
	auth.credential_types?.includes('daemon_token') ?? false;

/**
 * True iff the route requires an account and has no role gate and no
 * credential-type gate. A route with `auth.required_scope` counts, though it
 * refuses scope-narrowed api tokens.
 */
export const is_plain_authenticated_auth = (auth: RouteAuth): boolean =>
	auth.account === 'required' && !is_role_auth(auth) && !is_credential_gated_auth(auth);

/**
 * Check an auth shape against invariants 1, 3, 4, 5, and 6 of `RouteAuth`, as
 * registration does for every spec.
 *
 * @param auth - the route or action's auth shape
 * @param context - what the thrown message leads with (a route key, an RPC method)
 * @throws Error naming every invariant the shape breaks
 */
export const assert_route_auth_invariants = (auth: RouteAuth, context: string): void => {
	const violations = route_auth_invariant_violations(auth);
	if (violations.length === 0) return;
	throw new Error(
		`${context}: ${violations.map((v) => v.message).join('; ')} (registry-time invariants)`
	);
};

// --- Registry-time invariant 2 ---

/**
 * Whether a schema's `acting` field is the exported `ActingActor` itself. The
 * match is by reference, so a consumer's unrelated `acting` field, or a copy of
 * the schema, answers `false`.
 *
 * The schema is read by `get_schema_entries`, which sees through its wrappers
 * (`optional`, `nullable`, the defaults) and a `pipe` to the schema it starts
 * with. One that isn't an object under them (a void input, say) answers
 * `false`.
 */
export const input_schema_declares_acting = (schema: AnySchema): boolean =>
	get_schema_entries(schema)?.acting === ActingActor;

/** The schemas of a spec that may declare `acting`. An action has no `query`. */
export interface ActingSlots {
	input: AnySchema;
	query?: AnySchema;
}

/**
 * Check invariant 2 of `RouteAuth`, as registration does for every spec:
 * `auth.actor` isn't `'none'` exactly when one of the slots declares `acting`
 * (`input_schema_declares_acting`).
 *
 * @param auth - the route or action's auth shape
 * @param slots - the spec's schemas, without `query` for an action, so the thrown message doesn't name one
 * @param context - what the thrown message leads with (a route key, an RPC method)
 * @throws Error when only one side holds
 */
export const assert_route_auth_acting_biconditional = (
	auth: RouteAuth,
	slots: ActingSlots,
	context: string
): void => {
	const wants_actor = needs_actor(auth);
	const declares_acting =
		input_schema_declares_acting(slots.input) ||
		(slots.query !== undefined && input_schema_declares_acting(slots.query));
	if (wants_actor === declares_acting) return;
	const slot_phrase = slots.query !== undefined ? 'input or query schema' : 'input schema';
	if (wants_actor) {
		throw new Error(
			`${context}: auth.actor === '${auth.actor}' requires the ${
				slot_phrase
			} to declare 'acting?: ActingActor' (registry-time invariant 2)`
		);
	}
	throw new Error(
		`${context}: ${
			slot_phrase
		} declares 'acting?: ActingActor' but auth.actor === 'none' (registry-time invariant 2)`
	);
};
