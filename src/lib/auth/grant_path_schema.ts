/**
 * Grant-path registry: the surfaces through which a role can be granted to an
 * actor, which `RoleSpec.grant_paths` lists for each role.
 *
 * Two builtins gate something:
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
 * The registry is open: a consumer can declare more, such as `invite_only`. Like
 * `system`, one of those gates nothing until the consumer's own code reads it.
 *
 * @module
 */

import { format_issue, parse, type Infer } from '@fuzdev/fuz_schema/schema.ts';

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

/**
 * Builtin grant-path metadata. Not overridable by consumers.
 *
 * Every `create_grant_path_registry` call copies it, so mutating it would change
 * the registries built afterward. Only the `ReadonlyMap` type prevents that:
 * `Object.freeze` doesn't stop a `Map`'s `set`.
 */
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

export interface GrantPathRegistry {
	/**
	 * Every registered grant path's metadata by name, builtins included.
	 * `create_role_registry` checks each `RoleSpec.grant_paths` entry against it.
	 */
	grant_paths: ReadonlyMap<string, GrantPathMeta>;
}

/**
 * Create a grant-path registry from the builtin set plus optional
 * consumer-declared additions.
 *
 * Pass the result as `create_role_registry`'s `grant_paths` option, which then
 * refuses a role that lists an unregistered path.
 *
 * @throws Error if any `consumer_paths` key fails `GrantPathName` (its grammar or its length cap) or collides with a builtin name
 *
 * @example
 * ```ts
 * const {grant_paths} = create_grant_path_registry({
 *   invite_only: {description: 'Granted by claiming a consumer-issued invite.'},
 * });
 * ```
 */
export const create_grant_path_registry = (
	consumer_paths: Record<string, GrantPathMeta> = {}
): GrantPathRegistry => {
	const consumer_names = Object.keys(consumer_paths);

	const seen: Set<string> = new Set();
	for (const name of consumer_names) {
		const parsed = parse(GrantPathName, name);
		if (!parsed.ok) {
			throw new Error(`Invalid grant-path name "${name}": ${format_issue(parsed.issues[0]!)}`);
		}
		if (builtin_grant_path_meta.has(name)) {
			throw new Error(`Consumer grant-path "${name}" collides with builtin grant-path`);
		}
		if (seen.has(name)) {
			throw new Error(`Duplicate grant-path name "${name}"`);
		}
		seen.add(name);
	}

	const grant_paths: Map<string, GrantPathMeta> = new Map(builtin_grant_path_meta);
	for (const name of consumer_names) {
		grant_paths.set(name, consumer_paths[name]!);
	}

	return { grant_paths };
};
