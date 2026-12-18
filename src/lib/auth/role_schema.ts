/**
 * Role system — builtin roles, role specs, and extensible role registry factory.
 *
 * Defines the authorization policy vocabulary: which roles exist, their
 * required credential types, the scope kinds each role applies to, and
 * the grant paths through which each role can be granted. Each role
 * gets a structured `RoleSpec`; the factory `create_role_registry` merges
 * builtins with consumer-declared specs and validates every cross-axis
 * field against the corresponding open registries
 * (`create_credential_type_registry`, `create_scope_kind_registry`,
 * `create_grant_path_registry`) at construction time so misconfigurations
 * fire at server startup, not at first call.
 *
 * `RoleSpec` carries the four cross-axis fields that the dispatcher
 * branches on: credential type, scope kind, grant path, and the
 * role-name itself. v1 keeps the cross-axis fields informative-only
 * (registry-membership validation, no INSERT-time enforcement); v2 may
 * add `(role, scope_kind)` enforcement once the shape is clear from
 * real consumer usage.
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
	GRANT_PATH_SELF_SERVICE,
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
 * most `NAME_LENGTH_MAX` characters. A role string is caller-chosen text until
 * it passes the grammar, and the grant verbs record the role they refuse in a
 * failure audit row, so the grammar bounds its length too. A string it
 * refuses gets `ROLE_NAME_LENGTH_MESSAGE` or `ROLE_NAME_PATTERN_MESSAGE`; a
 * value that is no string, fuz_schema's message.
 */
export const RoleName = create_name_schema('Role');
export type RoleName = Infer<typeof RoleName>;

// Builtin roles — provided by fuz_app, always available.

/** System-level role. Requires daemon token (filesystem proof). Controls the keep. */
export const ROLE_KEEPER = 'keeper';

/** App-level administrative role. Granted via the admin path. */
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
 * `role_grant_offer_accept` refuse it), and every gate that reads one checks
 * the global grant, so a scoped builtin row confers nothing.
 *
 * @param name - the role name to check
 * @returns `true` for `keeper` or `admin`
 */
export const is_builtin_role = (name: string): name is BuiltinRole =>
	name === ROLE_KEEPER || name === ROLE_ADMIN;

/**
 * Configuration for a role.
 *
 * Each role declares the credential types its holders are meant to use, the
 * scope kinds it applies to, and the grant paths through which it can
 * be granted. Every cross-axis field is an open-registry string array —
 * `required_credential_types` against `create_credential_type_registry`,
 * `applicable_scope_kinds` against `create_scope_kind_registry`,
 * `grant_paths` against `create_grant_path_registry`. Pass the registry
 * results to `create_role_registry` and every entry is checked at
 * construction time.
 *
 * Empty arrays carry meaning:
 *
 * - `required_credential_types: []` — any authenticated credential type
 *   may exercise the role (the default for app-defined roles).
 * - `applicable_scope_kinds: []` — the role applies at the global scope
 *   only: the grant verbs refuse any `scope_kind` for it. This is the
 *   default for app-defined roles; consumers add scope kinds explicitly.
 * - `grant_paths: []` — the role has no grant path declared in this
 *   registry; it is unreachable through admin / self-service / system
 *   flows. Only useful for diagnostic snapshotting.
 *
 * Builtins (`keeper`, `admin`) ship preconfigured in
 * `builtin_role_specs`.
 */
export interface RoleSpec {
	/** Unique role name. Must match `RoleName` — the name grammar and its length cap; collisions with builtins throw. */
	name: string;
	/** Admin-UI-facing copy describing the role's intent. */
	description?: string;
	/**
	 * Credential types whose holders are meant to exercise this role.
	 * Informative only: each entry is checked at construction time against
	 * the `credential_types` registry passed to `create_role_registry`, but no
	 * middleware or dispatcher reads it per request — a route or action
	 * gates credentials with its own `auth.credential_types` (the keeper
	 * verbs declare `['daemon_token']` there). Empty array = any
	 * authenticated credential type.
	 */
	required_credential_types?: ReadonlyArray<string>;
	/**
	 * Scope kinds at which this role's role_grants may be granted, besides
	 * the global scope. Each entry must be registered in the `scope_kinds`
	 * registry passed to `create_role_registry`. Enforced by the grant verbs
	 * (`role_grant_offer_create`, `role_grant_assign`, and an offer's re-check
	 * at accept): a scoped grant or offer of a kind the role doesn't list is
	 * refused `role_grant_scope_kind_not_applicable`
	 * (`grant_scope_kind_applies`). Empty array = global only. Twin of the
	 * Rust `RoleSpec::applicable_scope_kinds`.
	 */
	applicable_scope_kinds?: ReadonlyArray<string>;
	/**
	 * Grant paths through which this role can be granted. Each entry is
	 * checked at construction time against the `grant_paths` registry
	 * passed to `create_role_registry`. Drives downstream defaults:
	 *
	 * - `admin_actions.grantable_roles` ⊇ {role : `'admin'` ∈ grant_paths}
	 * - `self_service_role_actions` default eligibility ⊇ {role : `'self_service'` ∈ grant_paths}
	 *
	 * Empty array = role is not granted via any registered path (only
	 * exists for diagnostic / future use).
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
	 * `query_revoke_role_grant` cascade nothing, and a grant of this role
	 * made without the anchor is never touched by it. The anchor must be a
	 * registered role other than this one, and must not itself declare
	 * `revoked_with` (no chains) — `create_role_registry` throws otherwise.
	 */
	revoked_with?: string;
	/**
	 * The authority a grant of this role confers over the scope it is granted
	 * at. `'moderator'` confers review authority over the cells under the root
	 * the grant names.
	 *
	 * A scope authority is meaningful only at a scope, so the role is
	 * scoped-only: the grant verbs refuse a global grant or offer of it
	 * `role_grant_scope_kind_not_applicable` (`grant_scope_kind_applies`), and
	 * `create_role_registry` throws unless the role lists at least one scope
	 * kind, every one cell-backed (`ScopeKindMeta.cell_kind`), and declares no
	 * `self_service` grant path (a self-service grant is global). Twin of the
	 * Rust `RoleSpec::scope_authority`.
	 */
	scope_authority?: 'moderator';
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
 * Builtin role specs, keyed by role name. Not overridable by consumers
 * — read once at startup by `create_role_registry` and the action
 * factories that fall back to builtins when no consumer `roles` is
 * supplied. `ReadonlyMap` encodes the contract; runtime mutation has
 * no effect on already-built role registries (the factory copies entries
 * into a fresh `Map`).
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

/** Optional registries to validate `RoleSpec` cross-axis fields against at construction time. */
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
	/**
	 * The roles declaring `scope_authority: 'moderator'`, in registry order —
	 * the roles whose active grant at a root makes its holder a moderator of
	 * the cells under it (`root_reviewer_sql` in `db/cell_access_sql.ts`, and the
	 * review queues' SQL arm). Twin of the Rust `RoleRegistry::moderator_roles`.
	 */
	moderator_roles: ReadonlyArray<string>;
}

/** The role registry of the builtin roles alone, with no scope kinds — what a factory falls back to when no `roles` is supplied. */
export const builtin_role_registry: RoleRegistry = {
	role_specs: builtin_role_specs,
	scope_kinds: new Map(),
	moderator_roles: []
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
 * Guard 8 of `create_role_registry`: a scope authority is held at a cell, so
 * its role must be grantable only at cell-backed kinds, and never globally.
 * Runs after the `applicable_scope_kinds` membership check, so every kind is
 * registered. Twin of the Rust `RoleRegistry::with_scope_kinds` checks.
 */
const validate_scope_authority = (
	spec: RoleSpec,
	scope_kinds_registry: ReadonlyMap<string, ScopeKindMeta> | null
): void => {
	if (!spec.applicable_scope_kinds?.length) {
		throw new Error(
			`role "${spec.name}" declares scope_authority but lists no applicable_scope_kinds`
		);
	}
	for (const kind of spec.applicable_scope_kinds) {
		if (scope_kinds_registry?.get(kind)?.cell_kind === undefined) {
			throw new Error(
				`role "${spec.name}" declares scope_authority at applicable_scope_kinds="${kind}", which is not a cell-backed scope kind`
			);
		}
	}
	if (spec.grant_paths?.includes(GRANT_PATH_SELF_SERVICE)) {
		throw new Error(
			`role "${spec.name}" declares scope_authority and the self_service grant path, whose grants are global`
		);
	}
};

/**
 * Create the role spec map that extends the builtins with app-defined
 * roles.
 *
 * Call once at server init. The `role_specs` map is read by the admin / self-service factories to derive
 * their default eligibility filters from `RoleSpec.grant_paths`, and by the
 * cell grant verbs to refuse an unregistered role principal.
 * `RoleSpec.required_credential_types` is validated here but enforced
 * nowhere — credential gating lives on each route's and action's
 * `auth.credential_types`.
 *
 * Construction-time guards (all fire on misconfiguration):
 *
 * 1. Every `consumer_roles[i].name` matches `RoleName` — the name grammar
 *    and its `NAME_LENGTH_MAX` length cap.
 * 2. No two consumer roles share a name.
 * 3. No consumer role collides with a builtin (`keeper` / `admin`).
 * 4. When `options.credential_types` is supplied, every entry in
 *    `required_credential_types` is registered in that map.
 * 5. Every entry in `applicable_scope_kinds` is registered in
 *    `options.scope_kinds` — so a role listing a kind needs the registry.
 *    (Builtins declare empty `applicable_scope_kinds`, so they pass.)
 * 6. When `options.grant_paths` is supplied, every entry in
 *    `grant_paths` is registered in that map. (Builtins use only
 *    `'admin'` and `'bootstrap'`, both of which are builtin grant
 *    paths, so they pass the default registry from
 *    `create_grant_path_registry()`.)
 * 7. A `revoked_with` names a registered role (a builtin included) other
 *    than the role itself, and that role declares no `revoked_with` of its
 *    own (no chains).
 * 8. A `scope_authority` role lists at least one scope kind, every one
 *    cell-backed (`ScopeKindMeta.cell_kind`), and declares no
 *    `self_service` grant path. (Builtins declare none, and a consumer role
 *    can't be a builtin by guard 3.)
 *
 * @param consumer_roles - app-defined role specs
 * @param options - optional registries for cross-axis validation
 * @returns `{role_specs, scope_kinds}` — the full spec map, and the scope kinds the grant verbs check against
 *
 * @throws Error if any `consumer_roles` entry fails any of the construction-time guards above
 *
 * @example
 * ```ts
 * // visiones — opt into all four registries for full construction-time validation
 * const credential_types = create_credential_type_registry();
 * const scope_kinds = create_scope_kind_registry({
 *   classroom: {
 *     description: 'A classroom — teacher and student role_grants scope here.',
 *     exists: (deps, scope_id) => query_classroom_exists(deps, scope_id),
 *   },
 * });
 * const grant_paths = create_grant_path_registry();
 *
 * const {role_specs} = create_role_registry(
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
		if (spec.scope_authority !== undefined) {
			validate_scope_authority(spec, scope_kinds_registry);
		}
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

	const moderator_roles: Array<string> = [];
	for (const [name, spec] of role_specs) {
		if (spec.scope_authority === 'moderator') moderator_roles.push(name);
	}

	return { role_specs, scope_kinds: scope_kinds_registry ?? new Map(), moderator_roles };
};

/**
 * The roles that declare `anchor` as their `RoleSpec.revoked_with` — what an
 * admin's revoke of a global `anchor` grant revokes with it.
 *
 * @param role_specs - the registry's spec map
 * @param anchor - the revoked grant's role
 * @returns the dependent role names, in registry order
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

/**
 * Predicate over a `RoleSpec` map: does the named role include the given
 * grant path? Returns `false` for unknown roles. Used by
 * `admin_actions.create_admin_actions` (path = `'admin'`) and
 * `self_service_role_actions.create_self_service_role_actions` (path =
 * `'self_service'`) to derive their default eligibility filters.
 */
export const role_has_grant_path = (
	role_specs: ReadonlyMap<string, RoleSpec>,
	role: string,
	grant_path: string
): boolean => {
	const spec = role_specs.get(role);
	return !!spec?.grant_paths?.includes(grant_path);
};

/** Filter helper: list every role whose `grant_paths` includes the given path. */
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
