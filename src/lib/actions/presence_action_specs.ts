/**
 * The presence verbs' wire: the `presence_*` request specs, the `presence_*`
 * notifications the registry fans out, their schemas, refusal reasons, and
 * bounds — the TS twin of the Rust spine's `fuz_actions::presence` specs and
 * `fuz_realtime::presence_registry` notification shapes.
 *
 * A presence set's watchers hear the set's publishes and who is present. A
 * set is a key (`PresenceSetId`) the consumer chooses and parses, holding
 * holds — an actor's place in the set on one connection, so an actor is
 * present while any of its tabs holds the set — and watches, the set's
 * audience. `actions/presence_registry.ts` holds the state and the fan-out;
 * `actions/presence_actions.ts` builds the handlers over it. Every verb takes
 * a batch (`{set_ids}`), is WebSocket-only, actor-required (`acting` selects
 * the actor on a multi-actor account), and without side effects (the registry
 * is memory). The consumer names the credential types the two that admit,
 * watch and hold, take (`to_presence_action_specs`, `PresenceActionSpecsOptions`,
 * required); the rest take any credential.
 *
 * Refusals carry `data.reason`, the `ERROR_PRESENCE_*` constants. A set the
 * caller may not watch or hold is absent from the answer, never refused.
 * Every `presence_joined` and `presence_left` carries the set's `seq`
 * (`actions/presence_registry.ts` says what it promises).
 *
 * @module
 */

import { meta } from '@fuzdev/fuz_schema/meta.ts';
import {
	array,
	min_value,
	number,
	object,
	one_of,
	pipe,
	safe_integer,
	void as fuz_void,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';

import { ActingActor, Uuid } from '../primitive_schemas.ts';
import type { BuiltinCredentialType } from '../auth/credential_type_schema.ts';
import type {} from '../id_access.ts';
import type {
	ActionSpecUnion,
	RemoteNotificationActionSpec,
	RequestResponseActionSpec
} from './action_spec.ts';
import type { Action } from './action_types.ts';
import { hub_key_schema } from './hub_key.ts';
import { ROOM_ID_MAX_LENGTH } from './room_action_specs.ts';

// -- Bounds -------------------------------------------------------------------

/**
 * The longest `PresenceSetId`, in characters (and bytes: the id is ASCII), the
 * same bound as a room id's. Twin of the Rust `PRESENCE_SET_ID_MAX_LENGTH`.
 */
export const PRESENCE_SET_ID_MAX_LENGTH = ROOM_ID_MAX_LENGTH;

/**
 * Default `PresenceRegistryOptions.max_present_per_set`: actors, not tabs, so
 * a large group fits.
 */
export const DEFAULT_PRESENCE_MAX_PRESENT_PER_SET = 512;

/** Default `PresenceRegistryOptions.max_watches_per_connection`. */
export const DEFAULT_PRESENCE_MAX_WATCHES_PER_CONNECTION = 256;

/** Default `PresenceRegistryOptions.max_holds_per_connection`. */
export const DEFAULT_PRESENCE_MAX_HOLDS_PER_CONNECTION = 256;

/** Default `PresenceActionsOptions.max_set_ids_per_request`. */
export const DEFAULT_PRESENCE_MAX_SET_IDS_PER_REQUEST = 256;

// -- Refusal reasons ------------------------------------------------------------

/** The batch would pass the connection's bound on watches. A `conflict`. */
export const ERROR_PRESENCE_WATCH_LIMIT = 'presence_watch_limit' as const;
/** The batch would pass the connection's bound on holds. A `conflict`. */
export const ERROR_PRESENCE_HOLD_LIMIT = 'presence_hold_limit' as const;
/** The batch names more set ids than the verbs take. An `invalid_params`. */
export const ERROR_PRESENCE_SET_IDS_TOO_MANY = 'presence_set_ids_too_many' as const;

// -- Schemas --------------------------------------------------------------------

/**
 * A presence set's key — an opaque string the consumer chooses and parses (a
 * group keyed by its id, say), bounded as a room id is: 1 to
 * `PRESENCE_SET_ID_MAX_LENGTH` printable ASCII characters. Twin of the Rust
 * `PresenceSetId::parse`.
 */
export const PresenceSetId = meta(hub_key_schema(PRESENCE_SET_ID_MAX_LENGTH), {
	description: `A presence set key: 1 to ${PRESENCE_SET_ID_MAX_LENGTH} printable ASCII characters, no spaces.`
});
export type PresenceSetId = Infer<typeof PresenceSetId>;

/**
 * A set's `seq`: the count of its `presence_joined` and `presence_left`,
 * starting again at zero when the set is deleted.
 */
export const PresenceSeq = pipe(number, safe_integer, min_value(0));
export type PresenceSeq = Infer<typeof PresenceSeq>;

/**
 * One actor present in a set, as watchers see it: the actor, never its holds,
 * so no one learns how many tabs it has.
 */
export const PresenceMember = object({ actor_id: Uuid });
export type PresenceMember = Infer<typeof PresenceMember>;

/**
 * The actors present in a set as of `seq`, in the order they became present —
 * what a watch answers, and what `PresenceRegistry.snapshot` reads.
 */
export const PresenceSnapshot = object({
	set_id: PresenceSetId,
	seq: PresenceSeq,
	members: array(PresenceMember)
});
export type PresenceSnapshot = Infer<typeof PresenceSnapshot>;

/**
 * Why the server ended a hold, as `presence_hold_lost` tells the hold's own
 * connection and no one else: an eviction's `removed`, `access_ended`, or
 * `closed` (its `EvictReason`, by name), or
 * `withdrawn` (the consumer took back a hold the actor chose,
 * `PresenceRegistry.withdraw`; nothing to hold again).
 */
export const PresenceHoldLostReason = one_of(['removed', 'access_ended', 'closed', 'withdrawn']);
export type PresenceHoldLostReason = Infer<typeof PresenceHoldLostReason>;

/**
 * Why the server ended a watch, as `presence_watch_ended` tells the watcher's
 * own connection: an eviction's reason (`EvictReason`), by name.
 */
export const PresenceWatchEndedReason = one_of(['removed', 'access_ended', 'closed']);
export type PresenceWatchEndedReason = Infer<typeof PresenceWatchEndedReason>;

// -- The verbs ------------------------------------------------------------------

/**
 * Input for `presence_watch` and `presence_hold`: the sets, which the
 * consumer's authorizer (`PresenceAuthorize`) checks.
 */
export const PresenceAdmitInput = object({
	set_ids: meta(array(PresenceSetId), { id_access: { kind: 'delegated' } }),
	acting: ActingActor
});
export type PresenceAdmitInput = Infer<typeof PresenceAdmitInput>;

/**
 * Input for `presence_unwatch` and `presence_release`, which act on the
 * connection's own watches and holds.
 */
export const PresenceEndInput = object({
	set_ids: meta(array(PresenceSetId), { id_access: { kind: 'own', grain: 'connection' } }),
	acting: ActingActor
});
export type PresenceEndInput = Infer<typeof PresenceEndInput>;

/** Output of `presence_watch`: each admitted set's snapshot, in the order named. */
export const PresenceWatchOutput = object({ snapshots: array(PresenceSnapshot) });
export type PresenceWatchOutput = Infer<typeof PresenceWatchOutput>;

/**
 * Output of `presence_unwatch`, `presence_hold`, and `presence_release`: the
 * sets the call watched no more, holds, or released, in the order named.
 */
export const PresenceSetIdsOutput = object({ set_ids: array(PresenceSetId) });
export type PresenceSetIdsOutput = Infer<typeof PresenceSetIdsOutput>;

/**
 * `presence_watch` — watch sets: answers each admitted set's snapshot, then
 * its events and what the consumer publishes there. Two phases on the server
 * around the consumer's one read for the batch, and on the per-account
 * rate-limit class, charged once however many sets it names. A set the caller
 * may not watch is absent from the answer.
 */
export const presence_watch_action_spec = {
	method: 'presence_watch',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: false,
	input: PresenceAdmitInput,
	output: PresenceWatchOutput,
	async: true,
	rate_limit: 'account',
	error_reasons: [ERROR_PRESENCE_WATCH_LIMIT, ERROR_PRESENCE_SET_IDS_TOO_MANY],
	description: "Watch presence sets; answers each admitted set's snapshot."
} as const satisfies RequestResponseActionSpec;

/** `presence_unwatch` — stop watching sets. Idempotent. */
export const presence_unwatch_action_spec = {
	method: 'presence_unwatch',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: false,
	input: PresenceEndInput,
	output: PresenceSetIdsOutput,
	async: true,
	error_reasons: [ERROR_PRESENCE_SET_IDS_TOO_MANY],
	description: 'Stop watching presence sets; answers the sets it was watching.'
} as const satisfies RequestResponseActionSpec;

/**
 * `presence_hold` — hold sets as the acting actor, so its watchers see the
 * actor present. A set the connection holds already as the actor is answered
 * held with no read; the rest run two phases around the consumer's one read,
 * on the per-account rate-limit class. A set the caller may not hold, or one
 * whose cap refused a new actor, is absent from the answer.
 */
export const presence_hold_action_spec = {
	method: 'presence_hold',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: false,
	input: PresenceAdmitInput,
	output: PresenceSetIdsOutput,
	async: true,
	rate_limit: 'account',
	error_reasons: [ERROR_PRESENCE_HOLD_LIMIT, ERROR_PRESENCE_SET_IDS_TOO_MANY],
	description: 'Hold presence sets as the acting actor; answers the sets held.'
} as const satisfies RequestResponseActionSpec;

/**
 * `presence_release` — end the acting actor's holds of sets on this
 * connection, and refuse its holds of them in flight. Idempotent.
 */
export const presence_release_action_spec = {
	method: 'presence_release',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: false,
	input: PresenceEndInput,
	output: PresenceSetIdsOutput,
	async: true,
	error_reasons: [ERROR_PRESENCE_SET_IDS_TOO_MANY],
	description: "End the caller's holds of presence sets; answers the sets released."
} as const satisfies RequestResponseActionSpec;

/** The presence verbs, in the order `create_presence_actions` builds them. */
export const all_presence_action_specs = [
	presence_watch_action_spec,
	presence_unwatch_action_spec,
	presence_hold_action_spec,
	presence_release_action_spec
] as const;

/** Options for `to_presence_action_specs` and `create_presence_actions`. */
export interface PresenceActionSpecsOptions {
	/**
	 * The credential types `presence_watch` and `presence_hold` take — the verbs
	 * that admit: a watch hears the set's publishes and a hold shows the actor.
	 * Required, since it is a security axis each consumer decides: `null` for
	 * any credential; `['session']` for sets a leaked API token must not reach
	 * (a token can still open the socket). Unwatch and release take any
	 * credential either way. Twin of the Rust
	 * `PresenceSpecSetOptions::admit_credentials`.
	 */
	readonly admit_credential_types: ReadonlyArray<BuiltinCredentialType> | null;
}

/**
 * `spec` taking only `options.admit_credential_types`, when it names any — for
 * `presence_watch` and `presence_hold`.
 *
 * @param spec - the spec to gate
 * @param options - the credential types
 * @returns `spec` itself when `null`, else a copy with its
 *   `auth.credential_types` set
 * @throws Error when `options.admit_credential_types` is empty: an empty
 *   allowlist would admit any credential, so it's refused as the Rust
 *   `CredentialGate::Only` refuses an empty one
 */
export const to_presence_admit_action_spec = <T extends RequestResponseActionSpec>(
	spec: T,
	options: PresenceActionSpecsOptions
): T => {
	const credential_types = options.admit_credential_types;
	if (credential_types === null) return spec;
	if (credential_types.length === 0) {
		throw new Error('admit_credential_types is empty: name the types, or null for any credential');
	}
	return { ...spec, auth: { ...spec.auth, credential_types } };
};

/**
 * The presence verbs as a consumer mounts them: `all_presence_action_specs`,
 * with watch and hold taking only `options.admit_credential_types` when it
 * names any — for a consumer's declared surface.
 *
 * @param options - the credential types watch and hold take
 * @returns the specs, in `all_presence_action_specs` order
 */
export const to_presence_action_specs = (
	options: PresenceActionSpecsOptions
): Array<RequestResponseActionSpec> =>
	all_presence_action_specs.map((spec): RequestResponseActionSpec =>
		spec.method === presence_watch_action_spec.method ||
		spec.method === presence_hold_action_spec.method
			? to_presence_admit_action_spec(spec, options)
			: spec
	);

// -- Notifications ----------------------------------------------------------------

/** Params of `presence_joined`: an actor became present in the set. */
export const PresenceJoinedParams = object({
	set_id: PresenceSetId,
	seq: PresenceSeq,
	member: PresenceMember
});
export type PresenceJoinedParams = Infer<typeof PresenceJoinedParams>;

/**
 * Params of `presence_left`: who is no longer present, never why. Only a
 * connection whose hold the server ended hears why (`presence_hold_lost`).
 */
export const PresenceLeftParams = object({
	set_id: PresenceSetId,
	seq: PresenceSeq,
	actor_id: Uuid
});
export type PresenceLeftParams = Infer<typeof PresenceLeftParams>;

/** Params of `presence_watch_ended`. */
export const PresenceWatchEndedParams = object({
	set_id: PresenceSetId,
	reason: PresenceWatchEndedReason
});
export type PresenceWatchEndedParams = Infer<typeof PresenceWatchEndedParams>;

/**
 * Params of `presence_hold_lost`: the set, the actor whose hold ended (a
 * connection holds a set once per actor it acts as), and why.
 */
export const PresenceHoldLostParams = object({
	set_id: PresenceSetId,
	actor_id: Uuid,
	reason: PresenceHoldLostReason
});
export type PresenceHoldLostParams = Infer<typeof PresenceHoldLostParams>;

/** An actor became present in the set — to its watchers. */
export const presence_joined_action_spec = {
	method: 'presence_joined',
	kind: 'remote_notification',
	initiator: 'backend',
	auth: null,
	side_effects: true,
	input: PresenceJoinedParams,
	output: fuz_void,
	async: true,
	description: 'An actor became present in the set — to its watchers.'
} satisfies RemoteNotificationActionSpec;

/** An actor is no longer present in the set — to its watchers. */
export const presence_left_action_spec = {
	method: 'presence_left',
	kind: 'remote_notification',
	initiator: 'backend',
	auth: null,
	side_effects: true,
	input: PresenceLeftParams,
	output: fuz_void,
	async: true,
	description: 'An actor is no longer present in the set — to its watchers.'
} satisfies RemoteNotificationActionSpec;

/** The server ended a watch — to the watcher. */
export const presence_watch_ended_action_spec = {
	method: 'presence_watch_ended',
	kind: 'remote_notification',
	initiator: 'backend',
	auth: null,
	side_effects: true,
	input: PresenceWatchEndedParams,
	output: fuz_void,
	async: true,
	description: 'The server ended a presence watch — to the watcher.'
} satisfies RemoteNotificationActionSpec;

/**
 * The server ended a hold — to the hold's own connection, once per actor that
 * lost it, whether or not that actor stays present through another hold.
 */
export const presence_hold_lost_action_spec = {
	method: 'presence_hold_lost',
	kind: 'remote_notification',
	initiator: 'backend',
	auth: null,
	side_effects: true,
	input: PresenceHoldLostParams,
	output: fuz_void,
	async: true,
	description: "The server ended a presence hold — to the hold's own connection."
} satisfies RemoteNotificationActionSpec;

/** The presence notifications. */
export const presence_notification_action_specs: ReadonlyArray<RemoteNotificationActionSpec> = [
	presence_joined_action_spec,
	presence_left_action_spec,
	presence_watch_ended_action_spec,
	presence_hold_lost_action_spec
];

/**
 * The presence notifications as handler-less actions, for a WS endpoint's
 * action list beside `create_presence_actions`' verbs, so its surface lists
 * what the registry pushes as `remote_notification` methods.
 */
export const presence_notification_actions: ReadonlyArray<Action> =
	presence_notification_action_specs.map((spec) => ({ spec }));

/**
 * Every presence spec, verbs then notifications — for a frontend
 * `ActionRegistry`, so a client both calls the verbs and receives the
 * notifications.
 */
export const all_presence_specs: ReadonlyArray<ActionSpecUnion> = [
	...all_presence_action_specs,
	...presence_notification_action_specs
];
