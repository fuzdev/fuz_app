/**
 * Credential types — how a request was authenticated.
 *
 * `BuiltinCredentialType` is the closed set the auth middleware authenticates
 * through: `session`, `api_token`, and `daemon_token`. A consumer can register more
 * names with `create_credential_type_registry`, for `create_role_registry` to check
 * each `RoleSpec.required_credential_types` against. Registering a name gives no way
 * to authenticate with it, and the roles' field is informative: routes and actions
 * gate with their own `auth.credential_types`.
 *
 * @module
 */

import { format_issue, parse, type Infer } from '@fuzdev/fuz_schema/schema.ts';

import { create_name_schema } from './name_schema.ts';

/** A credential-type name, on the shared name grammar (`auth/name_schema.ts`). */
export const CredentialTypeName = create_name_schema('Credential-type');
export type CredentialTypeName = Infer<typeof CredentialTypeName>;

// Builtin credential types — provided by fuz_app, always available.

/** The signed session cookie. */
export const CREDENTIAL_TYPE_SESSION = 'session';

/** An API token, sent as `Authorization: Bearer`. */
export const CREDENTIAL_TYPE_API_TOKEN = 'api_token';

/** The daemon token, sent as `X-Daemon-Token`: filesystem proof for the keeper account. */
export const CREDENTIAL_TYPE_DAEMON_TOKEN = 'daemon_token';

export const BUILTIN_CREDENTIAL_TYPES = [
	CREDENTIAL_TYPE_SESSION,
	CREDENTIAL_TYPE_API_TOKEN,
	CREDENTIAL_TYPE_DAEMON_TOKEN
] as const;

/** A credential type the auth middleware can authenticate a request through. */
export type BuiltinCredentialType = (typeof BUILTIN_CREDENTIAL_TYPES)[number];

/** Metadata of a credential type. fuz_app reads only the names, never `description`. */
export interface CredentialTypeMeta {
	description?: string;
}

export const builtin_credential_type_meta: ReadonlyMap<string, CredentialTypeMeta> = new Map([
	[
		CREDENTIAL_TYPE_SESSION,
		{ description: 'Cookie-based session credential, signed and validated server-side.' }
	],
	[
		CREDENTIAL_TYPE_API_TOKEN,
		{ description: 'HTTP Authorization: Bearer API token credential, hashed at rest.' }
	],
	[
		CREDENTIAL_TYPE_DAEMON_TOKEN,
		{ description: 'Filesystem-proof daemon-token credential, scoped to the keeper account.' }
	]
]);

export interface CredentialTypeRegistry {
	/** Every registered type by name, the builtins first. */
	credential_types: ReadonlyMap<string, CredentialTypeMeta>;
}

/**
 * Create a credential-type registry of the builtins plus the consumer's own.
 *
 * Pass it as `create_role_registry`'s `credential_types` option, which then throws on
 * a role whose `required_credential_types` names a type that isn't registered.
 * Without the option those names aren't checked.
 *
 * @param consumer_types - metadata by name, `{}` for a type with none
 * @throws Error if a name is off the `CredentialTypeName` grammar or is a builtin's
 *
 * @example
 * ```ts
 * // builtins only
 * const credential_types = create_credential_type_registry();
 *
 * // with consumer types
 * const extended = create_credential_type_registry({
 *   sso_assertion: {description: 'OIDC SSO assertion bound to an IdP-asserted account.'},
 * });
 * ```
 */
export const create_credential_type_registry = (
	consumer_types: Record<string, CredentialTypeMeta> = {}
): CredentialTypeRegistry => {
	const consumer_names = Object.keys(consumer_types);

	const seen: Set<string> = new Set();
	for (const name of consumer_names) {
		const parsed = parse(CredentialTypeName, name);
		if (!parsed.ok) {
			throw new Error(`Invalid credential-type name "${name}": ${format_issue(parsed.issues[0]!)}`);
		}
		if (builtin_credential_type_meta.has(name)) {
			throw new Error(`Consumer credential-type "${name}" collides with builtin credential-type`);
		}
		if (seen.has(name)) {
			throw new Error(`Duplicate credential-type name "${name}"`);
		}
		seen.add(name);
	}

	const credential_types: Map<string, CredentialTypeMeta> = new Map(builtin_credential_type_meta);
	for (const name of consumer_names) {
		credential_types.set(name, consumer_types[name]!);
	}

	return { credential_types };
};
