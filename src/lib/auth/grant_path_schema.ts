/**
 * Grant paths: the surfaces through which a role can be granted to an actor,
 * which `RoleSpec.grant_paths` lists for each role. `BuiltinGrantPath` is the
 * closed set.
 *
 * Two of them gate something:
 *
 * - `admin` — `role_grant_offer_create`, `role_grant_assign`, and
 *   `role_grant_revoke` refuse a role without it.
 * - `self_service` — a role with it is eligible for `self_service_role_set`,
 *   unless the `eligible_roles` option replaces that default.
 *
 * The other two record where a role comes from, and gate nothing:
 *
 * - `system` — granted by server code, such as automation.
 * - `bootstrap` — granted by the one-time bootstrap flow.
 *
 * @module
 */

/** Admin-mediated grant — `role_grant_offer_create` and `role_grant_assign`. */
export const GRANT_PATH_ADMIN = 'admin';

/** Self-service grant — caller toggles their own role_grant via `self_service_role_set`. */
export const GRANT_PATH_SELF_SERVICE = 'self_service';

/** System-mediated grant — signup hooks, automation, internal service flows. A label: it gates nothing. */
export const GRANT_PATH_SYSTEM = 'system';

/** Bootstrap grant — one-shot flow during the keep's first-run bootstrap. A label: it gates nothing. */
export const GRANT_PATH_BOOTSTRAP = 'bootstrap';

export const BUILTIN_GRANT_PATHS = [
	GRANT_PATH_ADMIN,
	GRANT_PATH_SELF_SERVICE,
	GRANT_PATH_SYSTEM,
	GRANT_PATH_BOOTSTRAP
] as const;

export type BuiltinGrantPath = (typeof BUILTIN_GRANT_PATHS)[number];
