/**
 * Auth guard resolver for the route spec system.
 *
 * Maps a `RouteAuth` to the two-phase guards `apply_route_specs` runs on a
 * route:
 *
 * - `pre_authorization` runs before the authorization phase, and holds every
 *   gate that reads only what the auth middleware already set: presence, the
 *   credential type, the token scope. All three run before the body is parsed, so
 *   a caller they refuse learns nothing of the input shape, and before the
 *   authorization phase, so a wrong channel costs no actor resolution.
 * - `post_authorization` runs after the authorization phase has populated
 *   `RequestContext`, and holds the one gate that needs it, the role check.
 *
 * The resulting order (credential presence, credential type, scope, role) is
 * the one actions are checked in too. A caller that fails both a credential gate
 * and the scope gate therefore gets the coarser refusal ("this channel may never
 * call me") rather than the finer one ("your token is scoped").
 *
 * @module
 */

import {
	confirm_role_grants_active,
	require_auth,
	require_credential_types,
	require_role,
	require_token_scope,
	type RequestContext
} from './request_context.ts';
import { is_public_auth, needs_actor } from '../http/auth_shape.ts';
import type { Db } from '../db/db.ts';
import type { AuthGuardResolver } from '../http/route_spec.ts';

/**
 * Standard auth guard resolver for fuz_app.
 *
 * Emits, in the order they run:
 *
 * - `account === 'required'` or `actor === 'required'` → pre-authorization `require_auth`
 * - `credential_types?.length` → pre-authorization `require_credential_types(types)`
 * - `required_scope` → pre-authorization `require_token_scope(capability)`
 * - `roles?.length` → post-authorization `require_role(roles)` (multi-role any-of)
 * - `actor !== 'none'` → `before_commit`, which is `confirm_role_grants_active`:
 *   it locks the request's role snapshot and refuses 403 `role_revoked` when a
 *   grant in it no longer stands (`AuthGuards.before_commit` says when it runs)
 *
 * @throws Error if `auth.required_scope` is not a `surface:<name>` string
 *   (`require_token_scope`). `RouteAuth` types it as a plain string, so this is
 *   where the value is checked. Only the shape is checked: a consumer names its
 *   own surface.
 * @throws Error if `auth.required_scope` sits on an unrestricted route
 *   (`account: 'none'`, `actor: 'none'`), where the same holder gets in by
 *   dropping the credential. Extends invariant 4 of `RouteAuth`, which
 *   `assert_route_auth_invariants` checks for roles and credential types.
 */
export const fuz_auth_guard_resolver: AuthGuardResolver = (auth) => {
	const pre_authorization = [];
	const post_authorization = [];

	if (auth.account === 'required' || auth.actor === 'required') {
		pre_authorization.push(require_auth);
	}
	if (auth.credential_types?.length) {
		pre_authorization.push(require_credential_types(auth.credential_types));
	}
	if (auth.required_scope !== undefined) {
		if (is_public_auth(auth)) {
			throw new Error(
				`auth.required_scope "${auth.required_scope}" on an unrestricted route (account: 'none', actor: 'none') — the same holder reaches it by dropping the credential, so the guard would enforce nothing. Gate the route on a credential, or drop the field.`
			);
		}
		pre_authorization.push(require_token_scope(auth.required_scope));
	}
	if (auth.roles?.length) {
		post_authorization.push(require_role(auth.roles));
	}

	// a route that resolves an acting actor carries a role snapshot, reconfirmed
	// before its commit; an account-grain or public route has none
	const before_commit = needs_actor(auth) ? confirm_role_snapshot : null;

	return { pre_authorization, post_authorization, before_commit };
};

const confirm_role_snapshot = (db: Db, ctx: RequestContext | null): Promise<void> =>
	confirm_role_grants_active({ db }, ctx);
