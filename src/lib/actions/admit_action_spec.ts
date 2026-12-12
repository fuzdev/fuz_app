/**
 * The credential gate of the realtime verbs that admit — `room_join`,
 * `room_watch`, `presence_watch`, and `presence_hold` — shared by
 * `actions/room_action_specs.ts` and `actions/presence_action_specs.ts`.
 *
 * Those specs declare `auth.credential_types: ['session']`, so a consumer
 * importing and registering them gets the session-only gate without restating
 * it: a seat or watch hears a room or set live, and a hold shows the actor in
 * a set, so a leaked API token reaches none of them by default (a token can
 * still open the socket; the dispatcher then answers its join, watch, or hold
 * `credential_type_required`, before any reserve). `to_admit_action_spec` is
 * the one place a consumer widens or changes it. Twin of the Rust
 * `RoomSpecSetOptions::admit_credentials` and
 * `PresenceSpecSetOptions::admit_credentials`, which default to
 * `CredentialGate::SESSION_ONLY`.
 *
 * @module
 */

import type { BuiltinCredentialType } from '../auth/credential_type_schema.ts';
import type { RequestResponseActionSpec } from './action_spec.ts';

/**
 * Options naming the credential types the realtime verbs that admit take — for
 * `to_room_action_specs`, `to_presence_action_specs`, `create_room_actions`,
 * and `create_presence_actions`.
 */
export interface AdmitActionSpecsOptions {
	/**
	 * Omitted, the specs' own `['session']`; `null` widens them to any
	 * credential; a list names the types. The verbs that end what the
	 * connection's own join, watch, or hold granted (leave, send, state set,
	 * unwatch, release) take any credential either way.
	 */
	readonly admit_credential_types?: ReadonlyArray<BuiltinCredentialType> | null;
}

/**
 * `spec`, a verb that admits, taking `admit_credential_types`.
 *
 * @param spec - the spec to gate, declaring `['session']`
 * @param admit_credential_types - omitted for the spec as declared, `null` for
 *   any credential, or the types it takes
 * @returns `spec` itself when omitted, else a copy with its
 *   `auth.credential_types` set, or dropped for `null`
 * @throws Error when `admit_credential_types` is empty: an empty allowlist
 *   would admit any credential, so it's refused as the Rust
 *   `CredentialGate::Only` refuses an empty one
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
