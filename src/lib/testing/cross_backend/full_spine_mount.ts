import '../assert_dev_env.ts';

/**
 * The full live mount of fuz_app's own spine test binary, in one place, so the
 * binary and whatever reads its method list build the same one.
 *
 * `default_spine_surface.ts` defines the **declared** surface, the
 * `create_standard_rpc_actions` bundle the spec-derived suites enumerate. This
 * module's RPC list is that bundle plus the families the binary mounts and
 * keeps off the declared surface:
 *
 * - the `_testing_*` daemon-token backdoors: `create_testing_actions`, and the
 *   ones appended here;
 * - the cell verbs (CRUD, grants, fields, members, audit);
 * - the opt-in `actor_lookup`, `actor_search` and `self_service_role_set`;
 * - `peer/ping`.
 *
 * The room and presence verbs are served on the WebSocket endpoint alone. Their
 * backdoors (`_testing_room_evict`, the `_testing_presence_*` methods,
 * `_testing_gate`) are on the RPC list, over the same registries and gate the
 * verbs run on.
 *
 * Twin of the Rust `testing_spine_stub`'s mount.
 *
 * @module
 */

import { SESSION_COOKIE_NAME } from '../../auth/session_cookie.ts';
import type { Action, RpcAction } from '../../actions/action_types.ts';
import { ConnectionRegistry } from '../../actions/connection_registry.ts';
import { peer_ping_action } from '../../actions/peer_ping.ts';
import { protocol_actions } from '../../actions/protocol.ts';
import { room_notification_actions } from '../../actions/room_action_specs.ts';
import { create_room_actions } from '../../actions/room_actions.ts';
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
import { CELL_DROP_TABLES } from '../../db/cell_migrations.ts';
import { FACT_DROP_TABLES } from '../../db/fact_migrations.ts';
import {
	create_testing_action_manifest_action,
	create_testing_actions,
	create_testing_gate_actions,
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
 * The domain tables the spine binary's `_testing_reset` empties beside the auth
 * ones, children first. The Rust `testing_spine_stub` empties the same tables,
 * from `fuz_cell::CELL_DROP_TABLES` and `fuz_fact::FACT_DROP_TABLES`.
 */
const SPINE_DOMAIN_RESET_TABLES = [...CELL_DROP_TABLES, ...FACT_DROP_TABLES];

/**
 * `_testing_reset`'s `reset_state` for the full spine mount. It releases every
 * request parked on the test authorizers' gate and drops every room and
 * presence set, silently, so no parked request, seat, hold, or watch outlives
 * its test. Then it empties `SPINE_DOMAIN_RESET_TABLES` on the reset's own
 * transaction. The Rust stub's reset does the same, in the same order.
 */
const create_reset_spine_domain_state =
	(room_registry: RoomRegistry, presence_registry: PresenceRegistry, gate: TestingGate) =>
	async (db: Db): Promise<void> => {
		gate.release_all();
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
 */
export const create_spine_room_registry = (connections: ConnectionRegistry): RoomRegistry =>
	new RoomRegistry(connections);

/**
 * The spine binary's presence registry over `connections`, at the default
 * bounds. Twin of the Rust stub's `stub_presence_registry`.
 *
 * @param connections - the connection registry the binary's WS endpoints share
 */
export const create_spine_presence_registry = (connections: ConnectionRegistry): PresenceRegistry =>
	new PresenceRegistry(connections);

export interface FullSpineMountOptions {
	/**
	 * The instance the daemon-token middleware reads: `_testing_reset` points
	 * its `keeper_account_id` at the keeper it seeds. Any state does when the
	 * mount is built only to read its method list.
	 */
	readonly daemon_token_state: DaemonTokenState;
	/**
	 * The room registry the room verbs and room backdoors run on, built by
	 * `create_spine_room_registry` over the same `ConnectionRegistry` the WS
	 * endpoints register connections in. Omit it only to read the method list:
	 * the default is over a fresh connection registry, which knows no socket, so
	 * every join would be refused.
	 */
	readonly room_registry?: RoomRegistry;
	/**
	 * The presence registry the presence verbs and presence backdoors run on,
	 * built by `create_spine_presence_registry` over the same
	 * `ConnectionRegistry` as `room_registry`, and omitted only as it is.
	 */
	readonly presence_registry?: PresenceRegistry;
	/**
	 * The login failure limiter `account_lockout_clear` clears: the one the
	 * binary passes `create_app_server`, or `null` for none.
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
 * Every action on the spine test binary's one RPC endpoint, in mount order: the
 * declared `create_standard_rpc_actions` bundle, then what the binary keeps off
 * the declared surface, `_testing_action_manifest` last. The room and presence
 * verbs are WebSocket-only and not in it (`build_full_spine_mount`).
 *
 * The session cookie name is `SESSION_COOKIE_NAME` and the roles are
 * `spine_roles`.
 *
 * @param deps - stub deps do when no handler will run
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
	// One gate, shared by the room and presence test authorizers, which park a
	// `gate:<name>:<rest>` key on it, and `_testing_gate`, which waits for and
	// releases what parked (twin of the Rust stub's gate).
	const gate = new TestingGate();
	// The room verbs, WS-only, over the test authorizer (twin of the Rust stub's
	// `TestRoomAuthorize`) — the limiter on at the defaults, which no cross case
	// nears unless it means to (it is per connection, so a fresh socket starts
	// with a full budget), as on the stub. Joins answer the test ICE env
	// (`test_room_ice.ts`, twin of the stub's `TEST_ROOM_ICE_*`). Join and watch
	// take a session only, the default, as on the stub, so the rooms suite pins a
	// token's refusal.
	const room_actions = create_room_actions(
		{ registry: room_registry, authorize: create_test_room_authorize(gate) },
		{ join_extra: create_ice_join_extra(create_test_room_ice_env()) }
	);
	// The presence verbs, WS-only, over the test authorizer (twin of the Rust
	// stub's `TestPresenceAuthorize`), watch and hold taking a session only, the
	// default, as on the stub.
	const presence_actions = create_presence_actions({
		registry: presence_registry,
		authorize: create_test_presence_authorize(gate)
	});
	const actions: Array<RpcAction> = [
		...create_standard_rpc_actions(deps, {
			roles: spine_roles,
			login_account_rate_limiter: options.login_account_rate_limiter
		}),
		...create_testing_actions(deps, {
			daemon_token_state: options.daemon_token_state,
			reset_state: create_reset_spine_domain_state(room_registry, presence_registry, gate)
		}),
		// the cell verbs over the test create and steward-revoke policies
		// (`test_cell_gated_create_authorize.ts`,
		// `test_cell_grant_steward_revoke_authorize.ts`)
		...create_all_cell_actions(
			{
				...deps,
				authorize_create: test_cell_gated_create_authorize,
				authorize_grant_revoke: test_cell_grant_steward_revoke_authorize
			},
			{ roles: spine_roles }
		),
		...create_actor_lookup_actions(deps),
		...create_actor_search_actions(deps),
		// the self-service toggle over `spine_roles` (eligible by grant path:
		// `SPINE_SELF_SERVICE_ROLE`), off the declared surface like the actor
		// resolvers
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
		// the rooms suite's eviction seam, over the registry the room verbs run on
		...create_testing_room_actions(room_registry),
		// the presence suite's eviction, withdrawal, and publish seams, over the
		// registry the presence verbs run on
		...create_testing_presence_actions(presence_registry, gate),
		// both suites' gate seam, over the gate their authorizers park on
		...create_testing_gate_actions(gate),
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
	 * WS-only room and presence verbs and their notifications.
	 */
	readonly ws_actions: Array<Action>;
}

/**
 * The action lists of the spine binary's RPC and WS endpoints, built once, so an
 * action on both is one handler instance over the same registries and gate.
 *
 * The Rust `testing_spine_stub` serves one action registry on both transports,
 * so serving the whole RPC list on WS keeps the requests the two spines serve
 * there equal. TS also registers notifications, which Rust's registry leaves
 * out: `cancel`, which Rust's read loop handles, and the room and presence ones.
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
 * The spine binary's live RPC mount as one endpoint at `SPINE_RPC_PATH`, for its
 * specs only: the handlers are built on stub deps and are not for calling.
 *
 * Pass it as a suite's `live_rpc_endpoints`, so the suite can name the methods
 * the spines mount beside the declared surface. Its requests go to the spawned
 * backend, which runs its own handlers.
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
