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

import type { Infer } from '@fuzdev/fuz_schema/schema.ts';

import { create_name_schema } from './name_schema.ts';

/**
 * Valid grant-path name strings: the shared name grammar
 * (`auth/name_schema.ts`), runs of lowercase letters joined by single
 * underscores, at most `NAME_LENGTH_MAX` characters.
 */
export const GrantPathName = create_name_schema('Grant-path');
export type GrantPathName = Infer<typeof GrantPathName>;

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

/** Per-grant-path metadata, for a consumer's own UI: fuz_app displays none of it. */
export interface GrantPathMeta {
	description?: string;
}

/** Each grant path's metadata, by name. */
export const builtin_grant_path_meta: ReadonlyMap<string, GrantPathMeta> = new Map([
	[
		GRANT_PATH_ADMIN,
		{
			description:
				'Admin-mediated grant — admin offers via `role_grant_offer_create` or direct grant.'
		}
	],
	[
		GRANT_PATH_SELF_SERVICE,
		{
			description:
				'Self-service grant — caller toggles their own role_grant via `self_service_role_set`.'
		}
	],
	[
		GRANT_PATH_SYSTEM,
		{ description: 'System-mediated grant — signup, automation, or internal service flows.' }
	],
	[
		GRANT_PATH_BOOTSTRAP,
		{ description: 'Bootstrap grant — one-shot flow during the keep’s first-run bootstrap.' }
	]
]);
