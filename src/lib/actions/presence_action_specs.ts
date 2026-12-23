/**
 * The presence verbs' wire: the `presence_*` request specs, the `presence_*`
 * notifications the registry fans out, their schemas, refusal reasons, and
 * bounds. The TS twin of the Rust spine's `fuz_actions::presence` specs and
 * `fuz_realtime::presence_registry` notification shapes.
 *
 * A presence set's watchers hear the set's publishes and who is present. A set
 * is a key (`PresenceSetId`) the consumer chooses and parses. It has holds and
 * watches. A hold is an actor's place in the set on one connection, so an actor
 * is present while any of its tabs holds the set. The watches are the set's
 * audience. `actions/presence_registry.ts` holds the state and the fan-out, and
 * `actions/presence_actions.ts` builds the handlers over it.
 *
 * Every verb takes a batch (`{set_ids}`), is WebSocket-only, needs an actor
 * (`acting` selects it on a multi-actor account), and has no side effects, since
 * the registry is memory. The two that admit, watch and hold, take only a cookie
 * session unless `AdmitActionSpecsOptions` says otherwise. The rest take any
 * credential.
 *
 * A set the caller may not watch or hold is absent from the answer, never
 * refused. A batch that would pass the connection's bound on watches or holds is
 * refused whole, with an `ERROR_PRESENCE_*` constant as its `data.reason`.
 *
 * @module
 */

import { meta } from '@fuzdev/fuz_schema/meta.ts';
import {
	array,
	max_length,
	min_value,
	number,
	object,
	literals,
	pipe,
	safe_integer,
	void as fuz_void,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';

import { ActingActor, Uuid } from '../primitive_schemas.ts';
import type {} from '../id_access.ts';
import type {
	ActionSpecUnion,
	RemoteNotificationActionSpec,
	RequestResponseActionSpec
} from './action_spec.ts';
import type { Action } from './action_types.ts';
import { hub_key_schema } from './hub_key.ts';
import { ROOM_ID_MAX_LENGTH } from './room_action_specs.ts';
import { to_admit_action_spec, type AdmitActionSpecsOptions } from './admit_action_spec.ts';

// -- Bounds -------------------------------------------------------------------

/**
 * The longest `PresenceSetId`, in characters (and bytes: the id is ASCII), the
 * same bound as a room id's.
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

/**
 * The most set ids one request names, repeats included: the `max_length` of
 * every presence verb's `set_ids`, refused as `invalid_params` past it.
 */
export const PRESENCE_SET_IDS_MAX = 256;

// -- Refusal reasons ------------------------------------------------------------

/** The batch would pass the connection's bound on watches. A `conflict`. */
export const ERROR_PRESENCE_WATCH_LIMIT = 'presence_watch_limit' as const;
/** The batch would pass the connection's bound on holds. A `conflict`. */
export const ERROR_PRESENCE_HOLD_LIMIT = 'presence_hold_limit' as const;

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
 * connection and no one else: an eviction's reason (`EvictReason`), by name, or
 * `withdrawn` when the consumer took back a hold the actor chose
 * (`PresenceRegistry.withdraw`).
 */
export const PresenceHoldLostReason = literals(['removed', 'access_ended', 'closed', 'withdrawn']);
export type PresenceHoldLostReason = Infer<typeof PresenceHoldLostReason>;

/**
 * Why the server ended a watch, as `presence_watch_ended` tells the watcher's
 * own connection: an eviction's reason (`EvictReason`), by name.
 */
export const PresenceWatchEndedReason = literals(['removed', 'access_ended', 'closed']);
export type PresenceWatchEndedReason = Infer<typeof PresenceWatchEndedReason>;

// -- The verbs ------------------------------------------------------------------

/**
 * Input for `presence_watch` and `presence_hold`: the sets, which the
 * consumer's authorizer (`PresenceAuthorize`) checks.
 */
export const PresenceAdmitInput = object({
	set_ids: meta(pipe(array(PresenceSetId), max_length(PRESENCE_SET_IDS_MAX)), {
		id_access: { kind: 'delegated' }
	}),
	acting: ActingActor
});
export type PresenceAdmitInput = Infer<typeof PresenceAdmitInput>;

/**
 * Input for `presence_unwatch` and `presence_release`, which act on the
 * connection's own watches and holds.
 */
export const PresenceEndInput = object({
	set_ids: meta(pipe(array(PresenceSetId), max_length(PRESENCE_SET_IDS_MAX)), {
		id_access: { kind: 'own', grain: 'connection' }
	}),
	acting: ActingActor
});
export type PresenceEndInput = Infer<typeof PresenceEndInput>;

/** Output of `presence_watch`: each admitted set's snapshot, once, in the order named. */
export const PresenceWatchOutput = object({ snapshots: array(PresenceSnapshot) });
export type PresenceWatchOutput = Infer<typeof PresenceWatchOutput>;

/**
 * Output of `presence_unwatch`, `presence_hold`, and `presence_release`, each
 * set once, in the order named: the sets the connection was watching, the sets
 * it holds as the actor, or the sets whose hold ended or was refused in flight.
 */
export const PresenceSetIdsOutput = object({ set_ids: array(PresenceSetId) });
export type PresenceSetIdsOutput = Infer<typeof PresenceSetIdsOutput>;

/**
 * `presence_watch`: each admitted set's snapshot, and from its admission on, its
 * events and what the consumer publishes there. Those can arrive before the
 * answer. A set the caller may not watch is absent from the answer. A request is
 * charged once to the per-account rate limit, however many sets it names.
 */
export const presence_watch_action_spec = {
	method: 'presence_watch',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: false,
	input: PresenceAdmitInput,
	output: PresenceWatchOutput,
	async: true,
	rate_limit: 'account',
	error_reasons: [ERROR_PRESENCE_WATCH_LIMIT],
	description: "Watch presence sets; answers each admitted set's snapshot."
} as const satisfies RequestResponseActionSpec;

/**
 * `presence_unwatch`: stop watching sets, whichever actor watched them.
 * Idempotent. A `presence_watch` still in flight is untouched, and can admit the
 * set afterward.
 */
export const presence_unwatch_action_spec = {
	method: 'presence_unwatch',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: false,
	input: PresenceEndInput,
	output: PresenceSetIdsOutput,
	async: true,
	description: 'Stop watching presence sets; answers the sets it was watching.'
} as const satisfies RequestResponseActionSpec;

/**
 * `presence_hold`: hold sets as the acting actor, so their watchers see it
 * present. A set the caller may not hold, or one whose cap refused a new actor,
 * is absent from the answer. A set the connection already holds as the actor is
 * answered held, without asking the authorizer. A request is charged once to the
 * per-account rate limit, even when every set it names is already held.
 */
export const presence_hold_action_spec = {
	method: 'presence_hold',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: false,
	input: PresenceAdmitInput,
	output: PresenceSetIdsOutput,
	async: true,
	rate_limit: 'account',
	error_reasons: [ERROR_PRESENCE_HOLD_LIMIT],
	description: 'Hold presence sets as the acting actor; answers the sets held.'
} as const satisfies RequestResponseActionSpec;

/**
 * `presence_release`: end the acting actor's holds of sets on this connection,
 * and refuse its holds of them in flight. Idempotent. The actor stays present
 * while another of its connections holds the set.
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
	description: "End the caller's holds of presence sets; answers the sets released."
} as const satisfies RequestResponseActionSpec;

/** The presence verbs, in the order `create_presence_actions` builds them. */
export const all_presence_action_specs = [
	presence_watch_action_spec,
	presence_unwatch_action_spec,
	presence_hold_action_spec,
	presence_release_action_spec
] as const;

/**
 * The presence verbs as a consumer mounts them, for its declared surface:
 * `all_presence_action_specs`, with watch and hold taking
 * `options.admit_credential_types`, a session only when omitted. Give it the
 * options `create_presence_actions` gets.
 *
 * @throws Error when `options.admit_credential_types` is empty
 */
export const to_presence_action_specs = (
	options: AdmitActionSpecsOptions = {}
): Array<RequestResponseActionSpec> =>
	all_presence_action_specs.map((spec): RequestResponseActionSpec =>
		spec.method === presence_watch_action_spec.method ||
		spec.method === presence_hold_action_spec.method
			? to_admit_action_spec(spec, options.admit_credential_types)
			: spec
	);

// -- Notifications ----------------------------------------------------------------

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
 * Sent once for each hold the server ended, to that hold's connection, whether or not
 * its actor stays present through another hold.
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

/**
 * The presence notifications' methods, as a tuple, so
 * `PresenceNotificationMethod` is their union. A method added here needs its
 * spec in `presence_notification_action_specs`, in the same place.
 */
export const PRESENCE_NOTIFICATION_METHODS = [
	'presence_joined',
	'presence_left',
	'presence_watch_ended',
	'presence_hold_lost'
] as const;

export type PresenceNotificationMethod = (typeof PRESENCE_NOTIFICATION_METHODS)[number];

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
