import '../assert_dev_env.ts';

/**
 * The `_testing_*` RPC actions a test binary mounts for cross-process integration tests:
 * their specs, and the builders of their handlers. Only the daemon token may call one
 * (`TESTING_ACTION_AUTH`), and each has a mirror in the Rust `fuz_testing` crate.
 *
 * `create_testing_actions` bundles all but these, which a binary appends itself, as
 * `build_full_spine_rpc_actions` does:
 *
 * - `_testing_shorten_credential_expiry`;
 * - `_testing_origin_check` and `_testing_credential_read`, from
 *   `testing/cross_backend/testing_origin_check.ts` and
 *   `testing/cross_backend/testing_credential_read.ts`;
 * - the room, presence and gate ones, which only fuz_app's reference spines mount
 *   (`REFERENCE_TESTING_BACKDOOR_METHODS`);
 * - `_testing_action_manifest`, last, since it lists the methods mounted before it.
 *
 * Where a Rust binary is held to the same action manifest, append one only when that binary
 * mounts its mirror, or the parity gate (`assert_action_manifests_equal`) fails.
 *
 * **No action grants a role to an existing account.** With one, a test could skip the side
 * effects of the production consent flow (the audit row, the WS fan-out) and hide a bug in
 * them. `_testing_reset` grants roles directly, but only to the accounts it seeds, as
 * `bootstrap_account` does for the first keeper. An account created later gets a role through
 * the production actions, such as `role_grant_offer_create` and `role_grant_offer_accept`.
 *
 * What keeps these out of production is in `docs/security.md` §Test Backdoor Actions.
 *
 * @module
 */

import { meta } from '@fuzdev/fuz_schema/meta.ts';
import {
	array,
	boolean,
	literal,
	max_value,
	min_value,
	number,
	object,
	literals,
	optional,
	pipe,
	record,
	regex,
	safe_integer,
	string,
	union,
	unknown,
	tagged_union,
	void as fuz_void,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';
import { Uuid, FactHashSchema } from '../../primitive_schemas.ts';
import { fact_hash_bytes } from '@fuzdev/fuz_util/fact_hash.ts';

import { rpc_action, type RpcAction } from '../../actions/action_types.ts';
import { jsonrpc_errors } from '../../http/jsonrpc_errors.ts';
import { emit_after_commit, type RequestTracker } from '../../http/pending_effects.ts';
import { protocol_action_specs } from '../../actions/protocol.ts';
import { RoomId } from '../../actions/room_action_specs.ts';
import { EvictReason } from '../../actions/realtime_scope.ts';
import type { RoomRegistry } from '../../actions/room_registry.ts';
import { PresenceSetId } from '../../actions/presence_action_specs.ts';
import type { PresenceRegistry } from '../../actions/presence_registry.ts';
import { ERROR_TESTING_GATE_WAIT_TIMEOUT, type TestingGate } from './testing_gate.ts';
import { query_put_fact } from '../../db/fact_queries.ts';
import { query_put_fact_holder } from '../../db/fact_holder_queries.ts';
import type { RequestResponseActionSpec } from '../../actions/action_spec.ts';
import type { AppDeps } from '../../auth/deps.ts';
import type { AuditEmitter } from '../../auth/audit_emitter.ts';
import type { DaemonTokenState } from '../../auth/daemon_token.ts';
import type { Db } from '../../db/db.ts';
import {
	query_schema_snapshot,
	SchemaSnapshot,
	query_migration_tracker,
	MigrationTracker
} from '../schema_introspect.ts';
import { ActionManifest, build_action_manifest } from './action_manifest.ts';
import { DbInvariantRows, query_db_invariant_rows } from '../db_invariant_queries.ts';
import { create_test_extra_actor } from '../db_entities.ts';
import {
	create_test_account_with_credentials,
	DEFAULT_TEST_KEEPER_ROLES,
	mint_test_session,
	type TestAccountCredentials
} from '../app_server.ts';
import { DEFAULT_TEST_PASSWORD } from '../test_credentials.ts';
import { reset_auth_state } from '../db.ts';
import {
	TESTING_ACTION_AUTH,
	TESTING_PRESENCE_PUBLISHED_METHOD
} from './spine_surface_constants.ts';

/** Output shape for an individual seeded account (keeper or extra). */
const SeededAccountShape = object({
	account: object({ id: Uuid, username: string }),
	actor: object({ id: Uuid }),
	api_token: string,
	session_cookie: string
});
type SeededAccount = Infer<typeof SeededAccountShape>;

/**
 * The wire shape of a seeded account — the credentials less the token's row
 * id, which the Rust twin's reset doesn't answer.
 */
const to_seeded_account = ({
	api_token_id: _api_token_id,
	...seeded
}: TestAccountCredentials): SeededAccount => seeded;

/**
 * Restamps a seeded account's session at the wall clock, run right after the
 * account is seeded. The reset seeds every account in one transaction, where
 * `NOW()` is one instant, so the seeded sessions would tie on `created_at` and
 * a list ordered by it (`admin_session_find`) would break the tie by the
 * random session hash — a different order per run and per spine. Stamped in
 * seed order, they list the same on both. The Rust reset runs this statement
 * byte for byte (`fuz_testing::testing_reset`); the actor twin is
 * `create_test_extra_actor`.
 */
export const RESET_SESSION_CLOCK_STAMP_SQL =
	'UPDATE auth_session SET created_at = clock_timestamp() WHERE account_id = $1';

/**
 * `_testing_reset` — wipe the auth rows and the consumer's own state, seed a fresh keeper, and
 * answer the credentials of every account seeded.
 *
 * It runs in one transaction: the consumer's `reset_state`
 * (`CreateTestingActionsOptions.reset_state`), the wipe of every auth row
 * (`reset_auth_state`), then the seeds. The daemon token acts as the new keeper once the
 * transaction commits.
 *
 * Input:
 * - `extra_keeper_roles` — roles the keeper gets beside `DEFAULT_TEST_KEEPER_ROLES` (keeper
 *   and admin, as a production bootstrap grants).
 * - `extra_accounts` — more accounts to seed, their `roles` granted directly, with no offer to
 *   accept. Use it for a role no offer can grant, such as `ROLE_KEEPER`, and for a keeper that
 *   isn't an admin. For an admin-grantable role prefer `fixture.create_account({roles})`,
 *   which takes the production path. A username is stored lowercased, and `keeper` is taken.
 *   The password defaults to `DEFAULT_TEST_PASSWORD`.
 * - `extra_actors` — names of more actors for the keeper's account, for a test of an account
 *   with several, which no production wire path makes.
 *
 * Role names aren't checked, so a misspelled one is granted with no error.
 *
 * The output's `extra_accounts` and `extra_actors` are in input order.
 */
export const testing_reset_action_spec = {
	method: '_testing_reset',
	kind: 'request_response',
	initiator: 'frontend',
	auth: TESTING_ACTION_AUTH,
	side_effects: true,
	input: object({
		extra_keeper_roles: optional(array(string)),
		extra_accounts: optional(
			array(
				object({
					username: string,
					password_value: optional(string),
					roles: array(string)
				})
			)
		),
		extra_actors: optional(array(string))
	}),
	output: object({
		...SeededAccountShape.def,
		extra_accounts: array(SeededAccountShape),
		extra_actors: array(object({ id: Uuid, name: string }))
	}),
	async: true,
	description:
		'Test-binary only — wipe auth tables, re-bootstrap a fresh keeper (+ optional extras), fire the domain-state reset.'
} as const satisfies RequestResponseActionSpec;

/**
 * `_testing_drain_effects` — wait for the effects of the requests already answered, so that a
 * following `audit_log_find` or database read sees them. Use it in place of a poll or a sleep.
 *
 * A WS request is answered before its effects flush, so a failure's audit row or a post-commit
 * effect can still be running when the caller reads the reply. Over HTTP a TS binary
 * answers first too, unless `AppServerOptions.await_pending_effects` is set.
 *
 * It waits for the effect flushes (`RequestTracker.drain_flushes`) and the pool writes of the
 * audit emitter (`AuditEmitter.drain_inflight`), those started before the drain and those
 * started while it waits. It doesn't wait for a handler still running, its own included, nor
 * for work that starts after it answers.
 */
export const testing_drain_effects_action_spec = {
	method: '_testing_drain_effects',
	kind: 'request_response',
	initiator: 'frontend',
	auth: TESTING_ACTION_AUTH,
	side_effects: false,
	input: fuz_void,
	output: object({ ok: boolean }),
	async: true,
	description:
		'Test-binary only — await in-flight fire-and-forget writes so a following audit_log_find or database read is authoritative.'
} as const satisfies RequestResponseActionSpec;

/**
 * `_testing_mint_session` — insert a session row that has already expired, for any existing
 * account, a deleted one included, and answer its signed cookie value.
 *
 * The cookie itself is valid: auth resolution gets past `parse_session_from_cookies`, and
 * `query_session_get_valid` refuses the row. For a session that was live and then expired, use
 * `_testing_shorten_credential_expiry`.
 */
export const testing_mint_session_action_spec = {
	method: '_testing_mint_session',
	kind: 'request_response',
	initiator: 'frontend',
	auth: TESTING_ACTION_AUTH,
	side_effects: true,
	input: object({
		account_id: Uuid,
		expires_in_seconds: meta(pipe(number, safe_integer, max_value(-1)), {
			description:
				'Seconds to offset the session row from NOW(). Constrained negative so this ' +
				'backdoor can ONLY mint an already-expired (backdated) row — never a usable ' +
				'session for an arbitrary account. Its sole use is the expired-session gate.'
		})
	}),
	output: object({ session_cookie: string }),
	async: true,
	description:
		'Test-binary only — mint a backdated-expiry auth_session row for an account and return its ' +
		'signed cookie value (exercises the authoritative server-side DB-row expiry gate).'
} as const satisfies RequestResponseActionSpec;

/** What `_testing_drain_effects` waits on — `AppDeps` satisfies it. */
export interface TestingDrainEffectsDeps {
	request_tracker: Pick<RequestTracker, 'drain_flushes' | 'flush_count'>;
	audit: Pick<AuditEmitter, 'drain_inflight' | 'inflight_count'>;
}

/**
 * `_testing_drain_effects` on its own, for an in-process endpoint whose suite asserts on audit
 * rows or effects. `create_testing_actions` bundles it.
 */
export const create_testing_drain_effects_action = (deps: TestingDrainEffectsDeps): RpcAction =>
	rpc_action(testing_drain_effects_action_spec, async () => {
		const { request_tracker, audit } = deps;
		// until both are empty: a flush's post-commit thunk can start an audit
		// write, and a flush that starts meanwhile is waited for too
		do {
			await request_tracker.drain_flushes();
			await audit.drain_inflight();
		} while (request_tracker.flush_count() > 0 || audit.inflight_count() > 0);
		return { ok: true };
	});

/**
 * `_testing_put_fact` — seed a fact row for the UTF-8 bytes of `content`, embedded or (with
 * `external_url`) external, and answer its `hash`. The cell that references it is seeded
 * separately, with `cell_create`.
 *
 * - `external_url` — stored verbatim and unvalidated, with no bytes, as a writer past the store
 *   could leave it, so a suite can prove that a serve refuses a URL that isn't its hash's own
 *   address.
 * - `holder` — the actor the put is for, recorded in `fact_holder` even when the content was
 *   already stored. Without it the put records none.
 *
 * Content already stored keeps its row: a repeat put's `content_type` and `external_url` are
 * ignored.
 */
export const testing_put_fact_action_spec = {
	method: '_testing_put_fact',
	kind: 'request_response',
	initiator: 'frontend',
	auth: TESTING_ACTION_AUTH,
	side_effects: true,
	input: object({
		content: string,
		content_type: optional(string),
		holder: optional(Uuid),
		external_url: optional(string)
	}),
	output: object({ hash: FactHashSchema }),
	async: true,
	description:
		'Test-binary only — seed a fact row for the blake3 of the UTF-8 content (embedded, or with ' +
		'external_url an external row naming that URL) and return its hash, so the cross-process ' +
		'fact-serving suite can store facts without a DB handle.'
} as const satisfies RequestResponseActionSpec;

/** The wire method of each notification `_testing_flood_notifications` queues. */
export const TESTING_FLOOD_NOTIFICATION_METHOD = '_testing_flood';

/**
 * The most notifications one `_testing_flood_notifications` call queues. That many empty ones
 * pass `DEFAULT_WS_OUTBOUND_QUEUE_BYTES`, so a burst of tiny frames can overflow a connection on
 * a default transport too. Same value as the Rust spine's.
 */
export const TESTING_FLOOD_MAX_COUNT = 65_536;

/** The largest `payload` one `_testing_flood_notifications` call builds, in bytes. */
export const TESTING_FLOOD_MAX_SIZE = 16 * 1024 * 1024;

/**
 * The most payload bytes one `_testing_flood_notifications` call builds across
 * all its notifications — the bound on `count` × `size`. The handler
 * serializes each notification without yielding, so the product is how long
 * one call holds the event loop.
 */
export const TESTING_FLOOD_MAX_TOTAL_BYTES = 64 * 1024 * 1024;

/** The `data.reason` of the refusal `_testing_flood_notifications` gives a call over HTTP. */
export const ERROR_TESTING_FLOOD_NO_CONNECTION = 'no_connection';

/**
 * `_testing_flood_notifications` — queue `count` notifications onto the caller's own WebSocket
 * connection in one synchronous run, so a suite can push the connection past its outbound
 * budget.
 *
 * When a notification or the response doesn't fit the budget
 * (`ConnectionRegistryOptions.outbound_queue_bytes`), the server closes the socket with
 * `WS_CLOSE_OUTBOUND_OVERFLOW` and never writes the response. The notifications that arrive are
 * in order, ahead of the response.
 *
 * Each notification is
 * `{"jsonrpc":"2.0","method":"_testing_flood","params":{"index":<i>,"payload":"<size × 'x'>"}}`
 * with `index` counting from 0, so every frame is a little longer than `size`
 * bytes and a client can tell which frames reached it.
 *
 * A call past `TESTING_FLOOD_MAX_COUNT`, `TESTING_FLOOD_MAX_SIZE`, or
 * `TESTING_FLOOD_MAX_TOTAL_BYTES` (`count` × `size`) is refused with
 * `invalid_params` and queues nothing. Within those limits, a call over HTTP is refused with
 * `invalid_params`, reason `ERROR_TESTING_FLOOD_NO_CONNECTION`.
 */
export const testing_flood_notifications_action_spec = {
	method: '_testing_flood_notifications',
	kind: 'request_response',
	initiator: 'frontend',
	auth: TESTING_ACTION_AUTH,
	side_effects: false,
	input: object({
		count: meta(pipe(number, safe_integer, min_value(0), max_value(TESTING_FLOOD_MAX_COUNT)), {
			description: 'How many notifications to queue.'
		}),
		size: meta(pipe(number, safe_integer, min_value(0), max_value(TESTING_FLOOD_MAX_SIZE)), {
			description: "The byte length of each notification's `payload` string."
		})
	}),
	output: object({
		queued: meta(pipe(number, safe_integer), {
			description: 'The number of notifications asked for — not the number that fit.'
		})
	}),
	async: true,
	error_reasons: [ERROR_TESTING_FLOOD_NO_CONNECTION],
	description:
		"Test-binary only — queue a burst of notifications onto the caller's own WebSocket " +
		'connection in one synchronous run, to push its outbound queue past its byte budget.'
} as const satisfies RequestResponseActionSpec;

/**
 * `_testing_flood_notifications` on its own, for an in-process WS endpoint whose suite drives an
 * outbound overflow. `create_testing_actions` bundles it.
 */
export const create_testing_flood_notifications_action = (): RpcAction =>
	// not `async`: the burst must be queued in one synchronous run
	rpc_action(testing_flood_notifications_action_spec, ({ count, size }, ctx) => {
		if (count * size > TESTING_FLOOD_MAX_TOTAL_BYTES) {
			throw jsonrpc_errors.invalid_params(
				`count * size must be at most ${TESTING_FLOOD_MAX_TOTAL_BYTES}`
			);
		}
		if (ctx.connection_id === undefined) {
			throw jsonrpc_errors.invalid_params(
				'_testing_flood_notifications needs a WebSocket connection',
				{ reason: ERROR_TESTING_FLOOD_NO_CONNECTION }
			);
		}
		const payload = 'x'.repeat(size);
		for (let index = 0; index < count; index++) {
			ctx.notify(TESTING_FLOOD_NOTIFICATION_METHOD, { index, payload });
		}
		return { queued: count };
	});

/** What `_testing_room_evict` evicts, `RoomEvictTarget` on the wire. */
export const TestingRoomEvictTarget = tagged_union('kind', [
	object({ kind: literal('actor'), actor_id: Uuid }),
	object({ kind: literal('actor_in_scope'), actor_id: Uuid, scope: string }),
	object({ kind: literal('actor_in_room'), actor_id: Uuid, room_id: RoomId }),
	object({ kind: literal('room'), room_id: RoomId }),
	object({ kind: literal('scope'), scope: string })
]);
export type TestingRoomEvictTarget = Infer<typeof TestingRoomEvictTarget>;

/**
 * `_testing_room_evict` — call `RoomRegistry.evict` on the backend's room registry and answer
 * its `RoomEvicted` count.
 */
export const testing_room_evict_action_spec = {
	method: '_testing_room_evict',
	kind: 'request_response',
	initiator: 'frontend',
	auth: TESTING_ACTION_AUTH,
	side_effects: false,
	input: object({ target: TestingRoomEvictTarget, reason: EvictReason }),
	output: object({
		seats: pipe(number, safe_integer, min_value(0)),
		watches: pipe(number, safe_integer, min_value(0)),
		pending: pipe(number, safe_integer, min_value(0))
	}),
	async: true,
	description:
		"Test-binary only — evict seats, watches, and joins in flight from the backend's room " +
		'registry, as a consumer does after an authority change commits.'
} as const satisfies RequestResponseActionSpec;

/** What a gate backdoor does: wait for a request to park, or release the parked ones. */
export const TestingGateOp = literals(['wait', 'release']);
export type TestingGateOp = Infer<typeof TestingGateOp>;

/** A gate's name: non-empty, no `:`, as a `gate:<name>:<rest>` key carries it. */
export const TestingGateName = pipe(string, regex(/^[^:]+$/, 'a gate name: non-empty, no ":"'));
export type TestingGateName = Infer<typeof TestingGateName>;

export const TestingGateInput = object({
	gate: TestingGateName,
	op: TestingGateOp
});
export type TestingGateInput = Infer<typeof TestingGateInput>;

/** A gate backdoor's answer: `{parked}` for a `wait`, `{released}` for a `release`. */
export const TestingGateOutput = union([
	object({ parked: pipe(number, safe_integer, min_value(1)) }),
	object({ released: pipe(number, safe_integer, min_value(0)) })
]);
export type TestingGateOutput = Infer<typeof TestingGateOutput>;

const run_testing_gate = async (
	gate: TestingGate,
	input: TestingGateInput
): Promise<TestingGateOutput> => {
	return input.op === 'wait'
		? { parked: await gate.wait(input.gate) }
		: { released: gate.release(input.gate) };
};

/**
 * `_testing_gate` — drive the gate that the backend's test room and presence authorizers park a
 * `gate:<name>:<rest>` room or set on, so a suite can land an eviction or a close while a request
 * is in flight (`testing/cross_backend/testing_gate.ts`).
 *
 * - `wait` answers `{parked}` once a request is parked on `gate`. When none parks within
 *   `TESTING_GATE_WAIT_TIMEOUT_MS` it refuses with `timeout`, reason
 *   `ERROR_TESTING_GATE_WAIT_TIMEOUT`.
 * - `release` releases every request parked on `gate` now and answers `{released}`.
 */
export const testing_gate_action_spec = {
	method: '_testing_gate',
	kind: 'request_response',
	initiator: 'frontend',
	auth: TESTING_ACTION_AUTH,
	side_effects: false,
	input: TestingGateInput,
	output: TestingGateOutput,
	async: true,
	error_reasons: [ERROR_TESTING_GATE_WAIT_TIMEOUT],
	description:
		"Test-binary only — wait for, or release, the joins, watches, and hold batches the backend's " +
		'test authorizers park on a gate.'
} as const satisfies RequestResponseActionSpec;

/**
 * Build `_testing_gate` over the one gate the backend's test room and presence authorizers park
 * on. Not bundled by `create_testing_actions`: only a backend with those authorizers has
 * anything to park.
 *
 * Have the binary's `reset_state` call `TestingGate.release_all`, so no request stays parked
 * past its test.
 */
export const create_testing_gate_actions = (gate: TestingGate): Array<RpcAction> => [
	rpc_action(testing_gate_action_spec, (input) => run_testing_gate(gate, input))
];

/**
 * Build the room backdoors (`ROOM_TESTING_BACKDOOR_METHODS`) over the registry the backend's
 * room verbs run on. Not bundled by `create_testing_actions`: a backend without
 * rooms has no registry.
 */
export const create_testing_room_actions = (registry: RoomRegistry): Array<RpcAction> => [
	rpc_action(testing_room_evict_action_spec, ({ target, reason }) => registry.evict(target, reason))
];

/** What `_testing_presence_evict` evicts, `PresenceEvictTarget` on the wire. */
export const TestingPresenceEvictTarget = tagged_union('kind', [
	object({ kind: literal('actor'), actor_id: Uuid }),
	object({ kind: literal('actor_in_scope'), actor_id: Uuid, scope: string }),
	object({ kind: literal('actor_in_set'), actor_id: Uuid, set_id: PresenceSetId }),
	object({ kind: literal('set'), set_id: PresenceSetId }),
	object({ kind: literal('scope'), scope: string })
]);
export type TestingPresenceEvictTarget = Infer<typeof TestingPresenceEvictTarget>;

/**
 * A fenced presence eviction's fence: the set whose publish fence it holds, and the gate it
 * parks on while holding it.
 */
export const TestingPresenceEvictFence = object({
	set_id: PresenceSetId,
	gate: TestingGateName
});
export type TestingPresenceEvictFence = Infer<typeof TestingPresenceEvictFence>;

/**
 * `_testing_presence_evict` — call `PresenceRegistry.evict` on the backend's presence registry
 * and answer its `PresenceEvicted` count.
 *
 * With `fence` it acts as a removal in flight. It takes the set's publish fence
 * (`PresenceRegistry.fence`) and parks on the gate. Once the gate is released it evicts, then
 * releases the fence, and only then answers. So don't await it before calling `_testing_gate`
 * to release the gate.
 */
export const testing_presence_evict_action_spec = {
	method: '_testing_presence_evict',
	kind: 'request_response',
	initiator: 'frontend',
	auth: TESTING_ACTION_AUTH,
	side_effects: false,
	input: object({
		target: TestingPresenceEvictTarget,
		reason: EvictReason,
		fence: optional(TestingPresenceEvictFence)
	}),
	output: object({
		holds: pipe(number, safe_integer, min_value(0)),
		watches: pipe(number, safe_integer, min_value(0)),
		pending: pipe(number, safe_integer, min_value(0))
	}),
	async: true,
	description:
		"Test-binary only — evict holds, watches, and work in flight from the backend's presence " +
		'registry, as a consumer does after an authority change commits, optionally holding the ' +
		"set's publish fence parked on a gate first."
} as const satisfies RequestResponseActionSpec;

/**
 * `_testing_presence_withdraw` — call `PresenceRegistry.withdraw` on the backend's presence
 * registry and answer its `PresenceWithdrawn` count. The actor's holds of the set end, and its
 * watches stay.
 */
export const testing_presence_withdraw_action_spec = {
	method: '_testing_presence_withdraw',
	kind: 'request_response',
	initiator: 'frontend',
	auth: TESTING_ACTION_AUTH,
	side_effects: false,
	input: object({ actor_id: Uuid, set_id: PresenceSetId }),
	output: object({
		holds: pipe(number, safe_integer, min_value(0)),
		pending: pipe(number, safe_integer, min_value(0))
	}),
	async: true,
	description:
		"Test-binary only — withdraw an actor's holds of one set of the backend's presence " +
		'registry, keeping its watches, as a consumer does when the actor takes back its hold.'
} as const satisfies RequestResponseActionSpec;

/**
 * `_testing_presence_publish` — send `params` as a `TESTING_PRESENCE_PUBLISHED_METHOD`
 * notification to every watcher of the set (`PresenceRegistry.publish`), or with `actor_ids` to
 * those actors' watches alone (`PresenceRegistry.publish_to_actors`), once per connection.
 * While the set's publish fence is held, the send waits for its release.
 *
 * Answers `sent`, how many connections took the frame: `0` for a set no one watches, or an empty
 * `actor_ids`.
 */
export const testing_presence_publish_action_spec = {
	method: '_testing_presence_publish',
	kind: 'request_response',
	initiator: 'frontend',
	auth: TESTING_ACTION_AUTH,
	side_effects: false,
	input: object({
		set_id: PresenceSetId,
		params: record(unknown),
		actor_ids: optional(array(Uuid))
	}),
	output: object({ sent: pipe(number, safe_integer, min_value(0)) }),
	async: true,
	description:
		"Test-binary only — publish a server notification to a set of the backend's presence " +
		'registry, as a consumer does after a write commits.'
} as const satisfies RequestResponseActionSpec;

/**
 * Build the presence backdoors (`PRESENCE_TESTING_BACKDOOR_METHODS`) over the registry the
 * backend's presence verbs run on. Not bundled by `create_testing_actions`: a backend without
 * presence has no registry.
 *
 * @param gate - the gate `_testing_gate` drives, which a fenced eviction parks on
 */
export const create_testing_presence_actions = (
	registry: PresenceRegistry,
	gate: TestingGate
): Array<RpcAction> => [
	rpc_action(testing_presence_evict_action_spec, async ({ target, reason, fence }) => {
		if (!fence) return registry.evict(target, reason);
		const held = await registry.fence(fence.set_id);
		try {
			await gate.park(fence.gate);
			return registry.evict(target, reason);
		} finally {
			// evicted, then released: a publish waiting on it must find the evicted gone
			held.release();
		}
	}),
	rpc_action(testing_presence_withdraw_action_spec, ({ actor_id, set_id }) =>
		registry.withdraw(actor_id, set_id)
	),
	rpc_action(testing_presence_publish_action_spec, async ({ set_id, params, actor_ids }) => ({
		sent:
			actor_ids === undefined
				? await registry.publish(set_id, TESTING_PRESENCE_PUBLISHED_METHOD, params)
				: await registry.publish_to_actors(
						set_id,
						new Set(actor_ids),
						TESTING_PRESENCE_PUBLISHED_METHOD,
						params
					)
	}))
];

/**
 * `_testing_schema_snapshot` — introspect the live database into a normalized `SchemaSnapshot`.
 * Two backends' snapshots are compared with `assert_schema_snapshots_equal`.
 *
 * `exclude_tables` leaves those tables out, though not their sequences or enum types.
 *
 * A backend on pglet (a TS backend config's `memory://` default) answers with an error when the
 * snapshot holds an index, since pglet's index definitions can't be compared
 * (`query_schema_snapshot`). Run the backend on PostgreSQL.
 */
export const testing_schema_snapshot_action_spec = {
	method: '_testing_schema_snapshot',
	kind: 'request_response',
	initiator: 'frontend',
	auth: TESTING_ACTION_AUTH,
	side_effects: false,
	input: object({ exclude_tables: optional(array(string)) }),
	output: SchemaSnapshot,
	async: true,
	description:
		'Test-binary only — introspect the live schema into a normalized snapshot for cross-impl parity diffing.'
} as const satisfies RequestResponseActionSpec;

/**
 * `_testing_schema_snapshot` on its own, for an in-process mount. `create_testing_actions`
 * bundles it.
 */
export const create_testing_schema_snapshot_action = (): RpcAction =>
	rpc_action(testing_schema_snapshot_action_spec, async (input, ctx) =>
		query_schema_snapshot(ctx.db, { exclude_tables: input.exclude_tables })
	);

/**
 * `_testing_migration_tracker` — dump the `schema_version` tracker rows as a `MigrationTracker`,
 * which `_testing_schema_snapshot` leaves out.
 *
 * It lets a suite assert that two spines record the same migration identity. Two with one schema
 * and different recorded names can't be swapped over one database (`name-divergence-at-N` at
 * boot).
 */
export const testing_migration_tracker_action_spec = {
	method: '_testing_migration_tracker',
	kind: 'request_response',
	initiator: 'frontend',
	auth: TESTING_ACTION_AUTH,
	side_effects: false,
	input: fuz_void,
	output: MigrationTracker,
	async: true,
	description:
		'Test-binary only — dump the schema_version tracker rows as a normalized {namespace, name, ' +
		'sequence, checksum} list for cross-impl migration-identity parity diffing.'
} as const satisfies RequestResponseActionSpec;

/**
 * `_testing_migration_tracker` on its own, for an in-process mount. `create_testing_actions`
 * bundles it.
 */
export const create_testing_migration_tracker_action = (): RpcAction =>
	rpc_action(testing_migration_tracker_action_spec, async (_input, ctx) =>
		query_migration_tracker(ctx.db)
	);

/**
 * `_testing_db_invariants` — run the database invariant statement (`DB_INVARIANTS_SQL`) and
 * answer every violating row, `{rows: [{invariant, row}]}`, unfiltered: the harness drops the
 * invariants its setup excludes. Through it a cross-process setup checks a backend whose
 * database the test process can't reach (`memory://`).
 *
 * Compare rows as objects: the spines order a row's keys differently.
 */
export const testing_db_invariants_action_spec = {
	method: '_testing_db_invariants',
	kind: 'request_response',
	initiator: 'frontend',
	auth: TESTING_ACTION_AUTH,
	side_effects: false,
	input: fuz_void,
	output: DbInvariantRows,
	async: true,
	description:
		'Test-binary only — run the database invariant statement and answer every violating row ' +
		'for the per-test invariant check.'
} as const satisfies RequestResponseActionSpec;

/**
 * `_testing_db_invariants` on its own, for an in-process mount. `create_testing_actions` bundles
 * it.
 */
export const create_testing_db_invariants_action = (): RpcAction =>
	rpc_action(testing_db_invariants_action_spec, async (_input, ctx) => ({
		rows: await query_db_invariant_rows({ db: ctx.db })
	}));

/** The shortest expiry `_testing_shorten_credential_expiry` sets, in seconds from now. */
export const TESTING_SHORTEN_CREDENTIAL_EXPIRY_MIN_SECONDS = 1;

/**
 * The longest expiry `_testing_shorten_credential_expiry` sets, in seconds
 * from now — a minute: the action exists to make a deadline arrive inside a
 * test.
 */
export const TESTING_SHORTEN_CREDENTIAL_EXPIRY_MAX_SECONDS = 60;

/**
 * The new expiry: `$2` seconds from now, unless the row is due sooner. An eternal token
 * (`NULL`) gets the near expiry too.
 */
const SHORTEN_EXPIRES_AT_SQL =
	"LEAST(COALESCE(expires_at, 'infinity'::timestamptz), NOW() + ($2::int4 * INTERVAL '1 second'))";

/**
 * `_testing_shorten_credential_expiry` — pull the expiry of every `auth_session` and `api_token`
 * row of an account in to `seconds` from now, so a suite can watch a WebSocket or an audit stream
 * close at its credential's deadline (`ResolvedAuth.credential_deadline`) without waiting out a
 * real lifetime.
 *
 * Call it before the open: a connection reads its deadline when its credential resolves.
 *
 * It only shortens. An eternal token gains an expiry, and a row due sooner, or expired already,
 * keeps its own. The answer counts every session and API token the account has, those that kept
 * their expiry included.
 *
 * Not bundled by `create_testing_actions`: append it with
 * `create_testing_shorten_credential_expiry_action`.
 */
export const testing_shorten_credential_expiry_action_spec = {
	method: '_testing_shorten_credential_expiry',
	kind: 'request_response',
	initiator: 'frontend',
	auth: TESTING_ACTION_AUTH,
	side_effects: true,
	input: object({
		account_id: Uuid,
		seconds: meta(
			pipe(
				number,
				safe_integer,
				min_value(TESTING_SHORTEN_CREDENTIAL_EXPIRY_MIN_SECONDS),
				max_value(TESTING_SHORTEN_CREDENTIAL_EXPIRY_MAX_SECONDS)
			),
			{
				description:
					'Seconds from now the credentials expire, unless already due sooner — this ' +
					'backdoor can only shorten a credential, never extend it.'
			}
		)
	}),
	output: object({
		sessions: pipe(number, safe_integer, min_value(0)),
		api_tokens: pipe(number, safe_integer, min_value(0))
	}),
	async: true,
	description:
		"Test-binary only — pull an account's session and API token expiries in to seconds from " +
		'now (shorten-only), for the cross-impl credential-deadline cases.'
} as const satisfies RequestResponseActionSpec;

/**
 * The writes behind `_testing_shorten_credential_expiry`, for a caller with a `Db`. Only the
 * action's input holds `seconds` to a range: a negative one expires the credentials.
 *
 * @param seconds - the new expiry's offset from the database's `NOW()`, for a row not due sooner
 * @returns how many sessions and API tokens the account has, those that
 *   kept their expiry included
 * @mutates `auth_session` and `api_token` - the account's rows' `expires_at`
 */
export const query_shorten_credential_expiry = async (
	db: Db,
	account_id: string,
	seconds: number
): Promise<{ sessions: number; api_tokens: number }> => {
	const params = [account_id, seconds];
	const sessions = await db.query<{ id: string }>(
		`UPDATE auth_session SET expires_at = ${SHORTEN_EXPIRES_AT_SQL} WHERE account_id = $1 RETURNING id`,
		params
	);
	const api_tokens = await db.query<{ id: string }>(
		`UPDATE api_token SET expires_at = ${SHORTEN_EXPIRES_AT_SQL} WHERE account_id = $1 RETURNING id`,
		params
	);
	return { sessions: sessions.length, api_tokens: api_tokens.length };
};

export const create_testing_shorten_credential_expiry_action = (): RpcAction =>
	rpc_action(testing_shorten_credential_expiry_action_spec, async (input, ctx) =>
		query_shorten_credential_expiry(ctx.db, input.account_id, input.seconds)
	);

/**
 * `_testing_action_manifest` — dump the backend's live RPC method set as a normalized
 * `ActionManifest`, one `ActionManifestEntry` per method. Two backends' manifests are compared
 * with `assert_action_manifests_equal`.
 *
 * Not bundled by `create_testing_actions`, which can't see every mounted method: append it with
 * `create_testing_action_manifest_action`.
 */
export const testing_action_manifest_action_spec = {
	method: '_testing_action_manifest',
	kind: 'request_response',
	initiator: 'frontend',
	auth: TESTING_ACTION_AUTH,
	side_effects: false,
	input: fuz_void,
	output: ActionManifest,
	async: true,
	description:
		'Test-binary only — dump the live RPC registry as a normalized ' +
		'{method, input, auth, side_effects, rate_limit} manifest for cross-impl method-set + ' +
		'auth-shape parity diffing.'
} as const satisfies RequestResponseActionSpec;

/**
 * The protocol methods (`heartbeat` / `cancel` / `peer/ping`), which the
 * `_testing_action_manifest` dump leaves out (`testing/cross_backend/action_manifest.ts`).
 */
const PROTOCOL_METHODS: ReadonlySet<string> = new Set(
	protocol_action_specs.map((spec) => spec.method)
);

/**
 * Build `_testing_action_manifest` over a backend's full live RPC mount. Append it last: the
 * manifest is computed here, from `mounted` less the protocol methods and from this action's own
 * spec, so a method mounted later isn't listed.
 *
 * @param mounted - every other action on the backend's live RPC mount
 * @param ws_only - the domain actions only its WebSocket endpoint serves (the room and presence
 *   verbs), listed with `transport: 'ws'`
 */
export const create_testing_action_manifest_action = (
	mounted: ReadonlyArray<RpcAction>,
	ws_only: ReadonlyArray<RpcAction> = []
): RpcAction => {
	const manifest = build_action_manifest(
		[
			...mounted.map((action) => action.spec).filter((spec) => !PROTOCOL_METHODS.has(spec.method)),
			testing_action_manifest_action_spec
		],
		ws_only.map((action) => action.spec)
	);
	return rpc_action(testing_action_manifest_action_spec, async () => manifest);
};

export interface CreateTestingActionsOptions {
	/**
	 * The `DaemonTokenState` instance the daemon-token middleware reads.
	 * `_testing_reset` points its `keeper_account_id` at the keeper it seeds once
	 * its transaction commits, so a reset that rolls back keeps the previous one.
	 */
	readonly daemon_token_state: DaemonTokenState;
	/**
	 * Clears the consumer's own state, at the start of `_testing_reset`. The
	 * previous test's accounts and actors still exist, so a domain table with a
	 * restricting FK to `actor` or `account` empties before the auth wipe deletes
	 * what it references. The fresh keeper doesn't exist yet.
	 *
	 * Run its queries on `db`, the reset's transaction. The in-memory drivers
	 * (pglet, PGlite) have one connection, so a query on the backend's own `Db`
	 * waits forever for this transaction to end.
	 *
	 * A throw fails the reset, and the caller gets a JSON-RPC error. The database
	 * rolls back, but whatever the callback cleared in memory stays cleared.
	 */
	readonly reset_state?: (db: Db) => Promise<void> | void;
}

/**
 * Build the bundled `_testing_*` actions, for a test binary's registry. The module comment lists
 * the ones it leaves out.
 */
export const create_testing_actions = (
	deps: AppDeps,
	options: CreateTestingActionsOptions
): Array<RpcAction> => {
	const { daemon_token_state, reset_state } = options;
	const log = deps.log;
	return [
		rpc_action(testing_reset_action_spec, async (input, ctx) => {
			log.info('[_testing_reset] resetting domain + auth state + re-seeding keeper');

			// 1. The consumer's state, before the auth rows it may reference
			//    (`CreateTestingActionsOptions.reset_state`).
			if (reset_state) await reset_state(ctx.db);

			// 2. Every auth row and the singletons, the previous keeper included,
			//    so a test that changes its password or revokes its credentials
			//    can't leak into the next.
			await reset_auth_state(ctx.db);

			// 3. `bootstrap_lock` as `bootstrap_account` leaves it, since the
			//    keeper is seeded next.
			await ctx.db.query('UPDATE bootstrap_lock SET bootstrapped = true WHERE id = 1');

			// 4. The fresh keeper, through the primitive in-process tests use, so
			//    both modes write the same rows.
			const keeper = await create_test_account_with_credentials({
				db: ctx.db,
				keyring: deps.keyring,
				password: deps.password,
				password_value: DEFAULT_TEST_PASSWORD,
				roles: [...new Set([...DEFAULT_TEST_KEEPER_ROLES, ...(input.extra_keeper_roles ?? [])])]
			});
			await ctx.db.query(RESET_SESSION_CLOCK_STAMP_SQL, [keeper.account.id]);

			// 5. Point the daemon-token cache at the new keeper, since the
			//    middleware never re-reads it. After the commit, so a reset that
			//    rolls back (a failing extra seed, a failed COMMIT) leaves the cache
			//    on the keeper still in the database, and the next reset can
			//    authenticate.
			const keeper_account_id = keeper.account.id;
			emit_after_commit(ctx, () => {
				daemon_token_state.keeper_account_id = keeper_account_id;
			});

			// 6. The extra accounts.
			const extras: Array<SeededAccount> = [];
			for (const spec of input.extra_accounts ?? []) {
				const seeded = await create_test_account_with_credentials({
					db: ctx.db,
					keyring: deps.keyring,
					password: deps.password,
					username: spec.username,
					password_value: spec.password_value ?? DEFAULT_TEST_PASSWORD,
					roles: spec.roles
				});
				await ctx.db.query(RESET_SESSION_CLOCK_STAMP_SQL, [seeded.account.id]);
				extras.push(to_seeded_account(seeded));
			}

			// 7. The keeper's extra actors, seeded at the wall clock so they sort
			//    after its bootstrap actor in insert order
			//    (`create_test_extra_actor`), as on the Rust spine
			//    (`query_create_actor_with_clock_timestamp`).
			const extra_actors: Array<{ id: Uuid; name: string }> = [];
			for (const name of input.extra_actors ?? []) {
				const seeded_actor = await create_test_extra_actor(ctx.db, keeper.account.id, name);
				extra_actors.push({ id: seeded_actor.id, name: seeded_actor.name });
			}

			return { ...to_seeded_account(keeper), extra_accounts: extras, extra_actors };
		}),
		rpc_action(testing_mint_session_action_spec, async (input, ctx) => {
			const { session_cookie } = await mint_test_session({
				db: ctx.db,
				keyring: deps.keyring,
				account_id: input.account_id,
				expires_in_seconds: input.expires_in_seconds
			});
			return { session_cookie };
		}),
		rpc_action(testing_put_fact_action_spec, async (input, ctx) => {
			const bytes = new TextEncoder().encode(input.content);
			const hash = fact_hash_bytes(bytes);
			await query_put_fact(
				{ db: ctx.db },
				{
					hash,
					bytes: input.external_url === undefined ? bytes : null,
					external_url: input.external_url ?? null,
					content_type: input.content_type ?? null,
					size: bytes.length
				}
			);
			// the holder row, on a dedup hit too (`PgFactStore`'s put records it the
			// same way); an unknown actor fails the FK
			if (input.holder !== undefined) {
				await query_put_fact_holder({ db: ctx.db }, input.holder, hash);
			}
			return { hash };
		}),
		create_testing_drain_effects_action(deps),
		create_testing_flood_notifications_action(),
		create_testing_schema_snapshot_action(),
		create_testing_migration_tracker_action(),
		create_testing_db_invariants_action()
	];
};
