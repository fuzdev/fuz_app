import '../assert_dev_env.ts';

/**
 * The capability vocabulary of the cross-backend suites: what a backend may
 * support, declared on its config, and the gate a case puts on it.
 *
 * A suite gates a case with `test_if(requires(capabilities, ['ws']), name, fn)`.
 * On a backend without the flag the case registers as a skip tagged with the
 * flags the backend lacks. A suite never branches on a backend's name: a
 * difference it would need that for is a missing flag here. A fact about a
 * backend that no suite reads is no capability.
 *
 * Who states a capability depends on what it describes:
 *
 * - **The backend's own mounts** (`MountFlag`, and the `testing_backdoors`
 *   list) have no default. Every config states each one, so one left out is a
 *   type error rather than suites skipped unnoticed.
 *   `describe_capability_mounts_cross_tests` holds each flag a request can
 *   observe to what the backend mounts, `false` as much as `true`.
 * - **What a family guarantees** (`FamilyDefaultCapabilities`) comes from
 *   `ts_default_capabilities` or `rust_default_capabilities`: the declared spine
 *   surface, the spine's fallback and host gate, and the behavior of the
 *   family's reference runtime (Node for TS, hyper for Rust). A backend on
 *   another runtime, such as Bun, overrides the runtime's.
 * - **The reference policies** (`ReferencePolicyCapability`) are fuz_app's own.
 *   The backend config builders set each `false` for a consumer. Their skips
 *   need no declaration in `expected_capability_skips`, and naming one there
 *   throws.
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
 * The refusals a runtime makes before the app runs, which
 * `BackendCapabilities.runtime_refusals` declares: `empty_host`, a WebSocket
 * upgrade whose first `Host` line is empty; `repeated_host`, any request with
 * more than one `Host` line; `encoded_dot_segment`, any request whose path has a
 * `.` or `..` segment written with a `%2e`.
 */
export const RUNTIME_REFUSALS = ['empty_host', 'repeated_host', 'encoded_dot_segment'] as const;

/** One of `RUNTIME_REFUSALS`. */
export type RuntimeRefusal = (typeof RUNTIME_REFUSALS)[number];

/**
 * What a backend supports. Add a flag here before a suite reads it, and say
 * what `true` promises, which is what the suites that gate on it rely on.
 */
export interface BackendCapabilities {
	/** The backend serves WebSocket upgrades on its `ws_path`. */
	readonly ws: boolean;
	/** The backend serves the audit-log SSE stream on its `sse_path`. */
	readonly sse: boolean;
	/**
	 * The plain cell verbs (`cell_create`, `cell_get`, `cell_update`,
	 * `cell_delete`, `cell_find`) are mounted on the backend's RPC path, over a
	 * database with the `fuz_cell` migration namespace.
	 */
	readonly cell_crud: boolean;
	/**
	 * The cell verbs beyond plain CRUD (`cell_grant_*`, `cell_field_*`,
	 * `cell_item_*`, `cell_clone`, `cell_audit_find`) are mounted on the
	 * backend's RPC path. A backend mounting only plain CRUD states
	 * `cell_crud: true, cell_relations: false`.
	 */
	readonly cell_relations: boolean;
	/**
	 * The account-lifecycle admin verbs (`account_delete`, `account_undelete`,
	 * `account_purge`) are mounted on the backend's RPC path.
	 *
	 * They come with `create_admin_actions`, so they are on the standard declared
	 * surface, and the suites derived from it cover their wire shape and auth
	 * whatever this flag says. It gates the behavior a generated call can't
	 * drive, such as deleting an account and then restoring it.
	 */
	readonly account_lifecycle: boolean;
	/**
	 * The cell-gated fact route (`GET /api/cells/:cell_id/facts/:hash`) is
	 * mounted, over a database with the `fuz_facts` migration namespace. The
	 * admin bare-hash route is its own flag, `fact_serving_admin_hash`.
	 *
	 * The backend also mounts the `_testing_put_fact` seeder and declares it in
	 * `testing_backdoors`.
	 *
	 * The missing-disk-file case of `describe_fact_serving_cross_tests` needs a
	 * backend that serves external facts from disk. One that hands them off by
	 * X-Accel answers `200` and leaves the missing file to nginx, so it fails the
	 * case.
	 */
	readonly fact_serving: boolean;
	/**
	 * The admin-only bare-hash fact route (`GET /api/facts/:hash`) is mounted. A
	 * backend serving only the cell-gated route states
	 * `fact_serving: true, fact_serving_admin_hash: false`.
	 */
	readonly fact_serving_admin_hash: boolean;
	/**
	 * The readiness route (`GET /ready`) is mounted, and answers
	 * `200 {ready: true}` on a freshly bootstrapped database.
	 */
	readonly ready: boolean;
	/**
	 * The account surface serves `GET /api/account/status`. It is bundled into
	 * `create_account_route_specs` and the Rust `account_router`, so only a
	 * backend that leaves the route out on purpose states `false`.
	 */
	readonly account_status: boolean;
	/**
	 * The backend can send a JSON-RPC request to a connected client and await its
	 * typed reply.
	 *
	 * State `true` once `peer/ping` is mounted on the WebSocket endpoint **and**
	 * the HTTP RPC endpoint, where the suites expect it refused for having no
	 * socket to answer on.
	 */
	readonly peer_request: boolean;
	/**
	 * The backend's HTTP server accepts WebSocket frames written in the same TCP
	 * write as the upgrade request, and hands them to the socket once the
	 * handshake completes.
	 *
	 * `true` for Node, for Bun from 1.5.0 (the tested floor), and for the Rust
	 * spine.
	 */
	readonly ws_handshake_pipelining: boolean;
	/**
	 * The backend drops the connection of a client that sends pings and reads
	 * nothing, within 20 seconds of its pongs backing up.
	 *
	 * `true` for Node, whose `ws` has a limit on unsent pongs (8.23.1 does, 8.22.0
	 * doesn't), and for the Rust spine. `false` for Bun, which keeps the connection.
	 */
	readonly ws_unread_ping_cut: boolean;
	/**
	 * The backend's WebSocket endpoint mounts the self-service account actions
	 * (`account_verify` and `account_session_revoke_all` among them), so a socket
	 * can revoke the session it runs on. A consumer's endpoint carries whatever
	 * its domain mounts, so state `true` once the account actions are there.
	 */
	readonly ws_account_actions: boolean;
	/**
	 * The backend's cell verbs run under the two test policies of the reference
	 * spines: `test_cell_gated_create_authorize` on create, and
	 * `test_cell_grant_steward_revoke_authorize` on revoking a grant.
	 */
	readonly cell_gated_create: boolean;
	/**
	 * The backend mounts a second, role-gated WebSocket endpoint beside its
	 * ungated `ws_path`. `describe_spine_cross_suites` expects it at
	 * `SPINE_ROLE_GATED_WS_PATH`, requiring one of `SPINE_ROLE_GATED_WS_ROLES`,
	 * unless its `ws_role_gated` override says otherwise.
	 */
	readonly ws_role_gated: boolean;
	/**
	 * The room verbs (`create_room_actions`) are mounted on the backend's ungated
	 * `ws_path`, with the test room authorizer and the rest of the setup that
	 * `testing/cross_backend/rooms_ws.ts` describes.
	 *
	 * A backend declaring it also mounts the `ROOM_TESTING_BACKDOOR_METHODS` and
	 * `TESTING_GATE_BACKDOOR_METHODS`, and declares them in `testing_backdoors`.
	 */
	readonly rooms: boolean;
	/**
	 * The presence verbs (`create_presence_actions`) are mounted on the backend's
	 * ungated `ws_path`, with the test presence authorizer and the rest of the
	 * setup that `testing/cross_backend/presence_ws.ts` describes.
	 *
	 * A backend declaring it also mounts the `PRESENCE_TESTING_BACKDOOR_METHODS`
	 * and `TESTING_GATE_BACKDOOR_METHODS`, and declares them in
	 * `testing_backdoors`.
	 */
	readonly presence: boolean;
	/**
	 * A refused WebSocket upgrade carries its refusal body, the flat
	 * `{error, ...}` the same refusal answers over plain HTTP. Not a gate: where
	 * it is `false`, a case that asserts an upgrade's refusal accepts an empty
	 * body, and still checks one that is sent.
	 *
	 * `false` on Node, where `@hono/node-server` drops a refused upgrade's body.
	 * `true` on Bun and the Rust spine.
	 */
	readonly ws_refusal_body: boolean;
	/**
	 * The requests the runtime refuses itself, before the app runs. Not a gate:
	 * the request header and request target wire legs
	 * (`describe_request_header_conformance_wire_cross_tests`,
	 * `describe_request_target_conformance_wire_cross_tests`) expect the
	 * runtime's bodiless `400` for a row naming a refusal the backend declares
	 * (`empty_host` on the upgrade alone), and the table's own answer otherwise.
	 *
	 * `['empty_host', 'encoded_dot_segment']` on Node, `['repeated_host']` on Bun,
	 * and `[]` on the Rust spine, whose host gate answers both `Host` cases and
	 * whose router reads the segment as text.
	 */
	readonly runtime_refusals: ReadonlyArray<RuntimeRefusal>;
	/**
	 * The backend's runtime resolves dot segments (`.` and `..`, literal or
	 * percent-encoded) before the app sees the request, so the router reads
	 * `/api/../health` as `/health`. Not a gate: the request target wire leg
	 * (`describe_request_target_conformance_wire_cross_tests`) expects a row's
	 * `expect_where_dot_segments_resolved` answer where this is `true`, and its
	 * raw-path `expect` otherwise.
	 *
	 * `true` on Node and Bun, and in-process, where a `Request` does the same.
	 * Node refuses the percent-encoded ones first (`runtime_refusals`).
	 * `false` on the Rust spine, whose router matches the raw path.
	 */
	readonly runtime_resolves_dot_segments: boolean;
	/**
	 * An unmatched path outside `/api` is answered by the spine's own fallback, a
	 * plain-text `404 Not Found`. A backend serving a static or SPA fallback of
	 * its own there states `false`.
	 */
	readonly spine_fallback: boolean;
	/**
	 * The host gate is on, refusing a `Host` that is neither loopback nor
	 * allowlisted with 403 `forbidden_host`. A backend running with it off
	 * (`host_gate: false` on `create_app_server`) states `false`.
	 */
	readonly host_gate: boolean;
	/**
	 * The `_testing_*` backdoors the backend mounts on its RPC endpoint. A
	 * consumer lists them from `CONSUMER_TESTING_BACKDOOR_METHODS` and leaves its
	 * own seams off. The list has to match the mount:
	 * `describe_testing_backdoor_cross_tests` fails on a listed method that isn't
	 * mounted, and on a known one that is mounted and not listed.
	 *
	 * `describe_spine_cross_suites` throws when one it can't run without is
	 * missing: `_testing_reset`, `_testing_drain_effects`,
	 * `_testing_db_invariants`, or one that a declared capability needs, such as
	 * `_testing_put_fact` for `fact_serving`. A suite whose every case needs some
	 * other one skips, naming it.
	 *
	 * `default_cross_process_setup` throws without `_testing_db_invariants` too.
	 * `exclude_db_invariants: {all: reason}` on the setup lifts both.
	 */
	readonly testing_backdoors: ReadonlyArray<TestingBackdoorMethod>;
}

/** The flags every backend config states: they have no family default. */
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
 * The flags for fuz_app's own test policies. No request can tell one from a
 * consumer's own authorizer over the same verbs, so no consumer declares one.
 */
export const REFERENCE_POLICY_CAPABILITIES = [
	'cell_gated_create',
	'rooms',
	'presence'
] as const satisfies ReadonlyArray<keyof BackendCapabilities>;

/** One of `REFERENCE_POLICY_CAPABILITIES`. */
export type ReferencePolicyCapability = (typeof REFERENCE_POLICY_CAPABILITIES)[number];

export const is_reference_policy_capability = (flag: string): flag is ReferencePolicyCapability =>
	(REFERENCE_POLICY_CAPABILITIES as ReadonlyArray<string>).includes(flag);

/**
 * Why the cases gated on each reference policy skip on a backend without it. The
 * skip itself is tagged with the flag alone, not with this text.
 */
export const REFERENCE_POLICY_SKIP_REASONS: Readonly<Record<ReferencePolicyCapability, string>> =
	Object.freeze({
		cell_gated_create:
			"drives the test cell create authorizer, which only fuz_app's reference spines mount",
		rooms: "drives the test room authorizer, which only fuz_app's reference spines mount",
		presence: "drives the test presence authorizer, which only fuz_app's reference spines mount"
	});

/** Every reference policy off, as on every consumer's backend. */
export const REFERENCE_POLICIES_OFF: Readonly<Record<ReferencePolicyCapability, false>> =
	Object.freeze({ cell_gated_create: false, rooms: false, presence: false });

/**
 * What a consumer's backend config declares: every capability but the
 * reference policies, its `testing_backdoors` from
 * `CONSUMER_TESTING_BACKDOOR_METHODS`.
 */
export type ConsumerCapabilities = Omit<
	BackendCapabilities,
	ReferencePolicyCapability | 'testing_backdoors'
> & {
	readonly testing_backdoors: ReadonlyArray<ConsumerTestingBackdoorMethod>;
};

/**
 * A consumer's declared capabilities as a backend's: each reference policy
 * `false`.
 */
export const to_consumer_backend_capabilities = (
	capabilities: ConsumerCapabilities
): BackendCapabilities => ({ ...capabilities, ...REFERENCE_POLICIES_OFF });

/**
 * A reference spine's capabilities: its declared ones with every reference
 * policy `true` and the `REFERENCE_TESTING_BACKDOOR_METHODS` added to its
 * `testing_backdoors`. For fuz_app's own spine presets alone.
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
 *   testing_backdoors: ['_testing_reset', '_testing_drain_effects', '_testing_db_invariants'],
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
 * declared.
 */
export const ANSWER_CAPABILITIES = [
	'ws_refusal_body',
	'runtime_resolves_dot_segments'
] as const satisfies ReadonlyArray<keyof BackendCapabilities>;

/** One of `ANSWER_CAPABILITIES`. */
export type AnswerCapability = (typeof ANSWER_CAPABILITIES)[number];

/**
 * The flags a case can be gated on (`requires`): every boolean flag of
 * `BackendCapabilities` but the `ANSWER_CAPABILITIES`. A new boolean flag gates
 * unless it is listed there.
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
 * policies, whose skips need no declaration.
 */
export type ConsumerGatingCapability = Exclude<GatingCapability, ReferencePolicyCapability>;

/**
 * The capabilities an in-process suite declares. A `true` here doesn't mount
 * anything: a test calls only the suites whose surface its app mounts, and one
 * whose app mounts a surface left `false` spreads these and sets the flag.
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
	// the default app mounts no `peer/ping`
	peer_request: false,
	// needs raw bytes written to a real socket
	ws_handshake_pipelining: false,
	// needs a real socket whose client stops reading
	ws_unread_ping_cut: false,
	// needs a real socket's frames in wire order
	ws_account_actions: false,
	// the default app mounts no test cell policy
	cell_gated_create: false,
	// WebSocket mounts of the spine binaries
	ws_role_gated: false,
	rooms: false,
	presence: false,
	// no case upgrades in-process; Hono's own refusals carry their bodies
	ws_refusal_body: true,
	// no server runtime sits ahead of the app
	runtime_refusals: Object.freeze([]),
	// A `Request` built from a URL resolves dot segments, as both TS runtimes do.
	runtime_resolves_dot_segments: true,
	// The test app serves no fallback of its own.
	spine_fallback: true,
	// `create_app_server` mounts the host gate by default.
	host_gate: true,
	// the default app mounts no `_testing_*` action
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
 * The gate a case puts on capability flags, for `test_if`.
 *
 * @param residue - a condition read off the suite's options, such as
 *   `rpc_path !== undefined`. When it alone fails, the case skips with `missing`
 *   empty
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
 * `test()` when `cond` holds. Otherwise the case registers as a gated skip, which
 * `check_declared_skips` holds to a declaration:
 *
 * - with flags missing, each one in `expected_capability_skips`, except a
 *   reference policy, which needs none
 * - with none missing (`cond` is `false`, or only the gate's residue fails), the
 *   test's path in `expected_skips`, unless `suite_reason` is given
 *
 * @param suite_reason - why the case skips, when the suite reads the cause off
 *   what the backend already passed; ignored when the case runs or a flag is
 *   missing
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
