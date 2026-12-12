/**
 * The room verbs' wire: the `room_*` request specs, the `room_*`
 * notifications the registry fans out, their schemas, refusal reasons, and
 * bounds — the TS twin of the Rust spine's `fuz_actions::room` specs and
 * `fuz_realtime::room_registry` notification shapes.
 *
 * A room is a key (`RoomId`) the consumer chooses and parses, holding seats,
 * through which its members sit in it (each member with its id in the room, a
 * random `MemberId`, and a small client-encoded state), and watches (occupancy
 * without a seat). `actions/room_registry.ts` holds
 * the state and the fan-out; `actions/room_actions.ts` builds the handlers
 * over it. Every verb is WebSocket-only — a room belongs to a socket — so a
 * consumer mounts them on a WS endpoint and never on an RPC one, actor-required
 * (`acting` selects the actor on a multi-actor account), and without side
 * effects (the registry is memory, so no transaction opens). The consumer
 * names the credential types the two that admit, join and watch, take
 * (`to_room_action_specs`, `RoomActionSpecsOptions`, required); the rest take
 * any credential.
 *
 * `payload` and `state` are strings the client encodes, so both twins measure
 * their bounds alike, in UTF-8 bytes, and charge the per-connection limiter
 * their JSON-escaped length (`json_escaped_len`). Refusals carry `data.reason`,
 * the `ERROR_ROOM_*` constants, plus `rate_limited` with `data.retry_after`.
 * Every member event carries the room's `seq` (`actions/room_registry.ts`
 * says what it promises).
 *
 * @module
 */

import { meta } from '@fuzdev/fuz_schema/meta.ts';
import {
	array,
	boolean,
	literal,
	min_value,
	nullable,
	number,
	object,
	one_of,
	optional,
	pipe,
	safe_integer,
	string,
	unknown,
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

// -- Bounds -------------------------------------------------------------------

/**
 * The longest `RoomId`, in characters — and bytes, since a room id is ASCII.
 * Twin of the Rust `ROOM_ID_MAX_LENGTH`.
 */
export const ROOM_ID_MAX_LENGTH = 128;

/**
 * Default `RoomRegistryOptions.max_members_per_room`: generous for a
 * full-mesh call, where every member holds a peer connection to every other.
 */
export const DEFAULT_ROOM_MAX_MEMBERS = 32;

/**
 * Default `RoomRegistryOptions.max_payload_bytes`: room for a session
 * description with many candidates, small beside the outbound budget.
 */
export const DEFAULT_ROOM_MAX_PAYLOAD_BYTES = 64 * 1024;

/** Default `RoomRegistryOptions.max_state_bytes`: a few flags, encoded. */
export const DEFAULT_ROOM_MAX_STATE_BYTES = 1024;

/** Default `RoomRegistryOptions.max_watches_per_connection`. */
export const DEFAULT_ROOM_MAX_WATCHES_PER_CONNECTION = 256;

// -- Refusal reasons ------------------------------------------------------------

/**
 * No such room, or one the caller may not join or watch (the IDOR mask), or
 * one an eviction closed to the request while it was in flight. A
 * `not_found`.
 */
export const ERROR_ROOM_NOT_FOUND = 'room_not_found' as const;
/** The room seats its maximum. A `conflict`. */
export const ERROR_ROOM_FULL = 'room_full' as const;
/** The caller's own leave of the room overtook the join. A `conflict`. */
export const ERROR_ROOM_JOIN_SUPERSEDED = 'room_join_superseded' as const;
/** A rejoin names a seat that has moved since — its actor sits elsewhere now. A `conflict`. */
export const ERROR_ROOM_SEAT_MOVED = 'room_seat_moved' as const;
/** The caller's connection holds no seat in the room. A `conflict`. */
export const ERROR_ROOM_NOT_JOINED = 'room_not_joined' as const;
/** The addressee is not a member of the room, or is the sender's own seat. A `not_found`. */
export const ERROR_ROOM_MEMBER_NOT_FOUND = 'room_member_not_found' as const;
/** The payload is over the registry's bound. An `invalid_params`. */
export const ERROR_ROOM_PAYLOAD_TOO_LARGE = 'room_payload_too_large' as const;
/** The state is over the registry's bound. An `invalid_params`. */
export const ERROR_ROOM_STATE_TOO_LARGE = 'room_state_too_large' as const;
/** The connection watches its maximum of rooms. A `conflict`. */
export const ERROR_ROOM_WATCH_LIMIT = 'room_watch_limit' as const;

// -- Escaped length ---------------------------------------------------------------

/**
 * The most bytes one byte of a string can take escaped in a JSON frame:
 * `\u00XX`, for a control character without a two-byte escape. A lone
 * surrogate takes six too (`\udXXX`), from a single UTF-16 code unit.
 */
export const JSON_ESCAPE_MAX_EXPANSION = 6;

/**
 * The bytes `text` takes inside a JSON string in a frame — what the room
 * limiter charges a payload or state, and what the frame grows by. Twin of the
 * Rust `json_escaped_len`, byte for byte over well-formed text.
 *
 * `"` and `\` take 2; backspace, form feed, newline, carriage return, and tab
 * take 2 (`\b \f \n \r \t`); every other control character below U+0020 takes
 * 6 (`\u00XX`); everything else is its UTF-8 length — U+007F and non-ASCII
 * text are not escaped, U+2028 and U+2029 included. A surrogate pair is 4.
 *
 * A lone surrogate counts 6, which is what `JSON.stringify` writes for one
 * (`\udXXX`), so the count stays exactly the frame's growth for any string a
 * TS handler holds. A Rust string can't hold one, and no frame delivers one to
 * either spine: both refuse an escaped lone surrogate as a `parse_error`
 * (`http/json_text.ts`), and a raw one is invalid UTF-8 a WebSocket refuses.
 * So the twins never charge one differently over the wire.
 *
 * @param text - the payload or state
 * @returns its escaped length in bytes, without the surrounding quotes
 */
export const json_escaped_len = (text: string): number => {
	let bytes = 0;
	const length = text.length;
	for (let i = 0; i < length; i++) {
		const c = text.charCodeAt(i);
		if (c < 0x80) {
			if (c === 0x22 || c === 0x5c) bytes += 2;
			else if (c === 0x08 || c === 0x0c || c === 0x0a || c === 0x0d || c === 0x09) bytes += 2;
			else if (c < 0x20) bytes += 6;
			else bytes += 1;
		} else if (c < 0x800) {
			bytes += 2;
		} else if (c >= 0xd800 && c <= 0xdbff) {
			const next = i + 1 < length ? text.charCodeAt(i + 1) : 0;
			if (next >= 0xdc00 && next <= 0xdfff) {
				bytes += 4;
				i++;
			} else {
				bytes += 6;
			}
		} else if (c >= 0xdc00 && c <= 0xdfff) {
			bytes += 6;
		} else {
			bytes += 3;
		}
	}
	return bytes;
};

// -- Schemas --------------------------------------------------------------------

/**
 * A room's key — an opaque string the consumer chooses and parses (a voice
 * room keyed by a space id, say): 1 to `ROOM_ID_MAX_LENGTH` printable ASCII
 * characters (`!` through `~`, so no whitespace or control characters). ASCII
 * keeps the bound one number on both twins, where a UTF-16 length and a UTF-8
 * one would differ. Twin of the Rust `RoomId::parse`.
 */
export const RoomId = meta(hub_key_schema(ROOM_ID_MAX_LENGTH), {
	description: 'A room key: 1 to 128 printable ASCII characters, no spaces.'
});
export type RoomId = Infer<typeof RoomId>;

/**
 * A member's id in the room — random, so a client addresses members without
 * ever seeing a connection id. A UUID on the wire. By default each seat is a
 * member of its own, so every join, a rejoin included, gets a new one; the id
 * names the member, not the seat or connection behind it.
 */
export const MemberId = meta(Uuid, { description: "A member's id in the room, random." });
export type MemberId = Infer<typeof MemberId>;

/** A room's `seq`: the count of its events, starting again at zero when the room is deleted. */
export const RoomSeq = pipe(number, safe_integer, min_value(0));
export type RoomSeq = Infer<typeof RoomSeq>;

/**
 * How a room's members reach each other's media — what the join answers, so
 * a client knows whom to connect to. `mesh`: every member connects to every
 * other; the server relays only the members' messages.
 */
export const RoomTopology = one_of(['mesh']);
export type RoomTopology = Infer<typeof RoomTopology>;

/**
 * Why the server ended a seat, as `room_seat_lost` tells the seat's own
 * connection and no one else (the room hears only that the member left):
 * `moved` (a newer seat took over; `moved_to` names its room), or `removed`,
 * `access_ended`, or `room_closed` (an eviction, `EvictReason`, its `closed`
 * worded `room_closed` on a room's wire).
 */
export const RoomSeatLostReason = one_of(['moved', 'removed', 'access_ended', 'room_closed']);
export type RoomSeatLostReason = Infer<typeof RoomSeatLostReason>;

/**
 * Why the server ended a watch, as `room_watch_ended` tells the watcher's own
 * connection: an eviction's reason (`EvictReason`, its `closed` worded
 * `room_closed` on a room's wire).
 */
export const RoomWatchEndedReason = one_of(['removed', 'access_ended', 'room_closed']);
export type RoomWatchEndedReason = Infer<typeof RoomWatchEndedReason>;

/**
 * Why the consumer evicts (`RoomRegistry.evict`), which each removed seat
 * hears as its `RoomSeatLostReason` and each removed watch as its
 * `RoomWatchEndedReason`, and the room never: `removed` (the actor was
 * removed from the group the room belongs to, and with it from every room of
 * the group), `access_ended` (the actor keeps its place in the group but lost
 * access to this one room), `closed` (the room or presence set itself is
 * gone). Each side keeps its own wire word for `closed`: a room's seats and
 * watches hear `room_closed`, a presence set's holds and watches `closed`.
 * Twin of the Rust `EvictReason`.
 */
export const EvictReason = one_of(['removed', 'access_ended', 'closed']);
export type EvictReason = Infer<typeof EvictReason>;

/** One member of a room, as members and watchers see it, by its id in the room (`member_id`). */
export const RoomMember = object({
	member_id: MemberId,
	actor_id: Uuid,
	/** The member's client-encoded state, `null` until it sets one. */
	state: nullable(string)
});
export type RoomMember = Infer<typeof RoomMember>;

/**
 * A room's members as of `seq`, each by its id in the room — what a watch
 * answers, and what `RoomRegistry.occupancy` reads.
 */
export const RoomOccupancy = object({
	room_id: RoomId,
	seq: RoomSeq,
	members: array(RoomMember)
});
export type RoomOccupancy = Infer<typeof RoomOccupancy>;

// -- room_join ----------------------------------------------------------------------

/** Input for `room_join`. */
export const RoomJoinInput = object({
	room_id: meta(RoomId, { id_access: { kind: 'delegated' } }),
	/** The member's initial state; omitted, `null` to the room until it sets one. */
	state: optional(string),
	/**
	 * The seat this join takes up again after a reconnect — refused as
	 * `room_seat_moved` when that seat has moved since.
	 */
	rejoin_of: meta(optional(MemberId), { id_access: { kind: 'own', grain: 'actor' } }),
	acting: ActingActor
});
export type RoomJoinInput = Infer<typeof RoomJoinInput>;

/**
 * Output of `room_join`: the seat, its `member_id` the caller's id in the room,
 * and the room as of `seq` — the seq of the joiner's own `room_member_joined`,
 * so a client drops every buffered event at or below it. `members` holds every
 * member, the joiner included, in seating order; `extra` is the consumer's
 * `join_extra` value, `null` without one.
 */
export const RoomJoinOutput = object({
	room_id: RoomId,
	member_id: MemberId,
	seq: RoomSeq,
	members: array(RoomMember),
	topology: RoomTopology,
	extra: unknown
});
export type RoomJoinOutput = Infer<typeof RoomJoinOutput>;

/**
 * `room_join` — seat the caller in a room. Two phases on the server (a
 * reserve before the consumer's authorizer reads, an admit after), so an
 * eviction committing while the authorizer reads still reaches the join.
 * Charges the per-account rate-limit class (the authorizer reads the
 * database, and one account may hold many sockets) and the connection's room
 * limiter (one request, plus the state's escaped bytes).
 */
export const room_join_action_spec = {
	method: 'room_join',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: false,
	input: RoomJoinInput,
	output: RoomJoinOutput,
	async: true,
	rate_limit: 'account',
	error_reasons: [
		ERROR_ROOM_NOT_FOUND,
		ERROR_ROOM_FULL,
		ERROR_ROOM_JOIN_SUPERSEDED,
		ERROR_ROOM_SEAT_MOVED,
		ERROR_ROOM_STATE_TOO_LARGE
	],
	description: "Seat the caller in a room; answers the room's members as of the join."
} as const satisfies RequestResponseActionSpec;

// -- room_leave ---------------------------------------------------------------------

/**
 * Input for `room_leave` and `room_unwatch`, which act on the connection's own
 * seat or watch. `room_watch` takes `RoomWatchInput`, the same shape with the
 * room's own access check.
 */
export const RoomIdInput = object({
	room_id: meta(RoomId, { id_access: { kind: 'own', grain: 'connection' } }),
	acting: ActingActor
});
export type RoomIdInput = Infer<typeof RoomIdInput>;

/** Output of `room_leave`: whether it ended a seat or refused a join in flight. */
export const RoomLeaveOutput = object({ left: boolean });
export type RoomLeaveOutput = Infer<typeof RoomLeaveOutput>;

/**
 * `room_leave` — end the acting actor's seat in the room on this connection,
 * and refuse that actor's joins of the room still in flight on it. Idempotent.
 */
export const room_leave_action_spec = {
	method: 'room_leave',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: false,
	input: RoomIdInput,
	output: RoomLeaveOutput,
	async: true,
	description: "End the caller's seat in a room."
} as const satisfies RequestResponseActionSpec;

// -- room_send ----------------------------------------------------------------------

/** Input for `room_send`. */
export const RoomSendInput = object({
	room_id: meta(RoomId, { id_access: { kind: 'own', grain: 'connection' } }),
	/** The addressee's member id, or `null` for every other member of the room. Required. */
	to: meta(nullable(MemberId), { id_access: { kind: 'bound', to: 'room_id' } }),
	/** The client-encoded payload, at most the registry's `max_payload_bytes` in UTF-8. */
	payload: string,
	acting: ActingActor
});
export type RoomSendInput = Infer<typeof RoomSendInput>;

/**
 * `room_send` — relay a payload from the caller's seat to one member, or to
 * the room minus the sender (`room_message`). Watchers get no messages; a seat
 * never addresses itself (`room_member_not_found`). Charges the connection's
 * room limiter one request plus the payload's escaped bytes.
 */
export const room_send_action_spec = {
	method: 'room_send',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: false,
	input: RoomSendInput,
	output: literal(null),
	async: true,
	error_reasons: [ERROR_ROOM_NOT_JOINED, ERROR_ROOM_MEMBER_NOT_FOUND, ERROR_ROOM_PAYLOAD_TOO_LARGE],
	description: 'Relay a payload to one member of a room, or to every other member.'
} as const satisfies RequestResponseActionSpec;

// -- room_state_set -----------------------------------------------------------------

/** Input for `room_state_set`. */
export const RoomStateSetInput = object({
	room_id: meta(RoomId, { id_access: { kind: 'own', grain: 'connection' } }),
	/** The client-encoded state, at most the registry's `max_state_bytes` in UTF-8. */
	state: string,
	acting: ActingActor
});
export type RoomStateSetInput = Infer<typeof RoomStateSetInput>;

/** Output of `room_state_set`: the seq of the `room_member_state` it caused. */
export const RoomStateSetOutput = object({ seq: RoomSeq });
export type RoomStateSetOutput = Infer<typeof RoomStateSetOutput>;

/**
 * `room_state_set` — set the caller's member state, telling the other members
 * and the watchers (`room_member_state`). Charges the connection's room limiter
 * one request plus the state's escaped bytes.
 */
export const room_state_set_action_spec = {
	method: 'room_state_set',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: false,
	input: RoomStateSetInput,
	output: RoomStateSetOutput,
	async: true,
	error_reasons: [ERROR_ROOM_NOT_JOINED, ERROR_ROOM_STATE_TOO_LARGE],
	description: "Set the caller's member state in a room."
} as const satisfies RequestResponseActionSpec;

// -- room_watch / room_unwatch ----------------------------------------------------

/**
 * Input for `room_watch`: `RoomIdInput`'s shape, apart because a watch's room
 * is checked by the consumer's authorizer (`RoomAuthorize`), where a leave or an unwatch
 * acts only on the connection's own seat or watch.
 */
export const RoomWatchInput = object({
	room_id: meta(RoomId, { id_access: { kind: 'delegated' } }),
	acting: ActingActor
});
export type RoomWatchInput = Infer<typeof RoomWatchInput>;

/**
 * `room_watch` — see a room's members without joining: answers its occupancy,
 * then the member events. Two phases like a join, and on the per-account
 * rate-limit class; a watch fans out nothing, so the room limiter doesn't
 * charge it. Watching a room already watched answers its occupancy again.
 */
export const room_watch_action_spec = {
	method: 'room_watch',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: false,
	input: RoomWatchInput,
	output: RoomOccupancy,
	async: true,
	rate_limit: 'account',
	error_reasons: [ERROR_ROOM_NOT_FOUND, ERROR_ROOM_WATCH_LIMIT],
	description: "Watch a room's members without joining."
} as const satisfies RequestResponseActionSpec;

/** Output of `room_unwatch`: whether the connection was watching. */
export const RoomUnwatchOutput = object({ unwatched: boolean });
export type RoomUnwatchOutput = Infer<typeof RoomUnwatchOutput>;

/** `room_unwatch` — stop watching a room. Idempotent. */
export const room_unwatch_action_spec = {
	method: 'room_unwatch',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: false,
	input: RoomIdInput,
	output: RoomUnwatchOutput,
	async: true,
	description: 'Stop watching a room.'
} as const satisfies RequestResponseActionSpec;

/** The room verbs, in the order `create_room_actions` builds them. */
export const all_room_action_specs = [
	room_join_action_spec,
	room_leave_action_spec,
	room_send_action_spec,
	room_state_set_action_spec,
	room_watch_action_spec,
	room_unwatch_action_spec
] as const;

/** Options for `to_room_action_specs` and `create_room_actions`. */
export interface RoomActionSpecsOptions {
	/**
	 * The credential types `room_join` and `room_watch` take — the verbs that
	 * admit: a seat hears the room live and a watch sees who is in it.
	 * Required, since it is a security axis each consumer decides: `null` for
	 * any credential, as the specs declare; `['session']` for rooms a leaked
	 * API token must not reach (a token can still open the socket): the
	 * dispatcher then answers a token's join or watch
	 * `credential_type_required`, before any reserve. Leave, send, state set,
	 * and unwatch act only on what the connection's own join or watch granted,
	 * so they take any credential either way. Twin of the Rust
	 * `RoomSpecSetOptions::admit_credentials`.
	 */
	readonly admit_credential_types: ReadonlyArray<BuiltinCredentialType> | null;
}

/**
 * `spec` taking only `options.admit_credential_types`, when it names any —
 * for `room_join` and `room_watch` (`RoomActionSpecsOptions`).
 *
 * @param spec - the spec to gate
 * @param options - the credential types
 * @returns `spec` itself when `null` or empty, else a copy with its
 *   `auth.credential_types` set
 */
export const to_room_admit_action_spec = <T extends RequestResponseActionSpec>(
	spec: T,
	options: RoomActionSpecsOptions
): T => {
	const credential_types = options.admit_credential_types;
	if (!credential_types?.length) return spec;
	return { ...spec, auth: { ...spec.auth, credential_types } };
};

/**
 * The room verbs as a consumer mounts them: `all_room_action_specs`, with
 * `room_join` and `room_watch` taking only `options.admit_credential_types`
 * when it names any — the specs `create_room_actions` builds its handlers
 * over, for a consumer's declared surface.
 *
 * @param options - the credential types join and watch take
 * @returns the specs, in `all_room_action_specs` order
 */
export const to_room_action_specs = (
	options: RoomActionSpecsOptions
): Array<RequestResponseActionSpec> =>
	all_room_action_specs.map((spec): RequestResponseActionSpec =>
		spec.method === room_join_action_spec.method || spec.method === room_watch_action_spec.method
			? to_room_admit_action_spec(spec, options)
			: spec
	);

// -- Notifications ----------------------------------------------------------------

/** Params of `room_member_joined`: a member joined the room. */
export const RoomMemberJoinedParams = object({
	room_id: RoomId,
	seq: RoomSeq,
	member: RoomMember
});
export type RoomMemberJoinedParams = Infer<typeof RoomMemberJoinedParams>;

/**
 * Params of `room_member_left`: who left (`member_id`, its id in the room),
 * never why. Only the connection that lost the seat hears why
 * (`room_seat_lost`).
 */
export const RoomMemberLeftParams = object({
	room_id: RoomId,
	seq: RoomSeq,
	member_id: MemberId
});
export type RoomMemberLeftParams = Infer<typeof RoomMemberLeftParams>;

/** Params of `room_member_state`: a member, by its id in the room (`member_id`), set its state. */
export const RoomMemberStateParams = object({
	room_id: RoomId,
	seq: RoomSeq,
	member_id: MemberId,
	state: nullable(string)
});
export type RoomMemberStateParams = Infer<typeof RoomMemberStateParams>;

/** Params of `room_message`: `to` is `null` for a room-wide send. */
export const RoomMessageParams = object({
	room_id: RoomId,
	seq: RoomSeq,
	from: MemberId,
	to: nullable(MemberId),
	payload: string
});
export type RoomMessageParams = Infer<typeof RoomMessageParams>;

/** Params of `room_seat_lost`: `moved_to` names the new seat's room for `moved`, else `null`. */
export const RoomSeatLostParams = object({
	room_id: RoomId,
	member_id: MemberId,
	reason: RoomSeatLostReason,
	moved_to: nullable(RoomId)
});
export type RoomSeatLostParams = Infer<typeof RoomSeatLostParams>;

/** Params of `room_watch_ended`. */
export const RoomWatchEndedParams = object({
	room_id: RoomId,
	reason: RoomWatchEndedReason
});
export type RoomWatchEndedParams = Infer<typeof RoomWatchEndedParams>;

/** A member joined the room — to its other members and its watchers. */
export const room_member_joined_action_spec = {
	method: 'room_member_joined',
	kind: 'remote_notification',
	initiator: 'backend',
	auth: null,
	side_effects: true,
	input: RoomMemberJoinedParams,
	output: fuz_void,
	async: true,
	description: 'A member joined the room — to its other members and its watchers.'
} satisfies RemoteNotificationActionSpec;

/** A member left the room — to its remaining members and its watchers. */
export const room_member_left_action_spec = {
	method: 'room_member_left',
	kind: 'remote_notification',
	initiator: 'backend',
	auth: null,
	side_effects: true,
	input: RoomMemberLeftParams,
	output: fuz_void,
	async: true,
	description: 'A member left the room — to its remaining members and its watchers.'
} satisfies RemoteNotificationActionSpec;

/** A member set its state — to the room's other members and its watchers. */
export const room_member_state_action_spec = {
	method: 'room_member_state',
	kind: 'remote_notification',
	initiator: 'backend',
	auth: null,
	side_effects: true,
	input: RoomMemberStateParams,
	output: fuz_void,
	async: true,
	description: "A member set its state — to the room's other members and its watchers."
} satisfies RemoteNotificationActionSpec;

/** A member's payload — to its addressee, or to the room minus its sender. */
export const room_message_action_spec = {
	method: 'room_message',
	kind: 'remote_notification',
	initiator: 'backend',
	auth: null,
	side_effects: true,
	input: RoomMessageParams,
	output: fuz_void,
	async: true,
	description: "A member's payload — to its addressee, or to the room minus its sender."
} satisfies RemoteNotificationActionSpec;

/** The server ended a seat — to the seat's own connection. */
export const room_seat_lost_action_spec = {
	method: 'room_seat_lost',
	kind: 'remote_notification',
	initiator: 'backend',
	auth: null,
	side_effects: true,
	input: RoomSeatLostParams,
	output: fuz_void,
	async: true,
	description: "The server ended a seat — to the seat's own connection."
} satisfies RemoteNotificationActionSpec;

/** The server ended a watch — to the watcher. */
export const room_watch_ended_action_spec = {
	method: 'room_watch_ended',
	kind: 'remote_notification',
	initiator: 'backend',
	auth: null,
	side_effects: true,
	input: RoomWatchEndedParams,
	output: fuz_void,
	async: true,
	description: 'The server ended a watch — to the watcher.'
} satisfies RemoteNotificationActionSpec;

/** The room notifications. */
export const room_notification_action_specs: ReadonlyArray<RemoteNotificationActionSpec> = [
	room_member_joined_action_spec,
	room_member_left_action_spec,
	room_member_state_action_spec,
	room_message_action_spec,
	room_seat_lost_action_spec,
	room_watch_ended_action_spec
];

/**
 * The room notifications as handler-less actions, for a WS endpoint's action
 * list beside `create_room_actions`' verbs, so its surface lists what the
 * registry pushes as `remote_notification` methods. With no handler they never
 * reach dispatch: an inbound frame for one is answered `method_not_found`.
 */
export const room_notification_actions: ReadonlyArray<Action> = room_notification_action_specs.map(
	(spec) => ({ spec })
);

/**
 * Every room spec, verbs then notifications — for a frontend `ActionRegistry`,
 * so a client both calls the verbs and receives the notifications.
 */
export const all_room_specs: ReadonlyArray<ActionSpecUnion> = [
	...all_room_action_specs,
	...room_notification_action_specs
];
