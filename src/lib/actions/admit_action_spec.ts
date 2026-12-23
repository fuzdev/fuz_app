/**
 * The credential gate of the realtime verbs that admit: `room_join`,
 * `room_watch`, `presence_watch`, and `presence_hold`.
 *
 * Their specs declare `auth.credential_types: ['session']`. A seat or watch
 * hears a room or set live, and a hold shows the actor in a set, so a leaked API
 * token reaches none of them by default. A token with full scope can still open
 * the socket. The dispatcher then answers its join, watch, or hold
 * `credential_type_required`, before any reserve. `to_admit_action_spec` is the
 * one place a consumer changes the gate.
 *
 * Twin of the Rust `RoomSpecSetOptions::admit_credentials` and
 * `PresenceSpecSetOptions::admit_credentials`, which default to
 * `CredentialGate::SESSION_ONLY`.
 *
 * @module
 */

import type { BuiltinCredentialType } from '../auth/credential_type_schema.ts';
import type { RequestResponseActionSpec } from './action_spec.ts';

export interface AdmitActionSpecsOptions {
	/**
	 * The credential types that `room_join`, `room_watch`, `presence_watch`, and
	 * `presence_hold` take. Omitted, a session only. `null` takes any credential.
	 * The verbs that act on what those granted (leave, send, state set, unwatch,
	 * release) take any credential either way.
	 */
	readonly admit_credential_types?: ReadonlyArray<BuiltinCredentialType> | null;
}

/**
 * `spec` taking the credential types in `admit_credential_types`. Omitted, it is
 * `spec` itself. `null` gives a copy that takes any credential.
 *
 * @throws Error when `admit_credential_types` is empty, since the dispatcher reads an empty list as no gate
 */
export const to_admit_action_spec = <T extends RequestResponseActionSpec>(
	spec: T,
	admit_credential_types?: ReadonlyArray<BuiltinCredentialType> | null
): T => {
	if (admit_credential_types === undefined) return spec;
	if (admit_credential_types === null) {
		const { credential_types: _any, ...auth } = spec.auth;
		return { ...spec, auth };
	}
	if (admit_credential_types.length === 0) {
		throw new Error('admit_credential_types is empty: name the types, or null for any credential');
	}
	return { ...spec, auth: { ...spec.auth, credential_types: admit_credential_types } };
};
