import '../assert_dev_env.ts';

/**
 * The names both sides of a cross-backend run share: the spine binaries' paths, roles
 * and `_testing_*` backdoors, and the env vars the backend configs set and a spawned
 * binary reads.
 *
 * Nothing here imports `hono` or a route handler, so a cross suite can take a path or a
 * role in a project that doesn't install the `hono` peer, such as a consumer with only a
 * Rust backend. `testing/cross_backend/default_spine_surface.ts` holds the surface the
 * handlers build. Keep imports of it, and of anything that loads `hono`, out of this module.
 *
 * @module
 */

import type { RouteAuth } from '../../http/auth_shape.ts';

/**
 * The `auth` every `_testing_*` action shares: the daemon-token credential, and no acting
 * actor. It is the only authority check on the backdoors, and some of them write to the
 * database directly, so a spec takes this constant rather than declaring its own.
 *
 * Twin of the Rust `fuz_testing::TESTING_ACTION_AUTH`.
 */
export const TESTING_ACTION_AUTH = {
	account: 'required',
	actor: 'none',
	credential_types: ['daemon_token']
} as const satisfies RouteAuth;

/** The source of `CONSUMER_TESTING_BACKDOOR_METHODS`, and part of `TESTING_BACKDOOR_METHODS`. */
const consumer_testing_backdoor_methods = [
	'_testing_reset',
	'_testing_drain_effects',
	'_testing_mint_session',
	'_testing_put_fact',
	'_testing_flood_notifications',
	'_testing_schema_snapshot',
	'_testing_migration_tracker',
	'_testing_db_invariants',
	'_testing_action_manifest',
	'_testing_origin_check',
	'_testing_credential_read',
	'_testing_shorten_credential_expiry'
] as const;

/** The source of `ROOM_TESTING_BACKDOOR_METHODS`. */
const room_testing_backdoor_methods = ['_testing_room_evict'] as const;

/** The source of `PRESENCE_TESTING_BACKDOOR_METHODS`. */
const presence_testing_backdoor_methods = [
	'_testing_presence_evict',
	'_testing_presence_withdraw',
	'_testing_presence_publish'
] as const;

/** The source of `TESTING_GATE_BACKDOOR_METHODS`. */
const gate_testing_backdoor_methods = ['_testing_gate'] as const;

/** The source of `REFERENCE_TESTING_BACKDOOR_METHODS`, and part of `TESTING_BACKDOOR_METHODS`. */
const reference_testing_backdoor_methods = [
	...room_testing_backdoor_methods,
	...presence_testing_backdoor_methods,
	...gate_testing_backdoor_methods
] as const;

/**
 * Every `_testing_*` backdoor the shipped cross suites know, the daemon-token actions a
 * test binary mounts for the harness to drive: `CONSUMER_TESTING_BACKDOOR_METHODS`, then
 * `REFERENCE_TESTING_BACKDOOR_METHODS`.
 *
 * A consumer's own seams stay off it. The testing-backdoor suite takes those as
 * `extra_methods`.
 */
export const TESTING_BACKDOOR_METHODS = [
	...consumer_testing_backdoor_methods,
	...reference_testing_backdoor_methods
] as const;

/** A `_testing_*` backdoor the shipped cross suites know — see `TESTING_BACKDOOR_METHODS`. */
export type TestingBackdoorMethod = (typeof TESTING_BACKDOOR_METHODS)[number];

/**
 * The backdoors any test binary may mount: what a consumer's
 * `capabilities.testing_backdoors` declares from (`ConsumerCapabilities`), so
 * a consumer mounting every one declares this list as it stands.
 */
export const CONSUMER_TESTING_BACKDOOR_METHODS: ReadonlyArray<ConsumerTestingBackdoorMethod> =
	Object.freeze(consumer_testing_backdoor_methods);

/** One of `CONSUMER_TESTING_BACKDOOR_METHODS`. */
export type ConsumerTestingBackdoorMethod = (typeof consumer_testing_backdoor_methods)[number];

/**
 * The backdoors a Rust `testing_*` binary built on `fuz_testing`'s kit mounts
 * (`testing_standard_specs`, then `testing_action_manifest_factory`). A Rust consumer's
 * `capabilities.testing_backdoors` spreads it and adds what its binary mounts beside
 * (`_testing_mint_session`, `_testing_put_fact`, …).
 *
 * Twin of the Rust `fuz_testing::TESTING_STANDARD_BACKDOOR_METHODS`, in its order.
 */
export const RUST_STANDARD_TESTING_BACKDOOR_METHODS: ReadonlyArray<ConsumerTestingBackdoorMethod> =
	Object.freeze([
		'_testing_reset',
		'_testing_drain_effects',
		'_testing_db_invariants',
		'_testing_credential_read',
		'_testing_origin_check',
		'_testing_shorten_credential_expiry',
		'_testing_flood_notifications',
		'_testing_action_manifest'
	]);

/**
 * The backdoors only fuz_app's reference spines mount: the room, presence and gate ones,
 * which drive the registries and test authorizers behind the `rooms` and `presence`
 * capabilities. A consumer never declares them.
 */
export const REFERENCE_TESTING_BACKDOOR_METHODS: ReadonlyArray<ReferenceTestingBackdoorMethod> =
	Object.freeze(reference_testing_backdoor_methods);

/** One of `REFERENCE_TESTING_BACKDOOR_METHODS`. */
export type ReferenceTestingBackdoorMethod = (typeof reference_testing_backdoor_methods)[number];

/**
 * The notification method every `_testing_presence_publish` sends, so the
 * presence suite tells a published frame from the registry's own events. Twin
 * of the constant of the same name in the Rust `fuz_testing`.
 */
export const TESTING_PRESENCE_PUBLISHED_METHOD = '_testing_presence_published';

/**
 * The room registry's backdoors, `REFERENCE_TESTING_BACKDOOR_METHODS`' entries
 * a reference spine mounts beside the room verbs: what
 * `describe_spine_cross_suites` requires of a backend declaring `rooms`.
 */
export const ROOM_TESTING_BACKDOOR_METHODS: ReadonlyArray<ReferenceTestingBackdoorMethod> =
	Object.freeze(room_testing_backdoor_methods);

/**
 * The presence registry's backdoors, `REFERENCE_TESTING_BACKDOOR_METHODS`'
 * entries a reference spine mounts beside the presence verbs: what
 * `describe_spine_cross_suites` requires of a backend declaring `presence`.
 */
export const PRESENCE_TESTING_BACKDOOR_METHODS: ReadonlyArray<ReferenceTestingBackdoorMethod> =
	Object.freeze(presence_testing_backdoor_methods);

/**
 * The backdoor that waits for and releases requests the test authorizers park
 * (`TestingGate`). `describe_spine_cross_suites` requires it of a backend declaring `rooms`
 * or `presence`.
 */
export const TESTING_GATE_BACKDOOR_METHODS: ReadonlyArray<ReferenceTestingBackdoorMethod> =
	Object.freeze(gate_testing_backdoor_methods);

/** RPC endpoint mount path. */
export const SPINE_RPC_PATH = '/api/rpc';

/** Ungated WebSocket endpoint mount path. */
export const SPINE_WS_PATH = '/api/ws';

/**
 * Mount prefix of the account REST routes (login, logout, password, status,
 * signup, bootstrap) on both spine binaries. The `SPINE_ACCOUNT_*_PATH`
 * constants below are the routes under it the suites drive.
 */
export const SPINE_ACCOUNT_PATH_PREFIX = '/api/account';

export const SPINE_ACCOUNT_LOGIN_PATH = '/api/account/login';

export const SPINE_ACCOUNT_LOGOUT_PATH = '/api/account/logout';

export const SPINE_ACCOUNT_PASSWORD_PATH = '/api/account/password';

export const SPINE_ACCOUNT_STATUS_PATH = '/api/account/status';

export const SPINE_ACCOUNT_SIGNUP_PATH = '/api/account/signup';

/** The bootstrap route, which the default backend configs set as `BackendConfig.bootstrap_path`. */
export const SPINE_ACCOUNT_BOOTSTRAP_PATH = '/api/account/bootstrap';

/**
 * The audit-log SSE stream's path on both spine binaries, and the default of
 * `BackendConfig.sse_path`. The declared surface lists the route only when
 * `ctx.audit_sse` is set (`testing/cross_backend/default_spine_surface.ts`).
 */
export const SPINE_SSE_PATH = '/api/admin/audit/stream';

/**
 * The request-body cap both spines ship by default, 1 MiB (`DEFAULT_BODY_LIMIT_BYTES`, the
 * same name in TS and in `fuz_http`). A literal rather than an import of the TS constant,
 * since the body-size suites pin the value the two spines share.
 */
export const SPINE_BODY_LIMIT_DEFAULT_BYTES = 1024 * 1024;

/**
 * The app role the role-shaped `cell_grant` cases use. It has no grant path, so no offer,
 * assign or self-service call confers it, and the suites seed its holder through
 * `extra_accounts`.
 *
 * Must match the `cell_editor` entry in the Rust stub's `RoleRegistry`.
 */
export const SPINE_CELL_EDITOR_ROLE = 'cell_editor';

/**
 * The app role the conferral suites offer and assign unless `SpineSuiteRoles.conferral`
 * names another. Only an admin can grant it (`grant_paths: ['admin']`), globally or in a
 * `SPINE_SCOPE_KIND` scope.
 *
 * Must match the `participant` entry in the Rust stub's `RoleRegistry`.
 */
export const SPINE_PARTICIPANT_ROLE = 'participant';

/**
 * An admin-grantable app role declared `revoked_with` `SPINE_PARTICIPANT_ROLE`: an admin's
 * revoke of an actor's global `participant` grant revokes its `participant_lead` grants
 * with it (`RoleSpec.revoked_with`).
 *
 * Must match the `participant_lead` entry in the Rust stub's `RoleRegistry`.
 */
export const SPINE_PARTICIPANT_LEAD_ROLE = 'participant_lead';

/**
 * The app role the spine binaries' `self_service_role_set` toggles. An admin can grant it
 * too (`grant_paths: ['admin', 'self_service']`), and it applies at the global scope only.
 *
 * Must match the `volunteer` entry in the Rust stub's `RoleRegistry`.
 */
export const SPINE_SELF_SERVICE_ROLE = 'volunteer';

/**
 * The scope kind `SPINE_PARTICIPANT_ROLE` and `SPINE_PARTICIPANT_LEAD_ROLE` apply at, and
 * the `cell.kind` of its scopes. A scope exists while a live `space` cell has its id
 * (`create_cell_scope_kind`, the Rust `CellScopeExists`), and the cell's `cell_delete`
 * tears it down. The scoped suites make one with `create_spine_space_scope` by default.
 *
 * Must match the Rust stub's registry.
 */
export const SPINE_SCOPE_KIND = 'space';

/**
 * The path of the spine binaries' second WebSocket endpoint: the same actions as
 * `SPINE_WS_PATH`, behind `SPINE_ROLE_GATED_WS_ROLES`. An account can hold a socket on each
 * at once.
 *
 * Must match the Rust `testing_spine_stub`'s gated mount.
 */
export const SPINE_ROLE_GATED_WS_PATH = '/api/gated/ws';

/**
 * The roles `SPINE_ROLE_GATED_WS_PATH` requires, any-of: `admin`, the gate a
 * privileged-broadcast socket uses, and `participant`, a role that can be
 * granted scoped — so the suite can revoke a scoped grant of a listed role
 * and see nothing close. Must match the Rust `testing_spine_stub`'s gated
 * mount.
 */
export const SPINE_ROLE_GATED_WS_ROLES: ReadonlyArray<string> = Object.freeze([
	'admin',
	SPINE_PARTICIPANT_ROLE
]);

/**
 * The committed expected-schema fixture for the spine `/ready` gate: the columns a fresh
 * full bootstrap (auth, cell and fact) produces. Both spine binaries read this one file.
 *
 * Regenerate it by running `src/test/cross_backend/spine_expected_schema.db.test.ts` with
 * `UPDATE_SCHEMA_READY=1`.
 */
export const SPINE_EXPECTED_SCHEMA_URL: URL = new URL('./expected_schema.json', import.meta.url);

/**
 * Env var that turns on both spine binaries' login and bootstrap rate limiters. It reads
 * any stringbool (`true`, `1`, `off`, …). Unset is off, and an unrecognized value refuses
 * to boot.
 */
export const LOGIN_RATE_LIMIT_ENABLED_ENV = 'FUZ_LOGIN_RATE_LIMIT_ENABLED';

/**
 * Env var that turns on both spine binaries' action rate limiters: per IP, per account, and
 * per account for mutations, each shared by the RPC and WS endpoints. Read as
 * `LOGIN_RATE_LIMIT_ENABLED_ENV` is.
 */
export const ACTION_RATE_LIMIT_ENABLED_ENV = 'FUZ_ACTION_RATE_LIMIT_ENABLED';

/**
 * Env var replacing every action limiter's `max_attempts` on both spine binaries, a
 * positive integer up to 2³² − 1. The windows stay the defaults'
 * (`default_action_ip_rate_limit`, `default_action_account_rate_limit`,
 * `default_action_mutation_rate_limit`).
 *
 * Both refuse to boot on any other value, or when it is set while
 * `ACTION_RATE_LIMIT_ENABLED_ENV` is off, so a suite never asserts a throttle the backend
 * didn't build.
 */
export const ACTION_RATE_LIMIT_MAX_ATTEMPTS_ENV = 'FUZ_ACTION_RATE_LIMIT_MAX_ATTEMPTS';

/**
 * Env var putting a budget of this many attempts on `ACTION_METHOD_RATE_LIMIT_METHOD` alone
 * (`AppServerOptions.action_method_rate_limits` on TS, `ActionRateLimits::with_method` on
 * Rust). The window and `max_keys` stay `default_action_ip_rate_limit`'s. Its values, and
 * what refuses to boot, are `ACTION_RATE_LIMIT_MAX_ATTEMPTS_ENV`'s.
 */
export const ACTION_METHOD_RATE_LIMIT_MAX_ATTEMPTS_ENV =
	'FUZ_ACTION_METHOD_RATE_LIMIT_MAX_ATTEMPTS';

/**
 * The method `ACTION_METHOD_RATE_LIMIT_MAX_ATTEMPTS_ENV` budgets on both spine
 * binaries: `cell_get`, an `'ip'`-classed public read mounted on both
 * transports, and no other action rate-limit case's method, so its stacked
 * budget changes no other case's counts.
 */
export const ACTION_METHOD_RATE_LIMIT_METHOD = 'cell_get';

/**
 * Env var replacing the audit stream's keep-alive interval on both spine binaries, a
 * positive integer of ms up to 2³¹ − 1. Unset keeps `SSE_KEEP_ALIVE_INTERVAL_MS`, and
 * anything else refuses to boot.
 */
export const AUDIT_SSE_KEEP_ALIVE_MS_ENV = 'FUZ_AUDIT_SSE_KEEP_ALIVE_MS';

/**
 * Env var replacing the WS endpoints' receive timeout on both spine binaries, a positive
 * integer of ms up to 2³¹ − 1. Unset keeps `DEFAULT_WS_RECEIVE_TIMEOUT`, and anything else
 * refuses to boot.
 */
export const WS_RECEIVE_TIMEOUT_MS_ENV = 'FUZ_WS_RECEIVE_TIMEOUT_MS';

/**
 * Env var naming the TS spine backend's root dir, set by
 * `ts_spine_backend_config`; the spawned binary writes its daemon token to
 * `{dir}/run/daemon_token`, which must match `bootstrap.daemon_token_path`.
 */
export const TS_SPINE_DIR_ENV = 'FUZ_TESTING_TS_SPINE_DIR';
