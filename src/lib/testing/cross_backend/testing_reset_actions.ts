import '../assert_dev_env.ts';

/**
 * Test-binary RPC actions for cross-process integration tests.
 *
 * The daemon-token-authed actions bundled by `create_testing_actions`:
 * **`_testing_reset`** (DB wipe + keeper re-seed), **`_testing_drain_effects`**
 * (effects barrier), **`_testing_mint_session`** (forge an
 * expired-by-construction server-side session on any account, a dead session
 * no wire path leaves — the database-invariant twin check's session on a
 * deleted account), **`_testing_put_fact`** (seed an embedded fact for the fact-serving
 * suite), **`_testing_schema_snapshot`** (introspect the live schema for
 * cross-impl parity diffing against a Rust backend's `fuz_db` snapshot),
 * **`_testing_migration_tracker`** (dump the `schema_version` tracker rows for
 * cross-impl migration-identity parity — the provenance half the snapshot gate
 * excludes by design), **`_testing_db_invariants`** (run the database
 * invariant statement for the per-test check), and
 * **`_testing_flood_notifications`** (queue a burst
 * of notifications onto the caller's own WebSocket connection, to push its
 * outbound queue past its byte budget).
 *
 * Two further daemon-token actions live here but are **not** bundled by
 * `create_testing_actions`, and are appended at the full-mount layer
 * (`build_full_spine_rpc_actions`) instead: **`_testing_action_manifest`**
 * (dump the live RPC registry for cross-impl method-set + auth-shape parity —
 * it must enumerate *every* mounted method, so it goes where the complete list
 * exists) and **`_testing_shorten_credential_expiry`** (pull an account's
 * credential expiries in to seconds from now, shorten-only, for the
 * credential-deadline cases) — the latter kept out of the bundle so a consumer
 * whose Rust binary doesn't mount its mirror keeps a green manifest gate.
 * `_testing_origin_check`, mounted the same way, lives in the hono-free
 * `testing_origin_check.ts`.
 *
 * `_testing_reset` — full DB wipe + keeper re-seed + optional
 * secondary-account seeding. The
 * handler first fires the consumer-supplied domain-state callback (domain
 * rows depend on auth rows, so a domain table with a restricting FK to
 * `actor` empties before the rows it references go), then wipes every
 * auth-namespace row (no keeper-preserve filter),
 * flips `bootstrap_lock` back to its post-bootstrap shape, seeds a
 * fresh keeper account inline (reusing `create_test_account_with_credentials`
 * so cross-process matches in-process write semantics), queues the
 * daemon-token cache refresh to point at the new keeper once the reset
 * commits, and seeds any caller-requested `extra_accounts` (also
 * direct-inserted at this setup step). The
 * new keeper + secondary credentials return as the action output so
 * the per-test fixture closes over them.
 *
 * In-process and cross-process keeper lifetimes match: both modes run
 * against a freshly bootstrapped keeper per test, so mutation-cascade
 * tests (password change, revoke-all, hardcoded-username signup
 * uniqueness) and direct keeper-vs-admin probes work uniformly
 * cross-process.
 *
 * **Keeper ≠ admin.** The `keeper` and `admin` roles are independent.
 * Keeper authorizes daemon-token / bootstrap paths; admin authorizes
 * the user-facing admin RPC surface. `_testing_reset` seeds the keeper
 * account with `[ROLE_KEEPER, ROLE_ADMIN]` by default — matching the
 * production `bootstrap_account` flow — plus any roles passed via
 * `extra_keeper_roles`. Tests probing the keeper-vs-admin separation
 * (a keeper-only account must 403 on admin RPCs) declare a secondary
 * via `extra_accounts: [{username, roles: [ROLE_KEEPER]}]` so the
 * account is seeded at this same bootstrap-equivalent step.
 *
 * **No free-form runtime bypass.** There is no action for arbitrary
 * direct role grants: a runtime bypass would let tests skip the
 * production consent flow's side-effects (audit emit, WS fan-out) and
 * silently mask bugs in those paths. The bypass that does exist —
 * `extra_accounts` — is framed as bootstrap-time seeding, the same
 * shape `bootstrap_account` itself uses to grant the initial
 * `KEEPER` + `ADMIN` pair. Tests that want a role on a *post-bootstrap*
 * account must route through `role_grant_offer_create` +
 * `role_grant_offer_accept` (the production path); they observe the
 * full event chain.
 *
 * Production safety: this module lives under `cross_backend/` and starts
 * with `import '../assert_dev_env.ts';` — production bundles either
 * tree-shake the module out or throw at startup. The Rust mirror
 * (`fuz_testing` crate) ships a parallel action; `cargo xtask
 * check-release` blocks `fuz_testing` from entering production dep
 * graphs.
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
 * a list ordered by it (`admin_session_list`) would break the tie by the
 * random session hash — a different order per run and per spine. Stamped in
 * seed order, they list the same on both. The Rust reset runs this statement
 * byte for byte (`fuz_testing::testing_reset`); the actor twin is
 * `create_test_extra_actor`.
 */
export const RESET_SESSION_CLOCK_STAMP_SQL =
	'UPDATE auth_session SET created_at = clock_timestamp() WHERE account_id = $1';

/**
 * The `_testing_reset` action spec.
 *
 * Input:
 * - `extra_keeper_roles` — roles to grant the fresh keeper *in addition
 *   to* `[ROLE_KEEPER, ROLE_ADMIN]` (matching production bootstrap).
 * - `extra_accounts` — additional accounts to seed at this same
 *   bootstrap-equivalent step. Each entry's `roles` are direct-granted
 *   (bypassing offer/accept) because the seed is *part of bootstrap*,
 *   not a post-bootstrap action. Use this for accounts whose required
 *   roles aren't admin-grantable via offer/accept (e.g. `ROLE_KEEPER`,
 *   whose `RoleSpec.grant_paths` is bootstrap-only). For
 *   admin-grantable roles, prefer `fixture.create_account({roles})`
 *   (offer/accept production path).
 *
 * Output: keeper credentials plus a parallel array of seeded
 * `extra_accounts` (same order as input). The per-test fixture closes
 * over the returned values; subsequent calls in the same test see the
 * fresh keeper and any requested secondaries.
 *
 * `auth` gates on the daemon-token credential — the keeper holds it
 * exclusively. The action is internally privileged (it runs direct
 * DB writes the production wire never exposes); daemon-token auth is
 * the structural fence.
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
		/**
		 * Additional actor names to seed on the **keeper** account, beyond
		 * its single bootstrap actor. Drives the multi-actor `acting`
		 * selector branches (omitted `acting` + >1 actor ⇒ `actor_required`
		 * with the `available[]` list) that are otherwise unreachable
		 * cross-process — account creation only ever mints one actor, and no
		 * production wire path adds a second. Bootstrap-cradle seeding, same
		 * rationale as `extra_accounts`.
		 */
		extra_actors: optional(array(string))
	}),
	output: object({
		...SeededAccountShape.def,
		extra_accounts: array(SeededAccountShape),
		/** The keeper's additional actors (from input `extra_actors`), in order. */
		extra_actors: array(object({ id: Uuid, name: string }))
	}),
	async: true,
	description:
		'Test-binary only — wipe auth tables, re-bootstrap a fresh keeper (+ optional extras), fire the domain-state reset.'
} as const satisfies RequestResponseActionSpec;

/**
 * `_testing_drain_effects` — await in-flight fire-and-forget work so a
 * following `audit_log_list` or database read is authoritative. The
 * deterministic barrier the cross-backend conformance suite uses in place of
 * a poll/sleep before asserting on audit rows.
 *
 * The handler waits, repeating until both are empty, for the effect flushes
 * on `AppDeps.request_tracker` (`RequestTracker.drain_flushes`: each
 * request's eager `pending_effects` — the bearer leg's token touch among
 * them — and its post-commit thunks) and for the pool writes of
 * `AppDeps.audit` (`AuditEmitter.drain_inflight`) — a thunk can start an
 * audit write, and a write's listener fan-out runs in a thunk. It matters
 * whatever the transport: both test binaries settle an **HTTP** answer's
 * effects before it responds (the TS binary through
 * `await_pending_effects: true`, the Rust stub through its
 * `await_background_writes_layer`), but a **WS** mutation is answered
 * before its effects flush (reply-then-close for a self-revocation), so its
 * audit write or post-commit effect can still be running when the caller
 * reads the reply. The Rust spine awaits the same work on its one tracker,
 * `BackgroundWrites`.
 *
 * Covered: every flush and `emit` that started before the drain was
 * dispatched, and any started while it waits. Not a handler still running —
 * the drain's own request is one, and its flush starts only after it answers
 * — nor work that starts after the drain resolves.
 *
 * `auth` gates on the daemon-token credential, matching `_testing_reset`.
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
		'Test-binary only — await in-flight fire-and-forget writes so a following audit_log_list or database read is authoritative.'
} as const satisfies RequestResponseActionSpec;

/**
 * `_testing_mint_session` — mint an expired-by-construction server-side
 * session for an existing account and return its signed cookie value.
 *
 * `expires_in_seconds` is **constrained negative** (a safe integer at most `-1`)
 * so the action is structurally incapable of minting a *usable* session: it
 * can only produce an already-backdated, already-dead `auth_session` row. The
 * daemon-token gate + loopback binding already fence the backdoor, but the
 * negative constraint is the make-impossible-states floor — even a misuse
 * can't forge a valid session for an arbitrary `account_id`. The Rust mirror
 * (`fuz_testing::create_testing_mint_session_action_spec`) enforces the same
 * floor.
 *
 * The minted `auth_session` row's `expires_at` is backdated while the
 * returned cookie's own signed payload stays valid (future). Cross-process
 * auth resolution therefore passes the
 * cookie-payload gate (`parse_session_from_cookies`) and is refused by the authoritative
 * DB-row gate (`query_session_get_valid` — `WHERE expires_at > NOW()`) —
 * the gate the in-process payload-expiry tests never reach. It forges a dead
 * session no wire path leaves (the database-invariant twin check's session on
 * a deleted account); a session that lived and then expired is the
 * `expired_session` principal's, over `_testing_shorten_credential_expiry`.
 *
 * `auth` gates on the daemon-token credential, matching `_testing_reset` —
 * effectively keeper-only. Like its siblings the action is internally
 * privileged (a direct `auth_session` insert the production wire never
 * exposes); daemon-token auth is the structural fence and the module's
 * `assert_dev_env` import (TS) plus the Rust `cargo xtask check-release`
 * dep-graph audit keep the `_testing_` surface out of every shipped build.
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
	/** The backend's request tracker, whose effect flushes the action awaits. */
	request_tracker: Pick<RequestTracker, 'drain_flushes' | 'flush_count'>;
	/** The backend's emitter, whose in-flight pool writes the action awaits. */
	audit: Pick<AuditEmitter, 'drain_inflight' | 'inflight_count'>;
}

/**
 * Build the standalone `_testing_drain_effects` action over the backend's
 * deps — the tracker its requests are held on and the emitter its handlers
 * emit through. Mount it on any test endpoint whose suite asserts on audit
 * rows or effects (the spine binary bundles it via `create_testing_actions`;
 * in-process suites mount it directly). Answers `{ok: true}`.
 *
 * @param deps - the backend's `request_tracker` and `audit`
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
 * `_testing_put_fact` — seed an **embedded** fact (`fact.bytes`) for the
 * cross-process fact-serving suite, which drives over real HTTP and has no
 * `PgFactStore` to call. Hashes the UTF-8 `content` (blake3, via
 * `fact_hash_bytes` — the same hash the Rust `_testing_put_fact` computes),
 * inserts the row idempotently, and returns `{hash}`. `holder` names the actor
 * the put is on behalf of — recorded in `fact_holder` (deduplicated puts
 * included), as a real upload records its uploader, so the suites can drive
 * cell ref admission; absent, the put is a system put with no holder. The
 * referencing cell is seeded separately via the `cell_create` RPC. Embedded is
 * enough for the authz assertions (cell-scoped admit, cross-owner-no-leak,
 * 404-mask, bare-hash admin-only); external / X-Accel parity stays covered by
 * the forge's own gate. `external_url`, when given, writes the row the way a
 * writer past the store could — no bytes, that URL verbatim, unvalidated — so
 * the suite can prove a serve refuses a URL that is not its hash's own address.
 *
 * `auth` gates on the daemon-token credential, matching `_testing_reset` — the
 * action does a direct `fact` insert the production wire never exposes. The
 * Rust mirror is `fuz_testing::create_testing_put_fact_action_spec`.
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
 * The most notifications one `_testing_flood_notifications` call queues.
 * Empty ones at this count are charged more than
 * `DEFAULT_WS_OUTBOUND_QUEUE_BYTES` between them — each frame's envelope and
 * its overhead — so a burst of tiny frames can overflow a connection on a
 * default transport too. Same value as the Rust spine's.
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
 * `_testing_flood_notifications` — queue a burst of notifications onto the
 * **caller's own WebSocket connection**, all in one synchronous run, so a suite
 * driving the server from outside can push a connection's outbound queue past
 * its byte budget deterministically — without a second producer, and whether
 * or not its client is reading: the connection's write pump gets no turn while
 * the handler runs, so the burst waits at once. Past the budget the server
 * closes the socket with `WS_CLOSE_OUTBOUND_OVERFLOW`.
 *
 * Each notification is
 * `{"jsonrpc":"2.0","method":"_testing_flood","params":{"index":<i>,"payload":"<size × 'x'>"}}`
 * with `index` counting from 0, so every frame is a little longer than `size`
 * bytes and a client can tell which frames reached it.
 *
 * The result is `{queued: count}` — the number asked for, not the number that
 * fit: when the burst overflows the queue the connection is closed and this
 * response is never written. A burst that fits arrives in order, ahead of the
 * response.
 *
 * A call past `TESTING_FLOOD_MAX_COUNT`, `TESTING_FLOOD_MAX_SIZE`, or
 * `TESTING_FLOOD_MAX_TOTAL_BYTES` (`count` × `size`) is refused with
 * `invalid_params` and queues nothing. Over HTTP there is no connection to
 * queue onto, so the call is refused with `invalid_params`, reason
 * `ERROR_TESTING_FLOOD_NO_CONNECTION`, rather than answering as though it had
 * flooded something.
 *
 * `auth` gates on the daemon-token credential, matching `_testing_reset`. The
 * Rust mirror is `fuz_testing::create_testing_flood_notifications_action_spec`.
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
 * Build the standalone `_testing_flood_notifications` action (see the spec
 * doc). The spine binary bundles it via `create_testing_actions`; mount it
 * directly on an in-process WS endpoint whose suite drives an outbound
 * overflow.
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

/**
 * What `_testing_room_evict` evicts — `RoomEvictTarget` on the wire, a
 * `tagged_union` on `kind` of strict objects.
 */
export const TestingRoomEvictTarget = tagged_union('kind', [
	object({ kind: literal('actor'), actor_id: Uuid }),
	object({ kind: literal('actor_in_scope'), actor_id: Uuid, scope: string }),
	object({ kind: literal('actor_in_room'), actor_id: Uuid, room_id: RoomId }),
	object({ kind: literal('room'), room_id: RoomId }),
	object({ kind: literal('scope'), scope: string })
]);
export type TestingRoomEvictTarget = Infer<typeof TestingRoomEvictTarget>;

/**
 * `_testing_room_evict` — call the backend's room registry's `evict`, as a
 * consumer does after its own authority change commits, so the cross suites
 * pin eviction on both spines without a consumer's domain to drive it. The
 * answer is the registry's `RoomEvicted` count: the seats and watches it
 * removed and the joins and watches in flight it reached.
 *
 * Without side effects, like the room verbs: the registry is memory, so no
 * transaction opens. `auth` gates on the daemon-token credential, matching
 * `_testing_reset`. The Rust mirror is
 * `fuz_testing::create_testing_room_action_specs`.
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

/** A gate backdoor's input, `{gate, op}`, strict: `gate` a gate's name. */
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

/** Run a gate backdoor's `op` on `gate` (`testing_gate.ts`). */
const run_testing_gate = async (
	gate: TestingGate,
	input: TestingGateInput
): Promise<TestingGateOutput> => {
	return input.op === 'wait'
		? { parked: await gate.wait(input.gate) }
		: { released: gate.release(input.gate) };
};

/**
 * `_testing_gate` — drive the gate the backend's test room and presence
 * authorizers park a `gate:<name>:<rest>` room or set on (`testing_gate.ts`):
 * `wait` answers `{parked}` once a join, watch, or hold batch is parked on
 * `gate`, refusing `timeout` (`ERROR_TESTING_GATE_WAIT_TIMEOUT`) past
 * `TESTING_GATE_WAIT_TIMEOUT_MS`; `release` releases every one parked on it
 * now and answers `{released}`. So the rooms and presence suites land an
 * eviction, a leave, a move, a withdrawal, or a close while a request is in
 * flight on both spines.
 *
 * Without side effects: the gate is memory. `auth` gates on the daemon-token
 * credential, matching `_testing_reset`. The Rust mirror is
 * `fuz_testing::create_testing_gate_action_spec`.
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
 * Build the gate backdoor, `_testing_gate` (`TESTING_GATE_BACKDOOR_METHODS`),
 * over the one gate the backend's test room and presence authorizers
 * (`create_test_room_authorize`, `create_test_presence_authorize`) park on.
 * Not bundled by `create_testing_actions`: a backend without rooms or presence
 * has nothing to park, so the full-mount layer (`build_full_spine_rpc_actions`)
 * appends it once beside their backdoors, and releases the gate on its reset.
 * The Rust mirror is `fuz_testing::create_testing_gate_action_spec`.
 *
 * @param gate - the gate the test authorizers park on
 * @returns the gate backdoor's actions, in `TESTING_GATE_BACKDOOR_METHODS`' order
 */
export const create_testing_gate_actions = (gate: TestingGate): Array<RpcAction> => [
	rpc_action(testing_gate_action_spec, (input) => run_testing_gate(gate, input))
];

/**
 * Build the room backdoors, `_testing_room_evict`
 * (`ROOM_TESTING_BACKDOOR_METHODS`), over the registry the backend's room verbs
 * run on. Not bundled by `create_testing_actions`: a backend without rooms has
 * no registry to drive, so the full-mount layer (`build_full_spine_rpc_actions`)
 * appends them beside its room verbs; `_testing_gate`
 * (`create_testing_gate_actions`) lands an eviction while a join or watch is in
 * flight. The Rust mirror is `fuz_testing::create_testing_room_action_specs`.
 *
 * @param registry - the backend's room registry
 * @returns the room backdoors' actions, in `ROOM_TESTING_BACKDOOR_METHODS`' order
 */
export const create_testing_room_actions = (registry: RoomRegistry): Array<RpcAction> => [
	rpc_action(testing_room_evict_action_spec, ({ target, reason }) => registry.evict(target, reason))
];

/**
 * What `_testing_presence_evict` evicts — `PresenceEvictTarget` on the wire, a
 * `tagged_union` on `kind` of strict objects.
 */
export const TestingPresenceEvictTarget = tagged_union('kind', [
	object({ kind: literal('actor'), actor_id: Uuid }),
	object({ kind: literal('actor_in_scope'), actor_id: Uuid, scope: string }),
	object({ kind: literal('actor_in_set'), actor_id: Uuid, set_id: PresenceSetId }),
	object({ kind: literal('set'), set_id: PresenceSetId }),
	object({ kind: literal('scope'), scope: string })
]);
export type TestingPresenceEvictTarget = Infer<typeof TestingPresenceEvictTarget>;

/**
 * A fenced presence eviction's fence, `{set_id, gate}`, strict: the set whose
 * publish fence it holds, and the gate it parks on while holding it.
 */
export const TestingPresenceEvictFence = object({
	set_id: PresenceSetId,
	gate: TestingGateName
});
export type TestingPresenceEvictFence = Infer<typeof TestingPresenceEvictFence>;

/**
 * `_testing_presence_evict` — call the backend's presence registry's `evict`,
 * as a consumer does after its own authority change commits, so the cross
 * suites pin eviction on both spines without a consumer's domain to drive it.
 * The answer is the registry's `PresenceEvicted` count: the holds and watches
 * it removed and the holds and watches in flight it reached.
 *
 * With `fence` it is a removal in flight: it acquires the set's publish fence
 * (`PresenceRegistry.fence`), parks on the gate until `_testing_gate` releases
 * it, then evicts and only then releases the fence, as a consumer's removal
 * holds it from inside its transaction to its eviction, so a cross case
 * publishes while it is held.
 *
 * Without side effects, like the presence verbs: the registry is memory, so no
 * transaction opens. `auth` gates on the daemon-token credential, matching
 * `_testing_reset`. The Rust mirror is
 * `fuz_testing::create_testing_presence_action_specs`.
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
 * `_testing_presence_withdraw` — call the backend's presence registry's
 * `withdraw`, as a consumer does when an actor takes back a hold it chose, so
 * the cross suites pin withdrawal (the holds end, each told `withdrawn`; the
 * watches stay) on both spines without a consumer's domain to drive it. The
 * answer is the registry's `PresenceWithdrawn` count: the holds it removed and
 * the holds in flight it refused.
 *
 * Without side effects, like the presence verbs: the registry is memory, so no
 * transaction opens. `auth` gates on the daemon-token credential, matching
 * `_testing_reset`. The Rust mirror is
 * `fuz_testing::create_testing_presence_action_specs`.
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
 * `_testing_presence_publish` — call the backend's presence registry's
 * `publish` with `TESTING_PRESENCE_PUBLISHED_METHOD` and `params` as given, or
 * its `publish_to_actors` when the call names `actor_ids`, as a consumer does
 * after its own write commits, so the cross suites pin who a publish reaches
 * (every watch, or the named actors' alone, once per connection, no hold, and
 * no one evicted before it) on both spines without a consumer's domain to
 * drive it. The answer is `sent`, how many connections took the frame (`0` for
 * a set no one watches, or an empty `actor_ids`).
 *
 * Without side effects, like the presence verbs: the registry is memory, so no
 * transaction opens. `auth` gates on the daemon-token credential, matching
 * `_testing_reset`. The Rust mirror is
 * `fuz_testing::create_testing_presence_action_specs`.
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
 * Build the presence backdoors, `_testing_presence_evict`,
 * `_testing_presence_withdraw`, and `_testing_presence_publish`
 * (`PRESENCE_TESTING_BACKDOOR_METHODS`), over the registry the backend's
 * presence verbs run on, and the gate its test authorizers park on, which a
 * fenced eviction parks on too (see each spec's doc). Not bundled by
 * `create_testing_actions`: a backend without presence has no registry to
 * drive, so the full-mount layer (`build_full_spine_rpc_actions`) appends them
 * beside its presence verbs; `_testing_gate` (`create_testing_gate_actions`)
 * lands one while a batch is in flight. The Rust mirror is
 * `fuz_testing::create_testing_presence_action_specs`.
 *
 * @param registry - the backend's presence registry
 * @param gate - the gate a fenced eviction parks on
 * @returns the presence backdoors' actions, in `PRESENCE_TESTING_BACKDOOR_METHODS`' order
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
 * `_testing_schema_snapshot` — introspect the live database into a normalized
 * `SchemaSnapshot` for cross-impl parity diffing. The cross-backend harness
 * calls this on each backend, then `assert_schema_snapshots_equal`s the
 * results (a Rust backend answers from `fuz_db::query_schema_snapshot`; the
 * shapes match by design). Optional `exclude_tables` drops documented
 * divergences from both sides before comparison.
 *
 * A backend running on pglet (a TS backend config's `memory://` default)
 * answers with an error when its schema holds an index: the snapshot exists
 * to be compared, and pglet's index definitions omit the modifiers a
 * comparison needs (`query_schema_snapshot`). Run the backend on PostgreSQL.
 *
 * `auth` gates on the daemon-token credential, matching `_testing_reset`.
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
 * Build the standalone `_testing_schema_snapshot` action. No deps —
 * introspects `ctx.db` via `query_schema_snapshot`. Bundled by
 * `create_testing_actions`; mount directly for in-process use.
 */
export const create_testing_schema_snapshot_action = (): RpcAction =>
	rpc_action(testing_schema_snapshot_action_spec, async (input, ctx) =>
		query_schema_snapshot(ctx.db, { exclude_tables: input.exclude_tables })
	);

/**
 * `_testing_migration_tracker` — dump the `schema_version` tracker rows as a
 * normalized `MigrationTracker` (`[{namespace, name, sequence, checksum}]`) for
 * cross-impl migration-identity diffing. The provenance half of
 * `_testing_schema_snapshot`: where that captures the resulting *schema*
 * (and excludes the tracker by design), this captures the tracker *itself*,
 * so the cross-backend harness can assert the two spines record byte-identical
 * migration identity. This closes the gap that let the cell/fact
 * migration-name divergence reach the visiones cutover undetected
 * (`name-divergence-at-N` — same schema, divergent recorded names).
 *
 * `auth` gates on the daemon-token credential, matching `_testing_reset`. The
 * Rust mirror is `fuz_testing::create_testing_migration_tracker_action_spec`.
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
 * Build the standalone `_testing_migration_tracker` action. No deps — reads
 * `ctx.db`'s `schema_version` via `query_migration_tracker`. Bundled by
 * `create_testing_actions`; mount directly for in-process use.
 */
export const create_testing_migration_tracker_action = (): RpcAction =>
	rpc_action(testing_migration_tracker_action_spec, async (_input, ctx) =>
		query_migration_tracker(ctx.db)
	);

/**
 * `_testing_db_invariants` — run the database invariant statement
 * (`DB_INVARIANTS_SQL`, the one `db_invariants.sql` holds) and answer every
 * violating row, `{rows: [{invariant, row}]}`, unfiltered: the harness drops
 * the invariants its setup excludes. The per-test check of a cross-process
 * setup reads it, so a backend whose database the test process can't reach
 * (`memory://`) is checked like one it can. Read-only, writing no audit row.
 * A row's key order is not part of the contract (the spines' JSON maps order
 * keys differently); compare rows as objects.
 *
 * `auth` gates on the daemon-token credential, matching `_testing_reset`. The
 * Rust mirror is `fuz_testing::create_testing_db_invariants_action_spec`,
 * running the same statement from its byte-identical copy of the file.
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
 * Build the standalone `_testing_db_invariants` action. No deps — reads
 * `ctx.db` via `query_db_invariant_rows`. Bundled by
 * `create_testing_actions`; mount directly for in-process use.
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
 * The new expiry: `$2` seconds from now, unless the row is due sooner. The
 * `COALESCE` gives an eternal token (`NULL`) the near expiry too.
 */
const SHORTEN_EXPIRES_AT_SQL =
	"LEAST(COALESCE(expires_at, 'infinity'::timestamptz), NOW() + ($2::int4 * INTERVAL '1 second'))";

/**
 * `_testing_shorten_credential_expiry` — pull the expiry of an account's
 * stored credentials (every `auth_session` and `api_token` row it owns) in to
 * `seconds` from now, so the cross-backend credential-deadline suite can open
 * a WebSocket or audit stream on a credential that expires a moment later and
 * watch it close at the deadline (`ResolvedAuth.credential_deadline`) without
 * waiting out a real lifetime.
 *
 * Applied **before the open**: it rewrites the stored rows, and a connection
 * reads its deadline when its credential resolves, so only one opened
 * afterwards sees the near deadline.
 *
 * **Shorten-only.** The new expiry is `LEAST(expires_at, NOW() + seconds)` —
 * an eternal token gains one, and nothing already due sooner moves later, so
 * the action can neither extend a credential's life nor revive an expired one;
 * `seconds` is an integer from `TESTING_SHORTEN_CREDENTIAL_EXPIRY_MIN_SECONDS`
 * to `TESTING_SHORTEN_CREDENTIAL_EXPIRY_MAX_SECONDS`. The Rust mirror is
 * `fuz_testing::create_testing_shorten_credential_expiry_action_spec`.
 *
 * Like `_testing_origin_check`, it is **not** bundled by
 * `create_testing_actions`: a consumer whose Rust binary doesn't mount the
 * mirror would fail its action-manifest parity gate. The spine test binary
 * appends it at the full-mount layer (`build_full_spine_rpc_actions`).
 *
 * `auth` gates on the daemon-token credential, matching `_testing_reset`.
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
 * The writes behind `_testing_shorten_credential_expiry`: every `auth_session`
 * and `api_token` row of the account gets `LEAST(expires_at, NOW() + seconds)`,
 * so nothing moves later and an eternal token gains an expiry.
 *
 * Shared by the action and the in-process fixture's `mint_expired_token` and
 * `mint_expired_session`, so both fixtures expire a credential with one
 * statement. Unbounded here; the
 * action's input holds `seconds` to its range.
 *
 * @param db - the database, a request transaction or the pool
 * @param account_id - the account whose credentials expire
 * @param seconds - the new expiry's offset from the database's `NOW()`
 * @returns how many sessions and API tokens the statement rewrote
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

/** Build the standalone `_testing_shorten_credential_expiry` action (see the spec doc). */
export const create_testing_shorten_credential_expiry_action = (): RpcAction =>
	rpc_action(testing_shorten_credential_expiry_action_spec, async (input, ctx) =>
		query_shorten_credential_expiry(ctx.db, input.account_id, input.seconds)
	);

/**
 * `_testing_action_manifest` — dump the backend's live RPC method set as a
 * normalized `ActionManifest` (one entry per method: `{method, input,
 * side_effects, account, actor, roles, credential_types, rate_limit}`) for
 * cross-impl parity diffing.
 * The action-surface twin of `_testing_schema_snapshot`: where that
 * introspects the live *database*, this introspects the live *RPC registry*.
 * The cross-backend harness calls it on each backend, then
 * `assert_action_manifests_equal`s the results (the Rust mirror is
 * `fuz_testing::create_testing_action_manifest_action_spec`, whose
 * normalization matches by design). Complements the in-repo
 * `spine_method_coverage` gate (mounted ⟹ covered) by proving the TS
 * mount-set ≡ the Rust mount-set, method-for-method and auth-shape-for-shape.
 *
 * Unlike its `_testing_*` siblings this action is **not** bundled by
 * `create_testing_actions` — the manifest must enumerate *every* mounted
 * method, which `create_testing_actions` (one sub-factory among many) can't
 * see. It's appended at the full-mount layer (`build_full_spine_rpc_actions`)
 * via `create_testing_action_manifest_action`, where the complete list exists.
 *
 * `auth` gates on the daemon-token credential, matching `_testing_reset`.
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
 * The protocol methods (`heartbeat` / `cancel` / `peer/ping`) the
 * `_testing_action_manifest` dump leaves out, so the cross-impl diff stays
 * apples-to-apples: the two impls organize them differently (`peer/ping` is
 * on the TS spine's WS **and** HTTP-RPC endpoints; heartbeat/cancel WS-only;
 * the Rust stub compiles one shared registry serving both transports), so
 * including them would be a spurious divergence (see `action_manifest.ts`
 * §Scope). The exclusion set is the live `protocol_action_specs` bundle —
 * kept in lockstep with the static `PROTOCOL_ACTION_METHODS` by a drift-guard
 * test — so this stays off the heavyweight `action_codegen` module the spawned
 * binary would otherwise pull in.
 */
const PROTOCOL_METHODS: ReadonlySet<string> = new Set(
	protocol_action_specs.map((spec) => spec.method)
);

/**
 * Build the `_testing_action_manifest` action over a backend's full live RPC
 * mount. The handler closes over a manifest computed once at assembly time
 * from every `mounted` spec except the protocol methods (`PROTOCOL_METHODS`)
 * **plus this action's own spec** — the manifest action is itself a live
 * method, so it must appear in the dump it serves. `mounted` excludes it
 * (it's appended to the mount *after* the rest is assembled, in
 * `build_full_spine_rpc_actions`), so its static spec is folded in here; the
 * Rust mirror folds in its own descriptor the same way.
 *
 * `ws_only` are the domain actions the backend serves on its WebSocket
 * endpoint alone (the room verbs), listed with `transport: 'ws'`
 * (`action_manifest.ts`) — the Rust stub's `ws_only` specs, which its one
 * registry carries on both transports and its RPC dispatcher refuses.
 *
 * @param mounted - every other action on the backend's live RPC mount
 * @param ws_only - the actions only its WebSocket endpoint serves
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

/** Options for `create_testing_actions`. */
export interface CreateTestingActionsOptions {
	/**
	 * Daemon-token runtime state — the reset action points
	 * `state.keeper_account_id` at the freshly seeded keeper once its
	 * transaction commits (a post-commit effect, so a reset that rolls back
	 * leaves the previous keeper cached). Pass the same `DaemonTokenState`
	 * instance the daemon-token middleware reads.
	 */
	readonly daemon_token_state: DaemonTokenState;
	/**
	 * Consumer-supplied callback invoked first, before the auth-table wipe and
	 * keeper re-seed, passed the same transactional `Db` the auth wipes then
	 * run on. It runs while the previous test's accounts and actors still
	 * exist, so a domain table with a restricting FK to `actor` / `account`
	 * empties before the auth wipe deletes what it references; it must not
	 * depend on the fresh keeper, which doesn't exist yet. DB-domain consumers
	 * (e.g. fuz_forge truncating its cell / fact / file tables) MUST use this
	 * `db` rather than a separately-pooled connection — under the in-memory
	 * drivers' single connection (pglet, PGlite) a second connection deadlocks
	 * against this still-open transaction. `testing_zzz_server` clears
	 * in-memory workspace registry + terminals + scoped-FS scratch (ignores
	 * `db`); the spine binaries (`testing/cross_backend/full_spine_mount.ts` and
	 * the Rust `testing_spine_stub`) empty the cell and fact tables. Runs inside
	 * the same RPC dispatch as the auth-table writes, so a throw rolls the whole
	 * reset back and surfaces to the caller as a JSON-RPC error and the per-test
	 * fixture short-circuits.
	 */
	readonly reset_state?: (db: Db) => Promise<void> | void;
}

/**
 * Build the testing RPC actions for a test binary's registry.
 *
 * Returns the bundled `_testing_*` actions (module doc). The test binary
 * calls this at server-assembly time and registers the result on its
 * dispatcher. `_testing_drain_effects` drains `deps.request_tracker` and
 * `deps.audit`.
 *
 * The reset action's auth wipe is `reset_auth_state` from `testing/db.ts`,
 * over `auth_integration_truncate_tables` — the one list of auth tables a
 * between-test reset clears, which `describe_db` truncates too.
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

			// 1. Fire domain-state reset (zzz workspaces/terminals/scratch,
			//    fuz_forge cell/fact/file truncation, the spine binaries' cell +
			//    fact wipe) first: domain rows depend on auth rows, so a domain
			//    table with a restricting FK to `actor` would make the auth wipe
			//    below fail once it holds a row.
			//    Pass the transactional `ctx.db` so DB-domain truncation runs
			//    on the same connection — a separate pool connection deadlocks
			//    against this open transaction under the in-memory drivers.
			if (reset_state) await reset_state(ctx.db);

			// 2. Wipe every auth-namespace row and restore the singletons
			//    (`app_settings` defaults, `bootstrap_lock` unset) — the same
			//    reset `describe_db` and the in-process test backend run. No
			//    keeper-preserve filter: the fresh-keeper-per-test contract
			//    means mutation-cascade tests (password change, revoke-all) and
			//    hardcoded-username signup-uniqueness tests can't leak between
			//    cases.
			await reset_auth_state(ctx.db);

			// 3. Flip `bootstrap_lock` to its post-bootstrap shape. Production
			//    `bootstrap_account` flips this to `true` on success; the
			//    in-process `bootstrap_test_keeper` mirrors the flip. We're
			//    about to seed the keeper here, so the final state needs to
			//    be `bootstrapped = true` — nothing reads it between the
			//    reset and this UPDATE.
			await ctx.db.query('UPDATE bootstrap_lock SET bootstrapped = true WHERE id = 1');

			// 4. Seed the fresh keeper inline. Reuses the same primitive
			//    in-process tests use (`create_test_account_with_credentials`)
			//    so cross-process and in-process write semantics stay in
			//    parity — same hash, same account+actor+role_grants+
			//    api_token+session_cookie shape.
			//
			//    Roles default to `DEFAULT_TEST_KEEPER_ROLES` (keeper and
			//    admin) to match production `bootstrap_account`.
			//    `extra_keeper_roles` adds on top.
			const keeper = await create_test_account_with_credentials({
				db: ctx.db,
				keyring: deps.keyring,
				password: deps.password,
				password_value: DEFAULT_TEST_PASSWORD,
				roles: [...new Set([...DEFAULT_TEST_KEEPER_ROLES, ...(input.extra_keeper_roles ?? [])])]
			});
			await ctx.db.query(RESET_SESSION_CLOCK_STAMP_SQL, [keeper.account.id]);

			// 5. Refresh the daemon-token cache so subsequent daemon-token
			//    requests resolve to the freshly seeded keeper. The
			//    middleware never re-reads the keeper, so the reset sets it —
			//    after the commit, queued as
			//    soon as the keeper exists, so a reset that rolls back after it
			//    (a failing extra seed, a failed COMMIT) leaves the cache on the
			//    keeper still in the database rather than one that never
			//    landed, and the next reset can still authenticate.
			const keeper_account_id = keeper.account.id;
			emit_after_commit(ctx, () => {
				daemon_token_state.keeper_account_id = keeper_account_id;
			});

			// 6. Seed any caller-requested extras. These are bootstrap-time
			//    secondaries — the bypass exists in the same cradle the
			//    keeper does, not as a free-form runtime action.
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

			// 7. Seed any additional keeper actors. Same bootstrap-cradle
			//    bypass as extra_accounts — no production wire path mints a
			//    second actor, so the multi-actor `acting` branches need this
			//    direct insert. Order-preserving so the fixture can address
			//    them positionally, and seeded at the wall clock so they sort
			//    after the keeper's bootstrap actor in insert order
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
