import '../assert_dev_env.ts';

/**
 * The **full** live RPC mount for fuz_app's own spine test binary — the
 * complete action set `testing_spine_server.ts` exposes on a single RPC
 * endpoint, in one place.
 *
 * Where `default_spine_surface.ts` defines the **declared** surface
 * (`create_spine_surface_spec` / `spine_rpc_endpoints` — the
 * `create_standard_rpc_actions` bundle the spec-derived suites
 * auto-enumerate), this module defines its superset: the standard bundle
 * **plus** the families the binary live-mounts but keeps off the declared
 * surface —
 *
 * - the `_testing_*` daemon-token backdoors (`create_testing_actions`),
 * - the full cell verb set (CRUD + grant + field + item + audit),
 * - the opt-in `actor_lookup` / `actor_search` resolvers,
 * - the opt-in `self_service_role_set` toggle,
 * - the `_testing_origin_check` probe the origin conformance table drives,
 * - the `_testing_credential_read` probe the credential conformance table drives,
 * - the `_testing_shorten_credential_expiry` seam the credential-deadline
 *   suite drives,
 * - the `_testing_room_evict` and `_testing_room_gate` seams the rooms suite
 *   drives, over the room registry the WebSocket-only room verbs run on and
 *   the gate their test authorizer parks on,
 * - the `_testing_presence_evict`, `_testing_presence_withdraw`,
 *   `_testing_presence_publish`, and `_testing_presence_gate` seams the
 *   presence suite drives, over the presence registry the WebSocket-only
 *   presence verbs run on and the gate their test authorizer parks on,
 * - the `_testing_action_manifest` backdoor, appended last (it dumps the live
 *   method set for the cross-impl manifest-parity gate, so it must enumerate
 *   every method above it — and the room and presence verbs, as
 *   `transport: 'ws'`).
 *
 * Single-sourcing the mount here lets the binary, the in-process parity
 * setup, and the `spine_method_coverage` reconciliation test all build the
 * same list — so a method can never be mounted in one place and forgotten
 * in another.
 *
 * The binary's WS endpoint serves the same list: `build_full_spine_mount`
 * builds it once and hands the WS mount the protocol actions plus every RPC
 * action, twinning the Rust `testing_spine_stub`, which compiles one action
 * registry and serves it on both transports — plus the room verbs and their
 * notifications and the presence verbs and theirs, which only the WS endpoint serves (the stub's `ws_only`
 * specs, which its RPC dispatcher refuses). The reconciliation test
 * enumerates `build_full_spine_rpc_actions` with stub deps and asserts the live method set equals the tagged coverage
 * manifest; see `src/test/cross_backend/spine_method_coverage.ts`.
 *
 * @module
 */

import { SESSION_COOKIE_NAME } from '../../auth/session_cookie.ts';
import type { Action, RpcAction } from '../../actions/action_types.ts';
import { ConnectionRegistry } from '../../actions/connection_registry.ts';
import { peer_ping_action } from '../../actions/peer_ping.ts';
import { protocol_actions } from '../../actions/protocol.ts';
import { room_notification_actions } from '../../actions/room_action_specs.ts';
import {
	create_room_actions,
	DEFAULT_ROOM_RATE_LIMIT,
	RoomRateLimiter
} from '../../actions/room_actions.ts';
import { RoomRegistry } from '../../actions/room_registry.ts';
import { presence_notification_actions } from '../../actions/presence_action_specs.ts';
import { create_presence_actions } from '../../actions/presence_actions.ts';
import { PresenceRegistry } from '../../actions/presence_registry.ts';
import { create_ice_join_extra } from '../../actions/room_ice.ts';
import type { AppDeps } from '../../auth/deps.ts';
import type { DaemonTokenState } from '../../auth/daemon_token.ts';
import { create_standard_rpc_actions } from '../../auth/standard_rpc_actions.ts';
import { create_all_cell_actions } from '../../auth/all_cell_actions.ts';
import { create_actor_lookup_actions } from '../../auth/actor_lookup_actions.ts';
import { create_actor_search_actions } from '../../auth/actor_search_actions.ts';
import { create_self_service_role_actions } from '../../auth/self_service_role_actions.ts';
import type { Db } from '../../db/db.ts';
import type { RpcEndpointSpec } from '../../http/surface.ts';
import { create_stub_app_deps } from '../stubs.ts';
import { CELL_DROP_TABLES } from '../../db/cell_ddl.ts';
import { FACT_DROP_TABLES } from '../../db/fact_ddl.ts';
import {
	create_testing_action_manifest_action,
	create_testing_actions,
	create_testing_presence_actions,
	create_testing_room_actions,
	create_testing_shorten_credential_expiry_action
} from './testing_reset_actions.ts';
import { create_test_room_authorize } from './test_room_authorize.ts';
import { create_test_presence_authorize } from './test_presence_authorize.ts';
import { TestingGate } from './testing_gate.ts';
import { create_test_room_ice_env } from './test_room_ice.ts';
import { create_testing_credential_read_action } from './testing_credential_read.ts';
import { create_testing_origin_check_action } from './testing_origin_check.ts';
import { test_cell_gated_create_authorize } from './test_cell_gated_create_authorize.ts';
import { test_cell_grant_steward_revoke_authorize } from './test_cell_grant_steward_revoke_authorize.ts';
import { spine_roles } from './default_spine_surface.ts';
import { SPINE_RPC_PATH } from './spine_surface_constants.ts';
import type { RateLimiter } from '../../rate_limiter.ts';

/**
 * The domain tables the spine binary's `_testing_reset` empties beside the
 * auth ones: the `fuz_cell` and `fuz_facts` namespaces' drop lists
 * (`CELL_DROP_TABLES`, `FACT_DROP_TABLES`), children first. Without it a test
 * would see the cells and facts a previous test left. The Rust
 * `testing_spine_stub` empties the same set, taken from its `fuz_cell` /
 * `fuz_fact` column registries.
 */
const SPINE_DOMAIN_RESET_TABLES = [...CELL_DROP_TABLES, ...FACT_DROP_TABLES];

/**
 * `_testing_reset`'s `reset_state` for the full spine mount — releases every
 * request parked on the test authorizers' gates and drops every room and
 * presence set, silently, so no parked request, seat, hold, or watch outlives
 * its test, then empties
 * `SPINE_DOMAIN_RESET_TABLES` on the reset's own transaction. The Rust stub's
 * reset does the same, in the same order.
 */
const create_reset_spine_domain_state =
	(
		room_registry: RoomRegistry,
		presence_registry: PresenceRegistry,
		gates: ReadonlyArray<TestingGate>
	) =>
	async (db: Db): Promise<void> => {
		for (const gate of gates) gate.release_all();
		room_registry.clear();
		presence_registry.clear();
		for (const table of SPINE_DOMAIN_RESET_TABLES) {
			await db.query(`DELETE FROM ${table}`);
		}
	};

/**
 * The spine binary's room registry over `connections`, at the default bounds.
 * Twin of the Rust stub's `stub_room_registry`.
 *
 * @param connections - the connection registry the binary's WS endpoints share
 * @returns the registry its room verbs and room backdoors (`ROOM_TESTING_BACKDOOR_METHODS`) run on
 */
export const create_spine_room_registry = (connections: ConnectionRegistry): RoomRegistry =>
	new RoomRegistry(connections);

/**
 * The spine binary's presence registry over `connections`, at the default
 * bounds. Twin of the Rust stub's `stub_presence_registry`.
 *
 * @param connections - the connection registry the binary's WS endpoints share
 * @returns the registry its presence verbs and presence backdoors (`PRESENCE_TESTING_BACKDOOR_METHODS`) run on
 */
export const create_spine_presence_registry = (connections: ConnectionRegistry): PresenceRegistry =>
	new PresenceRegistry(connections);

/** Options for `build_full_spine_rpc_actions` / `build_full_spine_mount`. */
export interface FullSpineMountOptions {
	/**
	 * Daemon-token runtime state threaded into `create_testing_actions` — the
	 * `_testing_reset` handler mutates `keeper_account_id` after re-seeding.
	 * Pass the same instance the daemon-token middleware reads. For the
	 * coverage test (method enumeration only, handlers never run) any stub
	 * state satisfies it.
	 */
	readonly daemon_token_state: DaemonTokenState;
	/**
	 * The room registry the room verbs and room backdoors run on — built
	 * by `create_spine_room_registry` over the SAME `ConnectionRegistry` the WS
	 * endpoints register connections against (a room registry over another
	 * names no socket, and refuses every join). Omitted for enumeration: a
	 * registry over a fresh connection registry, which no handler built here
	 * ever reaches.
	 */
	readonly room_registry?: RoomRegistry;
	/**
	 * The presence registry the presence verbs and presence backdoors run on —
	 * built by `create_spine_presence_registry` over the SAME
	 * `ConnectionRegistry` as `room_registry`. Omitted for enumeration, as
	 * `room_registry` is.
	 */
	readonly presence_registry?: PresenceRegistry;
	/**
	 * The login failure limiter `account_lockout_clear` clears — the one the
	 * binary passes `create_app_server`. `null` for enumeration.
	 */
	readonly login_account_rate_limiter: RateLimiter | null;
}

/** The full mount's action lists, built once. */
interface FullSpineActions {
	readonly rpc_actions: Array<RpcAction>;
	/** The room and presence verbs, WS-only. */
	readonly ws_only_actions: Array<RpcAction>;
}

/**
 * Build the complete live RPC action list the spine test binary mounts on
 * its single endpoint: the declared `create_standard_rpc_actions` bundle plus
 * the off-surface families (`_testing_*` backdoors, cells, actor resolvers).
 *
 * `session_cookie_name` is pinned to `SESSION_COOKIE_NAME` (the binary's
 * cookie config) and `roles` to `spine_roles` (carrying `cell_editor`), so the
 * runtime-varying inputs are the daemon-token state, the room and presence
 * registries, and the login limiter.
 *
 * @param deps - the backend `AppDeps` (stub deps suffice for method enumeration)
 * @param options - daemon-token state + optional room and presence registries
 * @returns every `RpcAction` the binary exposes, in mount order
 */
export const build_full_spine_rpc_actions = (
	deps: AppDeps,
	options: FullSpineMountOptions
): Array<RpcAction> => build_full_spine_actions(deps, options).rpc_actions;

const build_full_spine_actions = (
	deps: AppDeps,
	options: FullSpineMountOptions
): FullSpineActions => {
	const room_registry =
		options.room_registry ?? create_spine_room_registry(new ConnectionRegistry({ log: null }));
	const presence_registry =
		options.presence_registry ??
		create_spine_presence_registry(new ConnectionRegistry({ log: null }));
	// One gate per registry, shared by its test authorizer, which parks a
	// `gate:<name>:<rest>` key on it, and its gate backdoor, which waits for and
	// releases what parked (twin of the Rust stub's gates).
	const room_gate = new TestingGate();
	const presence_gate = new TestingGate();
	// The room verbs, WS-only, over the test authorizer (twin of the Rust stub's
	// `TestRoomAuthorize`) — the limiter on at the defaults, which no cross case
	// nears unless it means to (it is per connection, so a fresh socket starts
	// with a full budget), as on the stub. Joins answer the test ICE env
	// (`test_room_ice.ts`, twin of the stub's `TEST_ROOM_ICE_*`). Join and watch
	// take a session only, as on the stub, so the rooms suite pins a token's
	// refusal.
	const room_actions = create_room_actions(
		{
			registry: room_registry,
			authorize: create_test_room_authorize(room_gate),
			limiter: new RoomRateLimiter(DEFAULT_ROOM_RATE_LIMIT)
		},
		{
			join_extra: create_ice_join_extra(create_test_room_ice_env()),
			admit_credential_types: ['session']
		}
	);
	// The presence verbs, WS-only, over the test authorizer (twin of the Rust
	// stub's `TestPresenceAuthorize`), watch and hold taking a session only, as
	// on the stub.
	const presence_actions = create_presence_actions(
		{ registry: presence_registry, authorize: create_test_presence_authorize(presence_gate) },
		{ admit_credential_types: ['session'] }
	);
	const actions: Array<RpcAction> = [
		...create_standard_rpc_actions(deps, {
			roles: spine_roles,
			login_account_rate_limiter: options.login_account_rate_limiter
		}),
		...create_testing_actions(deps, {
			daemon_token_state: options.daemon_token_state,
			reset_state: create_reset_spine_domain_state(room_registry, presence_registry, [
				room_gate,
				presence_gate
			])
		}),
		// Mount the directory-model `cell_gated_create` test policy (twin of the
		// Rust stub's `TestCellGatedCreateAuthorize`) so the cross-backend
		// authorizer-parity suite has a known gate: `kind: 'space'` roots are
		// admin-only, contributions are gated by the root's `policy`, and plain
		// parentless creates stay open (the other cell suites are unaffected).
		// The handler hands the governing root's `policy` to the (pure)
		// authorizer, whose `validate_policy` accepts or refuses each policy
		// write. Beside it the steward-revoke test policy (twin of the Rust
		// stub's `TestCellGrantStewardRevokeAuthorize`): a scoped `participant`
		// grant stewards its scope, for the `cell_grant_steward` cross suite.
		...create_all_cell_actions(
			{
				...deps,
				authorize_contribution: test_cell_gated_create_authorize,
				authorize_grant_revoke: test_cell_grant_steward_revoke_authorize
			},
			{ roles: spine_roles }
		),
		...create_actor_lookup_actions(deps),
		...create_actor_search_actions(deps),
		// the self-service toggle over `spine_roles` (eligible by grant path:
		// `SPINE_SELF_SERVICE_ROLE`), off the declared surface like the actor
		// resolvers — `describe_self_service_role_cross_tests` covers it
		...create_self_service_role_actions(deps, { roles: spine_roles }),
		// the origin conformance table's probe — kept out of
		// `create_testing_actions` (see its spec doc)
		create_testing_origin_check_action(),
		// the credential conformance table's probe, over the binary's keyring and
		// cookie name — out of `create_testing_actions` for the same reason
		create_testing_credential_read_action({
			keyring: deps.keyring,
			session_cookie_name: SESSION_COOKIE_NAME
		}),
		// the credential-deadline suite's shorten-only seam — kept out of
		// `create_testing_actions` for the same reason
		create_testing_shorten_credential_expiry_action(),
		// the rooms suite's eviction and gate seams, over the registry the room
		// verbs run on and the gate their authorizer parks on
		...create_testing_room_actions(room_registry, room_gate),
		// the presence suite's eviction, withdrawal, publish, and gate seams, over
		// the registry the presence verbs run on and the gate their authorizer
		// parks on
		...create_testing_presence_actions(presence_registry, presence_gate),
		// `peer/ping` is mounted on the HTTP RPC endpoint too (not just WS) so an
		// HTTP invocation reaches the handler and refuses with `peer_no_transport`
		// rather than `method_not_found`. It's a protocol action, so it's filtered
		// out of the action manifest (`create_testing_action_manifest_action`) —
		// the WS endpoint registers it via the `protocol_actions` spread.
		peer_ping_action
	];
	// Append the `_testing_action_manifest` backdoor last — it closes over the
	// complete `actions` list (plus its own spec) to dump the live method set
	// for the cross-impl manifest-parity gate, so it must come after every
	// method it enumerates. The room and presence verbs join it as
	// `transport: 'ws'`.
	const ws_only_actions = [...room_actions, ...presence_actions];
	actions.push(create_testing_action_manifest_action(actions, ws_only_actions));
	return { rpc_actions: actions, ws_only_actions };
};

/** The spine binary's RPC and WS action sets, built from one action list. */
export interface FullSpineMount {
	/** Every action on the RPC endpoint — `build_full_spine_rpc_actions`'s list. */
	readonly rpc_actions: Array<RpcAction>;
	/**
	 * The WS endpoint's actions: `protocol_actions` first, then every RPC
	 * action not already among them (`peer/ping` is on both lists), then the
	 * WS-only room and presence verbs and their notifications. The same handler instances as
	 * `rpc_actions`.
	 */
	readonly ws_actions: Array<Action>;
}

/**
 * Build the full live mount for both of the spine binary's endpoints: the
 * RPC list, and the WS list that serves the same actions behind the protocol
 * actions.
 *
 * The Rust `testing_spine_stub` serves one action registry on RPC and WS, so
 * mounting the full list on WS keeps the two spines' WS method sets equal —
 * the cell verbs among them, whose dispatcher-charged rate limit
 * `describe_ws_action_rate_limit_cross_tests` drives over a socket. The one
 * difference is `cancel`: a registered protocol action on TS, read-loop-owned
 * (never dispatched) on Rust.
 *
 * @param deps - the backend `AppDeps`
 * @param options - daemon-token state + optional room and presence registries
 * @returns the RPC and WS action lists, built once and sharing handler instances
 */
export const build_full_spine_mount = (
	deps: AppDeps,
	options: FullSpineMountOptions
): FullSpineMount => {
	const { rpc_actions, ws_only_actions } = build_full_spine_actions(deps, options);
	const protocol_methods = new Set(protocol_actions.map((action) => action.spec.method));
	return {
		rpc_actions,
		ws_actions: [
			...protocol_actions,
			...rpc_actions.filter((action) => !protocol_methods.has(action.spec.method)),
			...ws_only_actions,
			...room_notification_actions,
			...presence_notification_actions
		]
	};
};

/**
 * Daemon-token state for building the mount only to read it — the
 * `_testing_reset` handler that would write it never runs.
 */
const RESOLUTION_ONLY_DAEMON_TOKEN_STATE: DaemonTokenState = {
	current_token: 'resolution_only',
	keeper_account_id: null
};

/**
 * The spine binary's whole live RPC mount as an endpoint list, built on stub
 * deps for method resolution only — no handler built here ever runs.
 *
 * What a suite resolving off-surface methods takes as its `live_rpc_endpoints`
 * (the conformance table, the differential, and the auth-row generator), so
 * rows can name the cell verbs, the actor resolvers and the `_testing_*`
 * backdoors the spines mount beside the declared surface. The requests go to
 * the spawned backend, which runs its own handlers. Both spines mount this
 * method set (the action-manifest parity gate holds them to it).
 *
 * @returns one endpoint at `SPINE_RPC_PATH` carrying `build_full_spine_rpc_actions`'s list
 */
export const create_spine_live_rpc_endpoints = (): Array<RpcEndpointSpec> => [
	{
		path: SPINE_RPC_PATH,
		actions: build_full_spine_rpc_actions(create_stub_app_deps(), {
			login_account_rate_limiter: null,
			daemon_token_state: RESOLUTION_ONLY_DAEMON_TOKEN_STATE
		})
	}
];
