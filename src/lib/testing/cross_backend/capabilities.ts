import '../assert_dev_env.ts';

/**
 * Capability vocabulary for cross-backend integration testing.
 *
 * Backends declare which optional behaviors they support; suite bodies
 * call `test_if(requires(capabilities, ['X']), ...)` to skip cases the
 * backend doesn't implement, the skip tagged with the flags it lacks so a
 * backend declares each gap once (`expected_capability_skips`). No
 * `if (config.name === 'rust')` branches anywhere — name-checking is a code
 * smell that says capability vocabulary is missing.
 *
 * In-process Hono via `default_in_process_setup` declares every capability
 * its transport can exercise (see `in_process_capabilities` — the
 * cross-process-only flags stay `false`). Cross-process backends opt in
 * per-flag on their `BackendConfig`.
 *
 * **Where the per-backend declarations live** (this file owns only the
 * vocabulary + the in-process preset):
 *
 * - `in_process_capabilities` — here; every flag `true` except the
 *   cross-process-only ones.
 * - `ts_default_capabilities` / `rust_default_capabilities` — consumer-facing
 *   family defaults, in `default_backend_configs.ts` — every flag but the
 *   `MountFlag`s and the reference policies (`FamilyDefaultCapabilities`), as
 *   full literals, so adding a non-mount capability is a compile error until
 *   each family declares it.
 * - `ts_spine_capabilities` / `ts_spine_bun_capabilities` — fuz_app's own TS
 *   spine presets, in `ts_spine_backend_config.ts` (the family
 *   default plus every mount flag and every reference policy; Bun flips
 *   `ws_handshake_pipelining`).
 * - `rust_spine_stub_capabilities` — fuz_app's Rust spine-stub preset, in
 *   `rust_spine_stub_backend_config.ts` (the rust family default plus every
 *   mount flag and every reference policy).
 *
 * **Mount flags have no default.** A flag naming something a backend mounts
 * (a `MountFlag`) is never inherited, nor is the `testing_backdoors` list: the
 * family defaults are `FamilyDefaultCapabilities`, which omits them, so every
 * backend config states each one, and `describe_capability_mounts_cross_tests`
 * holds each a request can observe to what the backend mounts, `false` as
 * much as `true`. The family defaults carry only what the family guarantees — the
 * declared spine surface's mounts, fallback and host gate (`account_lifecycle`,
 * `account_status`, `spine_fallback`, `host_gate`) and the runtime behavior of its
 * reference runtime (`ws_handshake_pipelining`,
 * `ws_refusal_body`: Node for TS, hyper for Rust), which a backend on another
 * runtime overrides.
 *
 * **Reference policies are the spine's.** A flag naming a test policy only
 * fuz_app's reference spines mount (a `ReferencePolicyCapability`:
 * `cell_gated_create`, `rooms`, `presence` — a test authorizer the reference
 * suites drive, not a surface a consumer serves) is never a consumer's to
 * declare. A consumer states `ConsumerCapabilities`, which has no such flag,
 * and the backend config builders set each `false`
 * (`REFERENCE_POLICIES_OFF`); the cases gated on one skip with the spine's
 * own reason (`REFERENCE_POLICY_SKIP_REASONS`), so a consumer's
 * `expected_capability_skips` names none of them either, and naming one
 * throws. The reference presets set them `true`
 * (`to_reference_spine_capabilities`), along with the reference-spine
 * backdoors (`REFERENCE_TESTING_BACKDOOR_METHODS`).
 *
 * **Gating flags only.** `BackendCapabilities` holds only flags a suite
 * actually gates on (each a `GatingCapability`, read through `requires`), or
 * that pick the answer a case expects (each an `AnswerCapability`), plus the
 * `testing_backdoors` list the backdoor suite and `describe_spine_cross_suites`
 * read. A wiring fact no suite reads is not a capability.
 *
 * @module
 */

import { test } from 'vitest';

import { test_skip_gated } from './declared_skips.ts';
import {
	REFERENCE_TESTING_BACKDOOR_METHODS,
	type ConsumerTestingBackdoorMethod,
	type TestingBackdoorMethod
} from './spine_surface_constants.ts';

/**
 * The upgrade refusals a runtime makes before the app runs, which
 * `BackendCapabilities.ws_upgrade_runtime_refusals` declares: `empty_host`, an
 * upgrade whose first `Host` line is empty.
 */
export const WS_UPGRADE_RUNTIME_REFUSALS = ['empty_host'] as const;

/** One of `WS_UPGRADE_RUNTIME_REFUSALS`. */
export type WsUpgradeRuntimeRefusal = (typeof WS_UPGRADE_RUNTIME_REFUSALS)[number];

/**
 * Optional behaviors a backend may support. Each flag's TSDoc names the
 * tests that gate on it; add a new flag here before referencing it from
 * a suite body, and document the gating tests inline. A wiring fact no
 * suite reads doesn't belong here.
 */
export interface BackendCapabilities {
	/**
	 * WebSocket transport is reachable end-to-end. Gates the cross-process
	 * WS round-trip suite, the per-account connection-cap suite
	 * (`describe_ws_connection_cap_cross_tests`), and the front door's
	 * WS-path cases (`describe_transport_composition_cross_tests`) — the
	 * upgrade rows, and the rows that ask for no upgrade, which run in-process
	 * too; the in-process WS harness (`create_ws_test_harness`) runs against
	 * `register_action_ws` directly and ignores this flag.
	 */
	readonly ws: boolean;
	/**
	 * SSE transport is reachable end-to-end. Gates the cross-process SSE
	 * suite (`describe_cross_process_sse_tests` — connect, audit data frame,
	 * close-on-revoke, the per-session stream cap); in-process SSE uses the
	 * `on_audit_event` hook and ignores this flag.
	 */
	readonly sse: boolean;
	/**
	 * Cell CRUD verbs (`cell_create` / `cell_get` / `cell_update` /
	 * `cell_delete` / `cell_list`) are live-mounted on the backend's RPC
	 * path and its DB carries the `fuz_cell` migration namespace. Gates the
	 * dedicated `describe_cell_crud_cross_tests` suite. Like `ws` / `sse`,
	 * cells stay off the standard declared surface — only this flag opts a
	 * backend into the cell parity coverage.
	 */
	readonly cell_crud: boolean;
	/**
	 * The relation / ACL / audit cell verbs beyond plain CRUD
	 * (`cell_grant_*` / `cell_field_*` / `cell_item_*` / `cell_clone` /
	 * `cell_audit_list`) are live-mounted on the backend's RPC path. Gates
	 * the dedicated `describe_cell_relations_cross_tests` suite — grant
	 * lifecycle, field / item bidirectional relations, clone shallow + deep,
	 * manage-tier audit gating, and the now-reachable
	 * `cell_visibility_manage_only` 403 (editor-grant principal) — and the
	 * verb-level rules of `describe_cell_rules_cross_tests` (with `cell_crud`
	 * for the deleted-cell case, `account_lifecycle` for the system-cell
	 * one). Like
	 * `cell_crud`, these stay off the standard declared surface; a backend
	 * mounting only plain CRUD declares `cell_crud: true, cell_relations: false`.
	 */
	readonly cell_relations: boolean;
	/**
	 * The account-lifecycle admin verbs (`account_delete` soft-delete,
	 * `account_undelete` reactivation, `account_purge` keeper hard-delete)
	 * are live-mounted on the backend's RPC path. Gates the dedicated
	 * `describe_account_lifecycle_cross_tests` suite, and with
	 * `cell_relations` the system-cell case of `describe_cell_rules_cross_tests`
	 * (a purged owner's cell).
	 *
	 * Unlike cells / fact-serving / ws / sse, these verbs **are** on the
	 * standard declared surface — they live in `create_admin_actions`, so
	 * `create_spine_surface_spec` carries them and the spec-derived round-trip
	 * + attack-surface suites already auto-enumerate their wire shape + auth.
	 * This flag gates the *behavioral* parity the generic round-trip can't
	 * provide: it can't drive verbs that delete their own subject (soft-delete →
	 * undelete round-trip, keeper-confirmed purge, the keeper-guard refusal), so
	 * the dedicated cross suite adds them.
	 */
	readonly account_lifecycle: boolean;
	/**
	 * The cell-gated fact-serving route (`GET /api/cells/:cell_id/facts/:hash`)
	 * is live-mounted on the backend, its DB carries the `fuz_facts` migration
	 * namespace, and it mounts the `_testing_put_fact` seeder — declared in
	 * `testing_backdoors`, which `describe_spine_cross_suites` requires. Gates
	 * `describe_fact_serving_cross_tests`' per-reference read model (cell-scoped
	 * admit via a viewable cell, cross-owner-dedup-no-leak, 404-mask),
	 * `describe_cell_ref_admission_cross_tests` (its grant, item, and clone
	 * cases with `cell_relations`), and the fact cases of the
	 * review suite. Like cells, the serve route stays off the standard
	 * declared surface. The admin bare-hash route is its own flag,
	 * `fact_serving_admin_hash`. The suite's missing-disk-file case assumes the
	 * backend serves external facts from disk: one with X-Accel delivery on
	 * hands off with a `200` (nginx would answer the missing file) and fails it.
	 */
	readonly fact_serving: boolean;
	/**
	 * The admin-only bare-hash fact route (`GET /api/facts/:hash`) is
	 * live-mounted. Gates the bare-hash cases of
	 * `describe_fact_serving_cross_tests` (with `fact_serving`, whose seeder
	 * they use), `describe_query_shape_cross_tests` and
	 * `describe_token_scope_surface_cross_tests`. A backend serving only the
	 * cell-gated route states `fact_serving: true, fact_serving_admin_hash:
	 * false`.
	 */
	readonly fact_serving_admin_hash: boolean;
	/**
	 * The `/ready` readiness deploy gate (`GET /ready`) is live-mounted on the
	 * backend — the public column-presence schema-drift probe over the committed
	 * `expected_schema.json`. Gates `describe_ready_cross_tests` (anonymous
	 * `GET /ready` → `200 {ready: true}` on a clean spine bootstrap). Like
	 * ws/sse/cells, the route stays off the standard declared surface
	 * (`create_spine_surface_spec`); this flag opts a backend into the dedicated
	 * readiness parity coverage. The drift → `503` path stays per-impl unit tests.
	 */
	readonly ready: boolean;
	/**
	 * The account surface serves `GET /api/account/status` (account info +
	 * `bootstrap_available` flag). Bundled into `create_account_route_specs`, so
	 * any backend mounting the account routes serves it — `true` for every
	 * spine. Gates the `account status response body` case in
	 * `describe_standard_integration_tests`: when `true` the case asserts the
	 * route is present (fail-loud on 404, no silent skip); when `false` it skips
	 * explicitly (a backend that deliberately omits the route).
	 */
	readonly account_status: boolean;
	/**
	 * The backend can **initiate** a JSON-RPC request to a connected client
	 * and await its typed reply (the server→client request/response direction
	 * ActionPeer adds). Gates `describe_peer_ping_ws_tests` — the on-demand
	 * `peer/ping` round-trip plus its security negatives (unsolicited-response
	 * rejection, per-connection id isolation, never-replying `Timeout`,
	 * wrong-shape reply rejection).
	 *
	 * `true` on fuz_app's own spine presets — the Rust `testing_spine_stub` and
	 * the TS spine (`ConnectionRegistry.request_connection` drives the
	 * round-trip, correlated by `register_action_ws`). A `MountFlag`: a backend
	 * states `true` once it mounts `peer/ping` on a WS endpoint **and** the HTTP
	 * RPC endpoint (the no-transport refusal).
	 * Like ws/sse/cells, `peer/ping` stays
	 * off the standard declared surface (it's a protocol action,
	 * manifest-excluded), so this flag is the only opt-in into the peer parity
	 * coverage.
	 */
	readonly peer_request: boolean;
	/**
	 * The backend's HTTP server accepts WebSocket frames written in the same
	 * TCP write as the upgrade request, handing them to the socket once the
	 * handshake completes. Gates the `frames sent with the handshake` case in
	 * `describe_cross_process_ws_tests` — the deterministic form of "frames
	 * that arrive before the connection is admitted wait for admission", since
	 * those frames are in the backend's hands before it can have admitted
	 * anything.
	 *
	 * `true` for Node (`ws`) and the Rust spine (hyper hands the
	 * leftover bytes to the upgraded stream); `false` for a Bun backend that
	 * upgrades after an asynchronous check, as one behind auth does — `Bun.serve`
	 * answers such a request `400` (observed on Bun 1.4.3). A backend
	 * without it still runs the suite's client-library case (requests sent the
	 * moment the socket opens), which pins the same contract without forcing
	 * the ordering.
	 */
	readonly ws_handshake_pipelining: boolean;
	/**
	 * The backend's WebSocket endpoint mounts the self-service account actions
	 * (`account_session_revoke_all` among them), so a socket can revoke the
	 * session it is running on. Gates the self-revocation case in
	 * `describe_cross_process_ws_tests`: the socket reads the reply to its
	 * request, then is closed with `WS_CLOSE_SESSION_REVOKED`. Also gates that
	 * suite's WS-mutation audit case (with `rpc_path`; it calls
	 * `_testing_drain_effects`).
	 *
	 * `true` on fuz_app's own spine presets — the TS spine binary mounts its
	 * full action set on `/api/ws`, and the Rust `testing_spine_stub` serves
	 * one action registry on RPC and WS. A `MountFlag`: a consumer's WS endpoint
	 * carries whatever its domain mounts, so it states `true` once the account
	 * actions are there.
	 */
	readonly ws_account_actions: boolean;
	/**
	 * A test `CellContributionAuthorize` policy is live-mounted on the backend's cell
	 * layer — creating a `kind: 'gated'` cell requires the `participant` role
	 * or admin; every other kind (and a typeless cell) is open. Gates
	 * `describe_cell_gated_create_cross_tests`, the TS↔Rust cell-creation-
	 * authorizer parity proof. The authorizer adds no method / column / wire
	 * shape, so schema-snapshot + action-manifest parity are **blind** to an
	 * authorizer divergence — this behavioral cross case is the only gate that
	 * catches one. `true` only on the reference spine binaries that mount the
	 * test policy (the TS spine `full_spine_mount` + the Rust
	 * `testing_spine_stub`); consumers and the in-process default app don't
	 * mount it. A `ReferencePolicyCapability`: a consumer never declares it.
	 * It also gates the proposal-list case of
	 * `describe_cell_rules_cross_tests`, which stages a proposal through it.
	 * The same binaries mount the steward-revoke test policy
	 * (`test_cell_grant_steward_revoke_authorize`) beside it, so the flag also
	 * gates `describe_cell_grant_steward_cross_tests` (with `cell_relations`).
	 */
	readonly cell_gated_create: boolean;
	/**
	 * The backend mounts a second, role-gated WebSocket endpoint at
	 * `SPINE_ROLE_GATED_WS_PATH`, gated on `SPINE_ROLE_GATED_WS_ROLES`, beside
	 * its ungated `ws_path`. Gates `describe_ws_role_gated_cross_tests`: a
	 * revoked global grant of a listed role closes the account's gated socket
	 * with `WS_CLOSE_PERMISSION_REVOKED`, its ungated socket stays open and
	 * still receives the account's pushes, a re-upgrade is refused at the gate,
	 * and a scoped revoke closes nothing. `true` only on the reference spine binaries that
	 * mount that endpoint (the TS spine binary + the Rust `testing_spine_stub`).
	 */
	readonly ws_role_gated: boolean;
	/**
	 * The room verbs (`create_room_actions` — `room_join`, `room_leave`,
	 * `room_send`, `room_state_set`, `room_watch`, `room_unwatch`) are mounted
	 * on the backend's ungated `ws_path`, over a room registry on that
	 * endpoint's connection registry, with the test room authorizer
	 * (`create_test_room_authorize`, the twin of the Rust stub's
	 * `TestRoomAuthorize`: the room id's prefix picks the rule, and a
	 * `gate:<name>:<rest>` id parks it on a `TestingGate`), join and watch
	 * taking a session only, the per-connection room limiter at
	 * `DEFAULT_ROOM_RATE_LIMIT`, the default registry bounds, and joins
	 * answering the test ICE env (`test_room_ice.ts`, the twin of the stub's
	 * `TEST_ROOM_ICE_*`) through `create_ice_join_extra`. Gates
	 * `describe_rooms_ws_cross_tests`. A backend declaring it also mounts
	 * `_testing_room_evict` and `_testing_gate` (over the authorizer's gate),
	 * which the eviction and in-flight cases drive, and declares them in
	 * `testing_backdoors`, as
	 * `describe_spine_cross_suites` requires. Like `cell_gated_create`,
	 * the authorizer is a test policy, so a `ReferencePolicyCapability`:
	 * `true` only on the reference spine binaries (the TS spine binary + the
	 * Rust `testing_spine_stub`), and never declared by a consumer, which
	 * mounts rooms over its own authorizer and tests them with its own suites.
	 */
	readonly rooms: boolean;
	/**
	 * The presence verbs (`create_presence_actions` — `presence_watch`,
	 * `presence_unwatch`, `presence_hold`, `presence_release`) are mounted on
	 * the backend's ungated `ws_path`, over a presence registry on that
	 * endpoint's connection registry at the default bounds, watch and hold
	 * taking a session only, with the test presence authorizer
	 * (`create_test_presence_authorize`, the twin of the Rust stub's
	 * `TestPresenceAuthorize`: the set id's prefix picks the rule, and a
	 * `gate:<name>:<rest>` id parks its batch on a `TestingGate`). Gates
	 * `describe_presence_ws_cross_tests`. A backend declaring it also mounts
	 * `_testing_presence_evict`, `_testing_presence_withdraw`,
	 * `_testing_presence_publish`, and `_testing_gate` (over the authorizer's
	 * gate, the one the room authorizer parks on), which the eviction,
	 * withdrawal, publish, and
	 * in-flight cases drive, and declares them in
	 * `testing_backdoors`, as `describe_spine_cross_suites` requires. As with
	 * `rooms`, the authorizer is a test policy, so a
	 * `ReferencePolicyCapability`: `true` only on the reference spine binaries,
	 * and never declared by a consumer.
	 */
	readonly presence: boolean;
	/**
	 * A refused WebSocket upgrade carries its refusal body — the flat
	 * `{error, ...}` the same refusal answers over plain HTTP. Not a gate: it
	 * forks how `describe_transport_composition_cross_tests` reads its WS rows
	 * and how `describe_cross_process_ws_tests` reads its disallowed-origin
	 * refusal. `true`, an empty refusal body fails the case; `false`, an empty
	 * body is allowed (the case pins the status alone) and a non-empty one is
	 * still asserted.
	 *
	 * `false` on Node: `@hono/node-server` writes a refused upgrade to the raw
	 * socket with `Content-Length: 0`, dropping the response body. `true` on
	 * Bun and the Rust spine, which send the response as built.
	 */
	readonly ws_refusal_body: boolean;
	/**
	 * The upgrade requests the runtime refuses itself, before the app runs —
	 * each a `WsUpgradeRuntimeRefusal`. Not a gate: the request header wire
	 * leg (`describe_request_header_conformance_wire_cross_tests`) expects that
	 * runtime answer, a `400` and no `101`, for a row naming a refusal the
	 * backend declares, and the table's own answer on every other backend — so
	 * the declaration fails the day the runtime stops refusing.
	 *
	 * `['empty_host']` on Node: `@hono/node-server` builds an upgrade's URL from
	 * the first `Host` line, and an empty one makes that throw, which it
	 * answers with a bodiless `400`. `[]` on Bun and the Rust spine, whose host
	 * gate answers the request.
	 */
	readonly ws_upgrade_runtime_refusals: ReadonlyArray<WsUpgradeRuntimeRefusal>;
	/**
	 * The backend's runtime resolves dot segments — `.` and `..`, literal or
	 * percent-encoded (`%2e`) — before the app sees the request, so the router
	 * reads `/api/../health` as `/health`. Not a gate: the request target wire
	 * leg (`describe_request_target_conformance_wire_cross_tests`) expects a
	 * dot-segment row's `expect_where_dot_segments_resolved` answer where it is
	 * `true` and the row's raw-path `expect` where it is `false`, so the
	 * declaration fails the day the runtime changes.
	 *
	 * `true` on Node and Bun, which build the request's URL by the WHATWG URL
	 * parser (Bun keeps no raw target at all), and in-process, where the
	 * `Request` does the same; `false` on the Rust spine, whose router matches
	 * the raw path, dot segments kept.
	 */
	readonly runtime_resolves_dot_segments: boolean;
	/**
	 * An unmatched path outside the auth scope is answered by the spine's own
	 * fallback — the plain-text `404 Not Found`. Gates the request target wire leg's
	 * rows that land outside `/api` (`requires`), so a backend serving a
	 * static or SPA fallback of its own there declares `false` and keeps the
	 * rest of the leg; those rows then show as a skipped test.
	 *
	 * `true` in both families' defaults, on fuz_app's spine presets and
	 * in-process.
	 */
	readonly spine_fallback: boolean;
	/**
	 * The host gate (DNS rebinding) is on, refusing a `Host` that is neither
	 * loopback nor allowlisted with 403 `forbidden_host`. Gates the request
	 * header wire leg's rows the table expects the host gate to refuse
	 * (`describe_request_header_conformance_wire_cross_tests`), so a backend
	 * running with the gate off (`host_gate: false` on `create_app_server`)
	 * declares `false` and keeps the rest of the leg; those rows then show as a
	 * skipped test.
	 *
	 * `true` in both families' defaults, on fuz_app's spine presets and
	 * in-process — the gate is on by default on both spines.
	 */
	readonly host_gate: boolean;
	/**
	 * The `_testing_*` backdoors the backend mounts on its RPC endpoint, from
	 * `TESTING_BACKDOOR_METHODS` (a consumer's own seams stay off it) — a
	 * consumer's from `CONSUMER_TESTING_BACKDOOR_METHODS` (`ConsumerCapabilities`),
	 * the reference-spine ones being the reference presets' alone. Not a
	 * flag, but declared like a `MountFlag`: no family default, so every config
	 * states it. `describe_testing_backdoor_cross_tests` checks the declaration
	 * against the backend — a declared method must be mounted, an undeclared one
	 * must answer `method_not_found` — and runs its credential-gate rows over
	 * the declared ones; `describe_spine_cross_suites` requires `_testing_reset`
	 * and `_testing_drain_effects` (the per-test reset and the audit barrier),
	 * skips a suite whose backdoor is undeclared, naming it — `credential_conformance`
	 * (`_testing_credential_read`), `credential_deadline`
	 * (`_testing_shorten_credential_expiry`), `origin_conformance`
	 * (`_testing_origin_check`), `ws_outbound_overflow`
	 * (`_testing_flood_notifications`) — and requires `_testing_put_fact` of a
	 * backend declaring `fact_serving`, `ROOM_TESTING_BACKDOOR_METHODS` of one
	 * declaring `rooms`, `PRESENCE_TESTING_BACKDOOR_METHODS` of one declaring
	 * `presence`, and `TESTING_GATE_BACKDOOR_METHODS` of one declaring
	 * either. `default_cross_process_setup` requires
	 * `_testing_db_invariants`, its per-test invariant check, unless the setup
	 * turns the check off (`exclude_db_invariants: {all: reason}`).
	 *
	 * fuz_app's spine presets declare every one; the in-process transport none
	 * (the backdoor suites are cross-process only).
	 */
	readonly testing_backdoors: ReadonlyArray<TestingBackdoorMethod>;
}

/**
 * The capabilities that describe a backend's own mounts, never a runtime
 * trait: what a consumer chooses to serve. They have no family default —
 * state each flag in your backend config's `capabilities`; a missing one
 * would silently skip its suites, so leaving one out is a type error.
 *
 * `Pick` keeps the list honest: a name that is not a `BackendCapabilities`
 * flag fails to compile.
 */
export type MountFlag = keyof Pick<
	BackendCapabilities,
	| 'ws'
	| 'sse'
	| 'cell_crud'
	| 'cell_relations'
	| 'fact_serving'
	| 'fact_serving_admin_hash'
	| 'ready'
	| 'peer_request'
	| 'ws_account_actions'
	| 'ws_role_gated'
>;

/**
 * The reference policies: capability flags naming a test policy only
 * fuz_app's reference spines mount — `cell_gated_create` (the test cell
 * contribution authorizer), `rooms` (the test room authorizer), and
 * `presence` (the test presence authorizer). Each is a test authorizer the
 * reference suites drive, which no request can tell from a consumer's own
 * authorizer over the same verbs, so no consumer declares one: see the module
 * doc.
 */
export const REFERENCE_POLICY_CAPABILITIES = [
	'cell_gated_create',
	'rooms',
	'presence'
] as const satisfies ReadonlyArray<keyof BackendCapabilities>;

/** One of `REFERENCE_POLICY_CAPABILITIES`. */
export type ReferencePolicyCapability = (typeof REFERENCE_POLICY_CAPABILITIES)[number];

/**
 * Whether `flag` is a reference policy.
 *
 * @param flag - a capability flag
 */
export const is_reference_policy_capability = (flag: string): flag is ReferencePolicyCapability =>
	(REFERENCE_POLICY_CAPABILITIES as ReadonlyArray<string>).includes(flag);

/**
 * The reason a case gated on a reference policy skips on any backend but a
 * reference spine — the spine's declaration, so no consumer writes one.
 */
export const REFERENCE_POLICY_SKIP_REASONS: Readonly<Record<ReferencePolicyCapability, string>> =
	Object.freeze({
		cell_gated_create:
			"drives the test cell contribution authorizer, which only fuz_app's reference spines mount",
		rooms: "drives the test room authorizer, which only fuz_app's reference spines mount",
		presence: "drives the test presence authorizer, which only fuz_app's reference spines mount"
	});

/** Every reference policy off — what the backend config builders set on a consumer's config. */
export const REFERENCE_POLICIES_OFF: Readonly<Record<ReferencePolicyCapability, false>> =
	Object.freeze({ cell_gated_create: false, rooms: false, presence: false });

/**
 * What a consumer's backend config declares: every capability but the
 * reference policies, its `testing_backdoors` from
 * `CONSUMER_TESTING_BACKDOOR_METHODS`. Typed so a stale declaration fails to
 * compile — a reference policy stated in an object literal, or a
 * reference-spine backdoor listed.
 */
export type ConsumerCapabilities = Omit<
	BackendCapabilities,
	ReferencePolicyCapability | 'testing_backdoors'
> & {
	readonly testing_backdoors: ReadonlyArray<ConsumerTestingBackdoorMethod>;
};

/**
 * A consumer's declared capabilities as a backend's: each reference policy
 * `false`. The backend config builders call it.
 *
 * @param capabilities - the consumer's declaration
 * @returns the full capabilities
 */
export const to_consumer_backend_capabilities = (
	capabilities: ConsumerCapabilities
): BackendCapabilities => ({ ...capabilities, ...REFERENCE_POLICIES_OFF });

/**
 * A reference spine's capabilities: its declared ones with every reference
 * policy `true` and the reference-spine backdoors
 * (`REFERENCE_TESTING_BACKDOOR_METHODS`) added to its `testing_backdoors` —
 * what fuz_app's own spine presets declare, and nothing else.
 *
 * @param capabilities - the spine's declaration, as a consumer's would be
 * @returns the full capabilities
 */
export const to_reference_spine_capabilities = (
	capabilities: ConsumerCapabilities
): BackendCapabilities =>
	Object.freeze({
		...capabilities,
		cell_gated_create: true,
		rooms: true,
		presence: true,
		testing_backdoors: Object.freeze([
			...capabilities.testing_backdoors,
			...REFERENCE_TESTING_BACKDOOR_METHODS
		])
	});

/**
 * A family's default capabilities: every flag but the `MountFlag`s, the
 * reference policies, and the `testing_backdoors` list. Spread one into a
 * `ConsumerCapabilities` and add every mount flag and the backdoor list:
 *
 * ```ts
 * capabilities: {
 *   ...rust_default_capabilities,
 *   ws: true, sse: true, ready: true, peer_request: true,
 *   cell_crud: false, cell_relations: false,
 *   fact_serving: false, fact_serving_admin_hash: false,
 *   ws_account_actions: false, ws_role_gated: false,
 *   testing_backdoors: ['_testing_reset', '_testing_drain_effects'],
 * }
 * ```
 */
export type FamilyDefaultCapabilities = Omit<
	BackendCapabilities,
	MountFlag | ReferencePolicyCapability | 'testing_backdoors'
>;

/**
 * The boolean flags that pick the answer a case expects rather than gating
 * it: both values run the case, so a `false` skips nothing and is never
 * declared. Every other boolean flag is a `GatingCapability`.
 */
export const ANSWER_CAPABILITIES = [
	'ws_refusal_body',
	'runtime_resolves_dot_segments'
] as const satisfies ReadonlyArray<keyof BackendCapabilities>;

/** One of `ANSWER_CAPABILITIES`. */
export type AnswerCapability = (typeof ANSWER_CAPABILITIES)[number];

/**
 * The capability flags that gate cases — every boolean `BackendCapabilities`
 * flag whose `false` means the backend lacks what a case needs, so the case
 * registers a gated skip (`requires`, `test_if`) and the backend declares the
 * gap once in `expected_capability_skips`. The criterion is the value type
 * less `AnswerCapability`: a new boolean flag gates unless it is listed
 * there; the list-valued declarations (`ws_upgrade_runtime_refusals`,
 * `testing_backdoors`) are no flag.
 */
export type GatingCapability = Exclude<
	{
		[K in keyof BackendCapabilities]: BackendCapabilities[K] extends boolean ? K : never;
	}[keyof BackendCapabilities],
	AnswerCapability
>;

/**
 * The gating flags a backend declares a skip for in
 * `expected_capability_skips` — every `GatingCapability` but the reference
 * policies, whose skips the spine declares.
 */
export type ConsumerGatingCapability = Exclude<GatingCapability, ReferencePolicyCapability>;

/**
 * Capability declarations for the in-process Hono transport. Nearly every
 * flag is `true` because in-process testing exercises the full backend
 * with no missing optional behaviors. The exceptions are the flags whose
 * cases are cross-process-only: `peer_request` (`describe_peer_ping_ws_tests`
 * needs a real bound socket with an `on_request` responder via
 * `create_ws_transport`, so the in-process driver never runs it — the
 * transport itself supports server-initiated requests),
 * `ws_handshake_pipelining` (raw bytes on a real socket),
 * `ws_account_actions` (a real socket's reply-then-close ordering),
 * `cell_gated_create`, `ws_role_gated`, `rooms`, and `presence`. Cross-process
 * consumers declare each flag but the reference policies explicitly per
 * backend.
 */
export const in_process_capabilities: BackendCapabilities = Object.freeze({
	ws: true,
	sse: true,
	cell_crud: true,
	cell_relations: true,
	account_lifecycle: true,
	fact_serving: true,
	fact_serving_admin_hash: true,
	ready: true,
	account_status: true,
	peer_request: false,
	// Cross-process-only, like `peer_request`: the case needs a real bound socket
	// to write raw bytes to.
	ws_handshake_pipelining: false,
	// Cross-process-only: the case reads a real socket's frames in wire order.
	ws_account_actions: false,
	// Cross-process-only: the test `CellContributionAuthorize` policy is mounted on the
	// spine binaries' full mount + the Rust stub, not the in-process default app.
	cell_gated_create: false,
	// Cross-process-only: the gated endpoint is a spine-binary mount, and the
	// case reads a real socket's close.
	ws_role_gated: false,
	// Cross-process-only: the room verbs are a spine-binary WS mount, and the
	// suite reads real sockets' pushes.
	rooms: false,
	// Cross-process-only, as `rooms` is: a spine-binary WS mount.
	presence: false,
	// Read only by the front-door table's WS rows and the WS suite's
	// disallowed-origin case, neither of which runs in-process (no socket to
	// upgrade); Hono's own refusals carry their bodies.
	ws_refusal_body: true,
	// Read only by the request header wire leg, which has no socket in-process.
	ws_upgrade_runtime_refusals: Object.freeze([]),
	// A `Request` built from a URL resolves dot segments, as both TS runtimes do.
	runtime_resolves_dot_segments: true,
	// The test app serves no fallback of its own.
	spine_fallback: true,
	// `create_app_server` mounts the host gate by default.
	host_gate: true,
	// The in-process app mounts no `_testing_*` action; the suites reading this
	// are cross-process only.
	testing_backdoors: Object.freeze([])
});

/**
 * Whether a case's capability flags hold — what `requires` returns and
 * `test_if` takes.
 */
export interface CapabilityGate {
	/** Whether the case runs: every flag holds, and so does the residue. */
	readonly ok: boolean;
	/** The flags the backend lacks, in the order given; empty when every one holds. */
	readonly missing: ReadonlyArray<GatingCapability>;
}

/**
 * Gate a case on capability flags, keeping which ones the backend lacks so
 * its skip is declared by flag (`expected_capability_skips`), once per gap,
 * not by test name. `residue` is the case's option-derived part
 * (`rpc_path !== undefined`): when every flag holds but the residue fails,
 * the skip carries no missing flag and is declared by its path in
 * `expected_skips`; when a flag is missing, the flags cover the skip
 * whatever the residue.
 *
 * @param capabilities - the backend's declared capabilities
 * @param flags - the flags the case needs
 * @param residue - the case's option-derived condition; default `true`
 */
export const requires = <F extends GatingCapability>(
	capabilities: Pick<BackendCapabilities, F>,
	flags: ReadonlyArray<F>,
	residue = true
): CapabilityGate => {
	const missing = flags.filter((flag) => !capabilities[flag]);
	return { ok: missing.length === 0 && residue, missing };
};

/**
 * Conditional `test()` wrapper — registers a vitest case only when `cond`
 * holds; otherwise registers it as a gated skip (`test_skip_gated`), so the
 * run still surfaces the gated coverage in the report and
 * `check_declared_skips` can hold the skip to a declaration.
 *
 * A case gated on capabilities passes `requires(capabilities, [...flags])`:
 * its skip is tagged with the flags the backend lacks, covered by
 * `expected_capability_skips`. A boolean — an option-derived predicate — and
 * a gate whose flags hold but whose residue fails register a skip with no
 * missing flag, declared by its path in `expected_skips`.
 *
 * A skip with no missing flag whose cause the suite reads off what the
 * backend already passed takes `suite_reason`: the suite declares it itself
 * (`GatedSkip.reason`), so the backend owes no declaration.
 *
 * @param cond - a `CapabilityGate`, or a boolean for an option-derived predicate
 * @param name - the test name
 * @param fn - the test body
 * @param suite_reason - why the case skips, when the suite declares the skip
 *   itself; ignored when the case runs or a capability flag is missing
 */
export const test_if = (
	cond: boolean | CapabilityGate,
	name: string,
	fn: () => void | Promise<void>,
	suite_reason?: string
): void => {
	if (typeof cond === 'boolean') {
		if (cond) test(name, fn);
		else test_skip_gated(name, fn, [], suite_reason);
	} else if (cond.ok) {
		test(name, fn);
	} else if (cond.missing.length > 0) {
		test_skip_gated(name, fn, cond.missing);
	} else {
		test_skip_gated(name, fn, [], suite_reason);
	}
};
