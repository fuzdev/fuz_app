/**
 * Credential types — how a request was authenticated.
 *
 * `BuiltinCredentialType` is the closed set the auth middleware authenticates
 * through: `session`, `api_token`, and `daemon_token`. A role names the ones meant
 * to exercise it in `RoleSpec.required_credential_types`, which restricts nothing:
 * routes and actions gate with their own `auth.credential_types`.
 *
 * @module
 */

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
