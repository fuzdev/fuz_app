/**
 * Role system — builtin roles, role specs, and the extensible role registry.
 *
 * A `RoleSpec` says what a role is: its name, the scope kinds it applies at, the
 * paths that can grant it, and the credential types meant to exercise it.
 * `create_role_registry` merges the builtins with a consumer's specs and checks
 * them at construction, so a misconfiguration fails at server startup, not at
 * the first call.
 *
 * @module
 */

import { format_issue, parse, type Infer } from '@fuzdev/fuz_schema/schema.ts';

import {
	CREDENTIAL_TYPE_DAEMON_TOKEN,
	type CredentialTypeRegistry
} from './credential_type_schema.ts';
import {
	GRANT_PATH_ADMIN,
	GRANT_PATH_BOOTSTRAP,
	type GrantPathRegistry
} from './grant_path_schema.ts';
import {
	create_name_schema,
	format_name_length_message,
	format_name_pattern_message
} from './name_schema.ts';
import type { ScopeKindMeta, ScopeKindRegistry } from './scope_kind_schema.ts';

/** The message of a role name longer than `NAME_LENGTH_MAX`. */
export const ROLE_NAME_LENGTH_MESSAGE = format_name_length_message('Role');

/** The message of a role name off `NAME_REGEX`. */
export const ROLE_NAME_PATTERN_MESSAGE = format_name_pattern_message('Role');

/**
 * Valid role name: the shared name grammar (`auth/name_schema.ts`), lowercase
 * letters and underscores, no leading, trailing or consecutive underscores, at
 * most `NAME_LENGTH_MAX` characters. A string it refuses gets
 * `ROLE_NAME_LENGTH_MESSAGE` or `ROLE_NAME_PATTERN_MESSAGE`; a value that is no
 * string, fuz_schema's message.
 */
export const RoleName = create_name_schema('Role');
export type RoleName = Infer<typeof RoleName>;

// Builtin roles — provided by fuz_app, always available.

/**
 * System-level role. Controls the keep. The role alone doesn't require a daemon
 * token: a keeper route or action declares that in its `auth.credential_types`.
 */
export const ROLE_KEEPER = 'keeper';

/** App-level administrative role. Granted at bootstrap, then through the admin grant path. */
export const ROLE_ADMIN = 'admin';

/** The builtin role names as a const tuple. */
export const BUILTIN_ROLES = [ROLE_KEEPER, ROLE_ADMIN] as const;

/** A builtin role name, `keeper` or `admin`. */
export type BuiltinRole = (typeof BUILTIN_ROLES)[number];

/**
 * Whether `name` is a builtin role (`keeper` / `admin`).
 *
 * Builtin roles are **global-only**: no grant path binds one to a scope
 * (`role_grant_assign`, `role_grant_offer_create`, and
 * `role_grant_offer_accept` refuse it), and every gate that asks for one checks
 * the global grant, so a scoped builtin row passes none of them.
 */
export const is_builtin_role = (name: string): name is BuiltinRole =>
	name === ROLE_KEEPER || name === ROLE_ADMIN;

/**
 * Configuration for a role, passed to `create_role_registry`. The builtins'
 * are `builtin_role_specs`.
 */
export interface RoleSpec {
	/** Unique role name. Must match `RoleName` — the name grammar and its length cap; collisions with builtins throw. */
	name: string;
	/** The role's intent, for a consumer's own UI: fuz_app displays none of it. */
	description?: string;
	/**
	 * Credential types meant to exercise this role. Informative only: no
	 * middleware or dispatcher reads it, so a non-empty list restricts nothing. A
	 * route or action gates credentials with its own `auth.credential_types` (the
	 * keeper verbs declare `['daemon_token']` there). Each entry is checked at
	 * construction when `create_role_registry` is passed a `credential_types`
	 * registry.
	 */
	required_credential_types?: ReadonlyArray<string>;
	/**
	 * Scope kinds at which this role's role_grants may be granted, besides
	 * the global scope. Empty or omitted, the role is global-only. Each entry must
	 * be registered in the `scope_kinds` registry passed to `create_role_registry`.
	 *
	 * Enforced by the grant verbs (`grant_scope_kind_applies`):
	 * `role_grant_offer_create` and `role_grant_assign` refuse a kind the role
	 * doesn't list as `role_grant_scope_kind_not_applicable`, and an accept refuses a
	 * pending offer of one as `role_grant_offer_not_authorized`. Twin of the Rust
	 * `RoleSpec::applicable_scope_kinds`.
	 */
	applicable_scope_kinds?: ReadonlyArray<string>;
	/**
	 * Grant paths through which this role can be granted. Each entry is checked at
	 * construction when `create_role_registry` is passed a `grant_paths` registry.
	 * Two of them gate something:
	 *
	 * - `'admin'`: `role_grant_offer_create`, `role_grant_assign`, and
	 *   `role_grant_revoke` refuse a role without it.
	 * - `'self_service'`: the roles with it are the ones `self_service_role_set`
	 *   toggles, unless `SelfServiceRoleActionsOptions.eligible_roles` replaces that
	 *   default.
	 */
	grant_paths?: ReadonlyArray<string>;
	/**
	 * The role this one is revoked with: when an admin's `role_grant_revoke`
	 * ends an actor's **global** grant of that role, the same transaction
	 * revokes every grant of this role the actor holds, at any scope — each
	 * audited as its own `role_grant_revoke` with the anchor grant as
	 * `cause_id` and `reason` `role_grant_revoked_with`
	 * (`ROLE_GRANT_REVOKED_WITH_REASON`), and the revokee told of each.
	 *
	 * Fires on the admin verb only: a self-service disable of the anchor, a
	 * scoped anchor grant's revoke, and a consumer's direct
	 * `query_revoke_role_grant` cascade nothing. The anchor must be a
	 * registered role other than this one, and must not itself declare
	 * `revoked_with` (no chains) — `create_role_registry` throws otherwise.
	 */
	revoked_with?: string;
}

/**
 * The `revoked_reason`, audit `reason` and notification `reason` of a grant
 * revoked because its role's `RoleSpec.revoked_with` anchor was revoked.
 */
export const ROLE_GRANT_REVOKED_WITH_REASON = 'role_grant_revoked_with';

/**
 * The `revoked_reason` and audit `reason` of a grant a scope teardown revoked
 * because its scope was destroyed — `cell_delete` of a cell-backed scope
 * (`cell_kind_is_scope`). Also the `reason` of the teardown's offer supersede
 * rows. Twin of the Rust `ROLE_GRANT_SCOPE_DESTROYED_REASON`.
 */
export const ROLE_GRANT_SCOPE_DESTROYED_REASON = 'scope_destroyed';

/**
 * Builtin role specs, keyed by role name. A consumer can't override one:
 * `create_role_registry` throws on a builtin's name.
 */
export const builtin_role_specs: ReadonlyMap<string, RoleSpec> = new Map<string, RoleSpec>([
	[
		ROLE_KEEPER,
		{
			name: ROLE_KEEPER,
			description:
				'System-level role; controls the keep. Requires the daemon-token credential and lands via the bootstrap grant path.',
			required_credential_types: [CREDENTIAL_TYPE_DAEMON_TOKEN],
			applicable_scope_kinds: [],
			grant_paths: [GRANT_PATH_BOOTSTRAP]
		}
	],
	[
		ROLE_ADMIN,
		{
			name: ROLE_ADMIN,
			description:
				'App-level administrative role. Web-grantable through the admin path; manages users and content.',
			required_credential_types: [],
			applicable_scope_kinds: [],
			grant_paths: [GRANT_PATH_ADMIN]
		}
	]
]);

/** The registries `create_role_registry` checks `RoleSpec` entries against. */
export interface CreateRoleRegistryOptions {
	/** Pass `create_credential_type_registry()` to validate `RoleSpec.required_credential_types` entries. */
	credential_types?: CredentialTypeRegistry;
	/**
	 * The scope kinds the roles apply at (`create_scope_kind_registry()`).
	 * Every `RoleSpec.applicable_scope_kinds` entry must be registered here,
	 * and the registry carries it to the grant verbs as
	 * `RoleRegistry.scope_kinds`. Required when any role lists a scope kind;
	 * omitted, every role is global-only.
	 */
	scope_kinds?: ScopeKindRegistry;
	/** Pass `create_grant_path_registry()` to validate `RoleSpec.grant_paths` entries. */
	grant_paths?: GrantPathRegistry;
}

/** The result of `create_role_registry` — the spec map for all roles, and the scope kinds they apply at. */
export interface RoleRegistry {
	/** Specs for every role (builtins + app-defined). Keyed by role name. */
	role_specs: ReadonlyMap<string, RoleSpec>;
	/**
	 * Every registered scope kind and its `exists` resolver — the
	 * `scope_kinds` option's map, empty when none was passed. What the grant
	 * verbs check a scoped grant or offer against (`auth/grant_scope.ts`).
	 */
	scope_kinds: ReadonlyMap<string, ScopeKindMeta>;
}

/** The role registry of the builtin roles alone, with no scope kinds — what a factory falls back to when no `roles` is supplied. */
export const builtin_role_registry: RoleRegistry = {
	role_specs: builtin_role_specs,
	scope_kinds: new Map()
};

const validate_registry_membership = (
	role_name: string,
	field: 'required_credential_types' | 'applicable_scope_kinds' | 'grant_paths',
	values: ReadonlyArray<string> | undefined,
	registry: ReadonlyMap<string, unknown> | null
): void => {
	if (!registry || !values) return;
	for (const value of values) {
		if (!registry.has(value)) {
			throw new Error(
				`Role "${role_name}" declares ${field}="${value}" which is not a registered ${field.replace(
					/s$/,
					''
				)}`
			);
		}
	}
};

/**
 * Create the role registry: the builtin roles first, then the app-defined ones.
 * Call once at server init, and pass the result as the `roles` option of the
 * action factories.
 *
 * @throws Error on a name that fails `RoleName`, repeats, or is a builtin's; on a credential type, scope kind, or grant path missing from the registry passed for it; on a scope kind when `options.scope_kinds` is omitted; or on a `revoked_with` that breaks its rules (`RoleSpec.revoked_with`)
 *
 * @example
 * ```ts
 * const credential_types = create_credential_type_registry();
 * const scope_kinds = create_scope_kind_registry({
 *   classroom: {
 *     description: 'A classroom — teacher and student role_grants scope here.',
 *     exists: (deps, scope_id) => query_classroom_exists(deps, scope_id),
 *   },
 * });
 * const grant_paths = create_grant_path_registry();
 *
 * const roles = create_role_registry(
 *   [
 *     {
 *       name: 'teacher',
 *       description: 'Educator role. Web-grantable; applies at classroom scope.',
 *       grant_paths: ['admin'],
 *       applicable_scope_kinds: ['classroom'],
 *     },
 *   ],
 *   {credential_types, scope_kinds, grant_paths},
 * );
 * ```
 */
export const create_role_registry = (
	consumer_roles: ReadonlyArray<RoleSpec>,
	options: CreateRoleRegistryOptions = {}
): RoleRegistry => {
	const credential_types_registry = options.credential_types?.credential_types ?? null;
	const scope_kinds_registry = options.scope_kinds?.scope_kinds ?? null;
	const grant_paths_registry = options.grant_paths?.grant_paths ?? null;

	const seen: Set<string> = new Set();
	for (const spec of consumer_roles) {
		const parsed = parse(RoleName, spec.name);
		if (!parsed.ok) {
			throw new Error(`Invalid role name "${spec.name}": ${format_issue(parsed.issues[0]!)}`);
		}
		if (builtin_role_specs.has(spec.name)) {
			throw new Error(`App role "${spec.name}" collides with builtin role`);
		}
		if (seen.has(spec.name)) {
			throw new Error(`Duplicate role name "${spec.name}"`);
		}
		seen.add(spec.name);

		validate_registry_membership(
			spec.name,
			'required_credential_types',
			spec.required_credential_types,
			credential_types_registry
		);
		if (spec.applicable_scope_kinds?.length && !scope_kinds_registry) {
			throw new Error(
				`Role "${spec.name}" declares applicable_scope_kinds but no scope_kinds registry was passed`
			);
		}
		validate_registry_membership(
			spec.name,
			'applicable_scope_kinds',
			spec.applicable_scope_kinds,
			scope_kinds_registry
		);
		validate_registry_membership(spec.name, 'grant_paths', spec.grant_paths, grant_paths_registry);
	}

	const role_specs: Map<string, RoleSpec> = new Map(builtin_role_specs);
	for (const spec of consumer_roles) {
		role_specs.set(spec.name, spec);
	}

	for (const spec of consumer_roles) {
		const anchor = spec.revoked_with;
		if (anchor === undefined) continue;
		if (anchor === spec.name) {
			throw new Error(`role "${spec.name}" is revoked with itself`);
		}
		const anchor_spec = role_specs.get(anchor);
		if (!anchor_spec) {
			throw new Error(`role "${spec.name}" is revoked with unregistered role "${anchor}"`);
		}
		if (anchor_spec.revoked_with !== undefined) {
			throw new Error(
				`role "${spec.name}" is revoked with "${anchor}", which is itself revoked with another role`
			);
		}
	}

	return { role_specs, scope_kinds: scope_kinds_registry ?? new Map() };
};

/**
 * The roles that declare `anchor` as their `RoleSpec.revoked_with`, in registry
 * order — what an admin's revoke of a global `anchor` grant revokes with it.
 */
export const list_roles_revoked_with = (
	role_specs: ReadonlyMap<string, RoleSpec>,
	anchor: string
): Array<string> => {
	const out: Array<string> = [];
	for (const [name, spec] of role_specs) {
		if (spec.revoked_with === anchor) out.push(name);
	}
	return out;
};

/** Whether `role`'s `grant_paths` includes `grant_path`. `false` for an unknown role. */
export const role_has_grant_path = (
	role_specs: ReadonlyMap<string, RoleSpec>,
	role: string,
	grant_path: string
): boolean => {
	const spec = role_specs.get(role);
	return !!spec?.grant_paths?.includes(grant_path);
};

/** The roles whose `grant_paths` includes `grant_path`, in registry order. */
export const list_roles_with_grant_path = (
	role_specs: ReadonlyMap<string, RoleSpec>,
	grant_path: string
): Array<string> => {
	const out: Array<string> = [];
	for (const [name, spec] of role_specs) {
		if (spec.grant_paths?.includes(grant_path)) out.push(name);
	}
	return out;
};
