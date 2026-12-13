import '../assert_dev_env.ts';

/**
 * Per-test fixture protocol shared by in-process and cross-process
 * transports.
 *
 * Each standard suite body takes a required
 * `setup_test: () => Promise<TestFixture>` callback and invokes it once
 * per test. The fixture carries everything a test needs to fire requests
 * and assert on a single bootstrapped keeper account — transport,
 * account / actor identity, three header builders, a multi-account mint
 * factory, and (in-process only) the in-memory keyring + raw backend.
 *
 * The cross-process producer `default_cross_process_setup` lives here,
 * alongside the spawn-a-backend transport plumbing — it implements the
 * `SetupTest` contract by spawning a binary and bootstrapping over real
 * HTTP. The in-process producers (`default_in_process_setup` /
 * `default_in_process_suite_options`, which wrap `create_test_app`) live
 * in the sibling `in_process_setup.ts` so this module — and the
 * cross-process consumers that import it — stay free of the in-process
 * Hono app and its optional `hono` peer dependency.
 *
 * @module
 */

import {
	array,
	boolean,
	literal,
	number,
	parse,
	string,
	strip_object,
	type Infer,
	type AnySchema
} from '@fuzdev/fuz_schema/schema.ts';

import { USERNAME_LENGTH_MAX, Uuid } from '../../primitive_schemas.ts';
import { ROLE_KEEPER } from '../../auth/role_schema.ts';
import { format_issues } from '../../schema_issues.ts';

import { account_verify_action_spec } from '../../auth/account_action_specs.ts';
import { DAEMON_TOKEN_HEADER } from '../../auth/daemon_token.ts';
import { DEFAULT_TEST_PASSWORD } from '../test_credentials.ts';
import type { TestAccount } from '../test_app.ts';
import type { BackendCapabilities } from './capabilities.ts';
import { create_fetch_transport, type FetchTransport } from '../transports/fetch_transport.ts';
import { MigrationTracker, type SchemaSnapshot } from '../schema_introspect.ts';
import { ActionManifest } from './action_manifest.ts';
import type { BackendHandle } from './spawn_backend.ts';
import { SPINE_ACCOUNT_LOGIN_PATH, SPINE_ACCOUNT_SIGNUP_PATH } from './spine_surface_constants.ts';
import {
	announce_db_invariant_exclusions,
	assert_db_invariant_rows,
	register_db_invariants_check
} from '../db_invariants.ts';
import {
	DB_INVARIANTS_EXCLUDE_ALL,
	DbInvariantRows,
	type DbInvariantExclusions
} from '../db_invariant_queries.ts';

/**
 * Options for `TestFixture.create_account` — mints an additional
 * bootstrapped account alongside the keeper. Matches the existing
 * `TestApp.create_account` signature so the migration to fixture-style
 * reads is a one-site call rewrite per use.
 */
export interface CreateTestAccountOptions {
	readonly username?: string;
	readonly password_value?: string;
	readonly roles?: Array<string>;
	/**
	 * Optional email to store on the account, exercising the username-or-email
	 * login lookup. Cross-process this rides the production signup body
	 * (claimed against the username-scoped invite, which matches regardless of
	 * the email); in-process it lands directly on the inserted row. Must be a
	 * valid `Email` (the cross-process signup validates it) and unique per test
	 * (the `LOWER(email)` partial-unique index rejects collisions).
	 */
	readonly email?: string;
}

/**
 * Spec for a bootstrap-time secondary account seeded alongside the
 * keeper by `_testing_reset` (cross-process) or `create_test_app`
 * (in-process). Used for accounts whose required roles aren't
 * admin-grantable via offer/accept — primarily `ROLE_KEEPER` (whose
 * `RoleSpec.grant_paths` is bootstrap-only), where the only way to
 * land the grant is at the bootstrap-equivalent setup step.
 *
 * For admin-grantable roles, prefer `fixture.create_account({roles})`
 * — that goes through the production offer/accept handlers and
 * observes audit + WS fan-out. `extra_accounts` is the cradle-only
 * bypass; the runtime has no equivalent action.
 */
export interface ExtraAccountSpec {
	readonly username: string;
	readonly password_value?: string;
	readonly roles: ReadonlyArray<string>;
}

/**
 * The keeper-only account (`ROLE_KEEPER`, no `ROLE_ADMIN`) that
 * `describe_standard_admin_integration_tests`'s keeper ≠ admin probe reads
 * from `fixture.extra_accounts`. `default_in_process_suite_options` seeds it
 * by default, as the cross-process `standard_auth` suite does.
 */
export const NON_ADMIN_KEEPER_ACCOUNT: ExtraAccountSpec = {
	username: 'non_admin_keeper',
	roles: [ROLE_KEEPER]
};

/**
 * Build a `TestAccount` from a seeded `{account, actor, api_token,
 * session_cookie}` bundle and the session cookie name — the header builders
 * close over its credentials.
 *
 * Every fixture path that hands out a secondary account builds it here: the
 * bootstrap-time `extra_accounts` (in-process via
 * `create_test_account_with_credentials`, cross-process from the
 * `_testing_reset` output) and the cross-process `fixture.create_account`.
 *
 * @param seeded - the account's identity and credentials
 * @param cookie_name - the backend's session cookie name
 * @returns the account with its header builders
 */
export const to_test_account = (
	seeded: {
		account: { id: Uuid; username: string };
		actor: { id: Uuid };
		api_token: string;
		session_cookie: string;
	},
	cookie_name: string
): TestAccount => ({
	account: seeded.account,
	actor: seeded.actor,
	api_token: seeded.api_token,
	session_cookie: seeded.session_cookie,
	create_session_headers: (extra?: Record<string, string>) => ({
		cookie: `${cookie_name}=${seeded.session_cookie}`,
		...extra
	}),
	create_bearer_headers: (extra?: Record<string, string>) => ({
		authorization: `Bearer ${seeded.api_token}`,
		...extra
	})
});

/**
 * The per-test bundle returned by `SetupTest`. Every Tier 1 suite body
 * reads exclusively from this shape — no `test_app.backend.*` reads remain
 * in the suite bodies.
 *
 * Transport-agnostic: in-process and cross-process producers return the
 * same shape. Behaviors that once needed raw backend access (keyring for
 * forging cookies) are reached through wire-shaped seams instead —
 * `mint_expired_session()` expires a session over the
 * `_testing_shorten_credential_expiry` channel cross-process and with its
 * statement in-process, so suite bodies never branch on the transport.
 *
 * **Keeper ≠ admin.** `fixture.account` / `fixture.actor` refer to the
 * **fresh keeper** seeded per test. The keeper account holds
 * `ROLE_KEEPER` + `ROLE_ADMIN` by default — matching the production
 * `bootstrap_account` flow. The `ROLE_KEEPER` role itself does *not*
 * grant admin reach; the bootstrap account just happens to hold both as
 * separate grants. Tests probing the keeper-vs-admin separation (e.g.
 * "non-admin cannot list accounts") declare a secondary at setup-time
 * via `extra_accounts: [{username, roles: [ROLE_KEEPER]}]` and read it
 * from `fixture.extra_accounts[username]`.
 */
export interface TestFixture {
	/**
	 * Transport for this test's HTTP requests. Typed as `FetchTransport`
	 * so cross-process tests can call `transport.cookies()` for WS upgrade
	 * cookie threading; in-process provides a no-op `cookies()` returning
	 * `[]` (in-process tests construct cookies via `create_session_headers`
	 * directly and don't thread WS through this channel).
	 */
	readonly transport: FetchTransport;
	/**
	 * Build a brand-new `FetchTransport` with an empty cookie jar pinned to
	 * the same backend. Use for unauthed assertions (`no cookie on protected
	 * route returns 401`, bearer-only calls expected to fall through to the
	 * unauthenticated path) where the per-test session cookie carried by
	 * `transport`'s jar would otherwise leak into the request and convert a
	 * 401 into a 200.
	 *
	 * **New-per-call, not memoized** — each invocation returns a fresh
	 * instance. If a call mutates the jar (e.g. an unauthed login attempt
	 * returning `Set-Cookie`) it can't pollute sibling calls.
	 *
	 * Pass `origin: null` for bearer-only probes that must look like
	 * non-browser callers — the auth middleware silently discards bearer
	 * credentials when `Origin`/`Referer` is present, so a default
	 * `Origin: <base_url>` would convert "bearer + no Origin → 200" into
	 * "bearer + Origin → discarded → 401" cross-process. In-process the
	 * wrapper is stateless and the option is a no-op (no auto-Origin to
	 * suppress).
	 *
	 * In-process this is functionally identical to `transport` (the wrapper's
	 * `cookies(): []` is a no-op already); cross-process the returned
	 * transport starts with an empty jar at the same `base_url`.
	 */
	readonly fresh_transport: (options?: { readonly origin?: string | null }) => FetchTransport;
	/** The freshly-bootstrapped keeper account. */
	readonly account: { readonly id: Uuid; readonly username: string };
	/** The actor linked to the keeper account. */
	readonly actor: { readonly id: Uuid };
	/** Build request headers with the keeper's session cookie. */
	readonly create_session_headers: (extra?: Record<string, string>) => Record<string, string>;
	/** Build request headers with the keeper's bearer token. */
	readonly create_bearer_headers: (extra?: Record<string, string>) => Record<string, string>;
	/** Build request headers with the daemon token (keeper auth). */
	readonly create_daemon_token_headers: (extra?: Record<string, string>) => Record<string, string>;
	/**
	 * Mint an additional bootstrapped account for cross-account / multi-user
	 * tests. In-process: re-uses `create_test_account_with_credentials` against the same DB;
	 * cross-process: goes through the consumer-supplied DB-admin
	 * channel.
	 */
	readonly create_account: (options?: CreateTestAccountOptions) => Promise<TestAccount>;
	/**
	 * Bootstrap-time-seeded secondaries, keyed by their declared
	 * `username`. Populated from the `extra_accounts` option passed to
	 * `default_in_process_setup` / `default_cross_process_setup`. Empty
	 * for suites that don't declare any.
	 */
	readonly extra_accounts: Readonly<Record<string, TestAccount>>;
	/**
	 * Additional actors seeded on the **keeper** account (beyond its single
	 * bootstrap `actor`), in declaration order. Populated from the
	 * `extra_actors` option. Empty unless a suite declares any. Use to drive
	 * the multi-actor `acting`-selector branches: with `extra_actors` non-empty
	 * the keeper has >1 actor, so a keeper request omitting `acting` resolves
	 * to `actor_required` with these ids in its `available[]` list. Each id is
	 * a valid `acting` value the keeper can supply explicitly.
	 */
	readonly extra_actors: ReadonlyArray<{ readonly id: Uuid; readonly name: string }>;
	/**
	 * Return the ready-to-send `Cookie` header value (`name=value`) of a
	 * session that authenticated and whose row is now past its `expires_at`:
	 * the signed cookie still verifies, so resolution clears the cookie gate
	 * (`parse_session_from_cookies`) and is refused at the authoritative
	 * DB-row gate (`query_session_get_valid` — `WHERE expires_at > NOW()`).
	 * Backs the `expired_session` conformance principal. The shape of
	 * `mint_expired_token`: a fresh account (`create_account`, so the keeper's
	 * own credentials live on) whose session is proven live, then expired as a
	 * real one is — `_testing_shorten_credential_expiry` and a wait
	 * cross-process, its statement and a backdate in-process.
	 */
	readonly mint_expired_session: () => Promise<string>;
	/**
	 * Mint a session for the keeper account, prove it authenticates
	 * (`assert_credential_authenticates`), revoke it, and return the
	 * ready-to-send `Cookie` header value (`name=value`): the signed cookie
	 * still verifies, its `auth_session` row is gone. Throws when the session
	 * did not authenticate or the revoke removed no row. Backs the
	 * `revoked_session` conformance principal. In-process mints through the
	 * session queries and revokes with `query_session_revoke_for_account`;
	 * cross-process logs the keeper in over the production login route and
	 * revokes that session with `account_session_revoke`, so the fixture's own
	 * keeper session lives on.
	 */
	readonly mint_revoked_session: () => Promise<string>;
	/**
	 * Mint an API token for the keeper account, prove it authenticates, revoke
	 * it, and return the raw token; throws when it did not authenticate or the
	 * revoke removed no row. Backs the `revoked_token` conformance principal.
	 * In-process through the token queries; cross-process over the production
	 * `account_token_create` and `account_token_revoke`.
	 */
	readonly mint_revoked_token: () => Promise<string>;
	/**
	 * Return a raw API token that authenticated and whose row is now past its
	 * `expires_at`. Backs the `expired_token` conformance principal. Both
	 * fixtures mint an account (`create_account`, so the keeper's own
	 * credentials live on), prove its eternal token authenticates, then pull
	 * the account's credential expiries in to `EXPIRED_CREDENTIAL_SHORTEN_SECONDS`
	 * from now with the statement behind `_testing_shorten_credential_expiry`
	 * (`query_shorten_credential_expiry`), so the row expires as a real one
	 * does: `expires_at` after `created_at`, then passed. Cross-process the
	 * statement runs through the backdoor, which the backend must mount, and
	 * the fixture waits `EXPIRED_CREDENTIAL_WAIT_MS`. In-process it runs directly
	 * and, holding the database, moves the account's credential rows back by
	 * that wait instead — every timestamp of each row, so `expires_at` stays
	 * after `created_at`, a row a lifetime writes. `mint_expired_session` is
	 * the same mint over the account's session.
	 */
	readonly mint_expired_token: () => Promise<string>;
	/**
	 * Whether the suites' audit reads refuse metadata keys an event type
	 * doesn't declare — the setup's `reject_unknown_audit_metadata_keys`.
	 * `list_audit_events` and the admin suite's readers pass it to
	 * `assert_audit_event_metadata`.
	 */
	readonly reject_unknown_audit_metadata_keys?: boolean;
	/**
	 * Check the database invariants (`DB_INVARIANTS`, less the setup's
	 * `exclude_db_invariants`) now, throwing on a violation — cross-process
	 * over the backend's `_testing_db_invariants`, in-process on the fixture's
	 * own database; a no-op when the setup excludes `all`. The setup
	 * already runs it when each test finishes if built inside that test; a
	 * fixture built in `beforeAll` and shared by a describe is checked by the
	 * suite (`check_db_invariants_and_close_after_all`).
	 */
	readonly assert_db_invariants: () => Promise<void>;
	/**
	 * Release what the setup built for this fixture. In-process it closes the
	 * test app and its database (`TestApp.cleanup`), so a fixture built in
	 * `beforeAll` is closed by the suite after its invariant check
	 * (`check_db_invariants_and_close_after_all`); one built inside a test is
	 * closed when the test finishes, and a second close is a no-op.
	 * Cross-process a no-op: the backend outlives the fixture, reset per setup.
	 */
	readonly close: () => Promise<void>;
}

/**
 * Fixture-producing function. Invoked once inside every `test()` body by
 * default; a suite whose cases share no state past the reset may call it once
 * in `beforeAll` instead. The implementation captures factory inputs (in-process)
 * or a long-running backend handle (cross-process) and creates
 * a fresh per-test bundle on each call.
 */
export type SetupTest = () => Promise<TestFixture>;

/**
 * Base options shared by every imperative cross-backend parity suite
 * (`origin` / `ready` / `body_size` / `cell_*` / `actor_*` /
 * `account_lifecycle` / `app_settings` / `testing_backdoor` / …). The
 * `setup_test` core is identical across them; each suite extends this with
 * its own path field (`rpc_path` for RPC-dispatched suites via
 * `RpcPathCrossSuiteOptions`, `ready_path` for the readiness probe, etc.),
 * and a suite that actually gates cases on a capability flag extends
 * `CapabilityGatedCrossSuiteOptions` instead. Lives here in the neutral
 * fixture-types home rather than in any one domain helper, so a non-cell
 * suite never reaches into the cell helpers for its option shape.
 */
export interface CrossSuiteOptions {
	/** Per-test fixture-producing function (fresh keeper + db per call). */
	readonly setup_test: SetupTest;
}

/**
 * `CrossSuiteOptions` for a suite that reads capability flags — the ones
 * whose cases are `test_if`-gated on a per-backend declaration. The field is
 * on this variant rather than the base so a suite's option type states
 * whether it consults capabilities: a caller cannot pass a flag bundle to a
 * suite that ignores it, and a suite cannot quietly stop reading one while
 * still demanding it.
 */
export interface CapabilityGatedCrossSuiteOptions extends CrossSuiteOptions {
	/** Backend capability declarations — each suite gates on its own flag. */
	readonly capabilities: BackendCapabilities;
}

/**
 * `CrossSuiteOptions` plus the RPC endpoint path the suite dispatches
 * against — the shape every JSON-RPC-driven imperative suite takes (cell
 * verbs, origin, body-size, actor lookup, account lifecycle, app
 * settings). Suites alias this under a self-documenting
 * per-suite name (e.g. `OriginCrossTestOptions = RpcPathCrossSuiteOptions`).
 */
export interface RpcPathCrossSuiteOptions extends CrossSuiteOptions {
	/** RPC endpoint path the methods are mounted on. Default `/api/rpc`. */
	readonly rpc_path?: string;
}

/**
 * The RPC-dispatched shape for a capability-gating suite — the intersection
 * of `RpcPathCrossSuiteOptions` and `CapabilityGatedCrossSuiteOptions`, and
 * the most common option shape among the imperative cross suites (every
 * `cell_*` suite, `query_shape`, `token_scope_surface`, `fact_serving`,
 * `account_lifecycle`, `testing_backdoor`).
 */
export interface RpcPathCapabilityGatedCrossSuiteOptions
	extends RpcPathCrossSuiteOptions, CapabilityGatedCrossSuiteOptions {}

/**
 * Cross-process backend handle enriched with the bootstrapped keeper's
 * captured credentials. Consumers compose this in vitest's
 * `globalSetup`:
 *
 * ```ts
 * const handle = await spawn_backend(config);
 * const keeper_transport = create_fetch_transport({base_url: config.base_url});
 * const keeper = await bootstrap({transport: keeper_transport, config});
 * const bootstrapped: BootstrappedBackendHandle = {
 *   ...handle,
 *   keeper_transport,
 *   keeper_daemon_transport: create_fetch_transport({
 *     base_url: config.base_url,
 *     origin: null,
 *   }),
 *   keeper_account: keeper.account,
 *   keeper_actor: keeper.actor,
 *   keeper_cookies: keeper.cookies,
 * };
 * ```
 *
 * `default_cross_process_setup(bootstrapped, options)` reads from this
 * shape — the per-test fixture closes over the keeper credentials so
 * cross-process tests can drive admin-RPC / audit-observer flows
 * against the long-lived bootstrapped admin alongside the per-test
 * signup+login account.
 */
export interface BootstrappedBackendHandle extends BackendHandle {
	/** Transport carrying the keeper session cookie + cookie jar. */
	readonly keeper_transport: FetchTransport;
	/**
	 * Daemon-token transport for the keeper — no cookie jar, so a daemon-token
	 * call carries that credential alone (a cookie beside it would authenticate
	 * as the keeper's session if the token failed), and `origin: null` so it
	 * sends no `Origin` header. The daemon-token middleware discards the credential in a
	 * browser context (any `Origin` / `Referer`), so the `_testing_*`
	 * daemon-token calls (`_testing_reset` / `_testing_schema_snapshot` /
	 * `_testing_action_manifest` / `_testing_mint_session`) must route
	 * through this Origin-free transport. CSRF/cookie-session calls
	 * (`invite_create`, `role_grant_offer_create`) stay on `keeper_transport`,
	 * which keeps its default `Origin`.
	 */
	readonly keeper_daemon_transport: FetchTransport;
	/** Keeper account JSON captured from `POST /bootstrap`. */
	readonly keeper_account: { readonly id: Uuid; readonly username: string };
	/** Keeper actor JSON captured from `POST /bootstrap`. */
	readonly keeper_actor: { readonly id: Uuid };
	/** Raw keeper `Set-Cookie` values — thread into `ws_transport` for keeper-authenticated WS upgrades. */
	readonly keeper_cookies: ReadonlyArray<string>;
}

/**
 * `BootstrappedBackendHandle` minus the live `child` / `teardown` references
 * that only make sense in the `globalSetup` process. The cross-process
 * `provide`/`inject` path strips them on serialization, and the per-test
 * helpers (`mint_account`, `fire_testing_reset`, `default_cross_process_setup`)
 * never read either field — so the test-worker view of the handle has this
 * shape. Also the return type of `reconstruct_bootstrapped_handle`.
 */
export type ReconstructedBootstrappedBackendHandle = Omit<
	BootstrappedBackendHandle,
	'child' | 'teardown'
>;

/**
 * Serializable subset of `BootstrappedBackendHandle` suitable for
 * vitest's `project.provide()` — vitest 4 hard-rejects non-serializable
 * values, so the live `child: ChildProcess` + `teardown: () => Promise<void>`
 * + `keeper_transport: FetchTransport` (closure) must stay in the
 * `globalSetup` process. The handful of fields tests actually read
 * (`config`, `daemon_token`, `keeper_account`, `keeper_actor`,
 * `keeper_cookies`) round-trip through structured clone fine.
 *
 * `globalSetup` calls `serialize_bootstrapped_handle` before
 * `project.provide`; test files call `reconstruct_bootstrapped_handle`
 * on the injected value to rebuild a usable handle (without `child` /
 * `teardown` — lifecycle stays with `globalSetup`).
 */
export interface SerializableBootstrappedBackendHandle {
	readonly config: BackendHandle['config'];
	readonly daemon_token: BackendHandle['daemon_token'];
	readonly keeper_account: BootstrappedBackendHandle['keeper_account'];
	readonly keeper_actor: BootstrappedBackendHandle['keeper_actor'];
	readonly keeper_cookies: ReadonlyArray<string>;
}

/**
 * Strip the non-serializable members so the result can be passed to
 * vitest's `project.provide`. Call in `globalSetup` before provide.
 */
export const serialize_bootstrapped_handle = (
	handle: BootstrappedBackendHandle
): SerializableBootstrappedBackendHandle => ({
	config: handle.config,
	daemon_token: handle.daemon_token,
	keeper_account: handle.keeper_account,
	keeper_actor: handle.keeper_actor,
	keeper_cookies: [...handle.keeper_cookies]
});

/**
 * Rebuild a usable handle from the serialized subset. Synthesizes a
 * fresh `FetchTransport` primed with the keeper's `Set-Cookie`
 * values so `_testing_reset` and other keeper-authenticated calls work.
 * The returned shape omits `child` and `teardown` — lifecycle stays
 * with `globalSetup`; tests that try to teardown themselves wouldn't
 * have a serializable reference anyway.
 */
export const reconstruct_bootstrapped_handle = (
	serialized: SerializableBootstrappedBackendHandle
): ReconstructedBootstrappedBackendHandle => ({
	config: serialized.config,
	daemon_token: serialized.daemon_token,
	keeper_account: serialized.keeper_account,
	keeper_actor: serialized.keeper_actor,
	keeper_cookies: serialized.keeper_cookies,
	keeper_transport: create_fetch_transport({
		base_url: serialized.config.base_url,
		initial_cookies: serialized.keeper_cookies
	}),
	// Cookie-free and Origin-free, so a daemon-token call carries that
	// credential alone and the daemon-token middleware doesn't discard it as
	// browser-context — used by the `_testing_*` daemon-token calls
	// (`_testing_reset` / `_testing_schema_snapshot` /
	// `_testing_action_manifest` / `_testing_mint_session`).
	keeper_daemon_transport: create_fetch_transport({
		base_url: serialized.config.base_url,
		origin: null
	})
});

/** Options for `default_cross_process_setup`. */
export interface CrossProcessSetupOptions {
	/**
	 * Additional roles to grant the fresh keeper on every per-test reset,
	 * *in addition to* the `[ROLE_KEEPER, ROLE_ADMIN]` defaults the
	 * `_testing_reset` action seeds. Cross-process mirror of in-process
	 * `extra_keeper_roles` on `default_in_process_suite_options`.
	 *
	 * Costs nothing extra per test — the `_testing_reset` action seeds
	 * the keeper in a single transaction regardless of how many roles
	 * are in the list.
	 *
	 * `ROLE_ADMIN` is already in the default set, so admin-suite
	 * consumers usually pass an empty / omitted array. Consumer-defined
	 * roles (e.g. `teacher`) are passed here when the keeper-acting test
	 * needs them.
	 *
	 * **Keeper ≠ admin.** Tests that need a *non-admin* secondary
	 * account with `ROLE_KEEPER` declare it via `extra_accounts` —
	 * `ROLE_KEEPER`'s `RoleSpec.grant_paths` is bootstrap-only, so it
	 * can only be granted at the test-binary bootstrap-equivalent step.
	 */
	readonly extra_keeper_roles?: ReadonlyArray<string>;
	/**
	 * Bootstrap-time secondary accounts seeded alongside the keeper on
	 * every per-test reset. See `ExtraAccountSpec` for why this is a
	 * cradle-only bypass. The reset action seeds them in the same
	 * transaction as the keeper.
	 */
	readonly extra_accounts?: ReadonlyArray<ExtraAccountSpec>;
	/**
	 * Additional actor names to seed on the keeper account, beyond its
	 * single bootstrap actor — exposed on `fixture.extra_actors`. Declare
	 * to put the keeper into a multi-actor state so the `actor_required` /
	 * explicit-`acting` branches are reachable cross-process. See
	 * `TestFixture.extra_actors`.
	 */
	readonly extra_actors?: ReadonlyArray<string>;
	/**
	 * Hold every audit row the fixture's readers parse to a closed world:
	 * metadata keys its event type doesn't declare are refused, not just
	 * mistyped or missing ones (`assert_audit_event_metadata`'s
	 * `reject_unknown_keys`). Off by default, since the builtin schemas are
	 * open for consumer-added fields; a backend's own spine suite turns it on
	 * so neither spine can add an undeclared key. Exposed on
	 * `fixture.reject_unknown_audit_metadata_keys`.
	 */
	readonly reject_unknown_audit_metadata_keys?: boolean;
	/**
	 * REST signup route `fixture.create_account` mints through. Default
	 * `SPINE_ACCOUNT_SIGNUP_PATH`; set it for a backend mounting the account
	 * routes under another prefix.
	 */
	readonly signup_path?: string;
	/** REST login route `fixture.create_account` logs in through. Default `SPINE_ACCOUNT_LOGIN_PATH`. */
	readonly login_path?: string;
	/**
	 * Database invariants (`DB_INVARIANTS`) left unchecked after each test,
	 * each with the non-empty reason it can't hold — tests that write rows
	 * directly, without the cascade the spine runs, or a gap an `xfail_until`
	 * marker tracks (`DbInvariantExclusions`). Every other invariant is checked
	 * when a test that called `setup_test()` finishes, over the backend's
	 * `_testing_db_invariants` backdoor, which `capabilities.testing_backdoors`
	 * must declare — the setup throws otherwise, unless `all` turns the check
	 * off with its reason. The setup logs its exclusions once. Under
	 * `describe.concurrent` a violation can land on a sibling of the test that
	 * left it (`register_db_invariants_check`).
	 */
	readonly exclude_db_invariants?: DbInvariantExclusions;
}

/**
 * Structural subset of `SignupOutput` the runner cares about. Looser
 * than the canonical `auth/signup_route_schema.ts` schema — kept local so this
 * module doesn't pull the full auth-domain schema into its dep graph.
 */
const SignupResponseShape = strip_object({
	ok: literal(true),
	account: strip_object({ id: Uuid, username: string }),
	actor: strip_object({ id: Uuid })
});

/** Structural subset of `account_token_create`'s output. */
const TokenCreateResponseShape = strip_object({
	token: string,
	id: string
});

/**
 * Per-test username generator for the *default* `fixture.create_account()`
 * call shape (no caller-supplied username). PID + timestamp + counter
 * keeps the generated username unique across vitest workers, parallel
 * suites within one worker, and reruns of the same suite. The suffix
 * is base36-encoded to stay compact; long prefixes are truncated so
 * the total never exceeds `USERNAME_LENGTH_MAX` (39).
 *
 * Caller-supplied usernames pass through *as-is* now that fresh-keeper-
 * per-test wipes the DB between tests — hardcoded names work and tests
 * can reference accounts by their literal name.
 */
let username_counter = 0;
const PID_BASE36 = process.pid.toString(36);
/**
 * Matches a username `fixture.create_account()` generates — fresh per
 * call, so a cross-backend comparison treats it as a volatile value.
 * Unanchored and without flags; build a `g` copy to replace every match.
 */
export const GENERATED_USERNAME_PATTERN = /test_user_[0-9a-z]+_[0-9a-z]+_[0-9a-z]+/;
const generate_default_username = (): string => {
	const suffix = `_${PID_BASE36}_${Date.now().toString(36)}_${(++username_counter).toString(36)}`;
	const max_prefix = USERNAME_LENGTH_MAX - suffix.length;
	const prefix = 'test_user';
	const safe_prefix = prefix.length > max_prefix ? prefix.slice(0, max_prefix) : prefix;
	return `${safe_prefix}${suffix}`;
};

/**
 * POST a JSON-RPC call via the supplied transport and return the raw
 * `result` field. Throws with a labeled error on HTTP failure or RPC
 * error envelope. Used by the cross-process setup harness for
 * keeper-driven and per-test RPC plumbing — the setup module talks to
 * the running backend at the wire level rather than via the
 * spec-driven `rpc_call_for_spec` because each call is internal to the
 * harness and doesn't need spec-shape validation (callers narrow the
 * `unknown` result against the shape they expect).
 *
 * An `undefined` `params` leaves the key off the envelope — the no-arg call
 * of a void-input method. `extra_headers` covers the daemon-token auth case for
 * `_testing_reset`; `Content-Type: application/json` is always set.
 * The JSON-RPC `id` mirrors `method` so server-side logs correlate
 * cleanly.
 */
const rpc_via_transport = async (
	transport: FetchTransport,
	rpc_path: string,
	method: string,
	params: Record<string, unknown> | undefined,
	backend_name: string,
	extra_headers?: Record<string, string>
): Promise<unknown> => {
	const response = await transport(rpc_path, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...extra_headers },
		body: JSON.stringify({ jsonrpc: '2.0', method, params, id: method })
	});
	if (!response.ok) {
		const body = await response.text().catch(() => '<unreadable>');
		throw new Error(
			`${method}(${backend_name}) HTTP failed: status=${response.status} body=${body}`
		);
	}
	const raw = (await response.json()) as {
		result?: unknown;
		error?: { message: string; data?: unknown };
	};
	if (raw.error) {
		throw new Error(`${method}(${backend_name}) RPC error: ${JSON.stringify(raw.error)}`);
	}
	return raw.result;
};

/**
 * Capture a backend's schema snapshot over the `_testing_schema_snapshot`
 * RPC action (keeper daemon-token channel). The canonical way for a
 * cross-impl parity gate to read each backend's live schema — pair two
 * calls with `assert_schema_snapshots_equal` (`testing/schema_parity.ts`).
 *
 * `exclude_tables` drops documented divergences from both sides before
 * comparison (e.g. a cell-primary Rust backend lacks tables the TS schema
 * has). Each impl answers from its own introspection — TS via
 * `query_schema_snapshot`, Rust via `fuz_db::query_schema_snapshot` — and
 * the snapshot shapes match by design.
 */
export const capture_schema_snapshot = async (
	handle: ReconstructedBootstrappedBackendHandle,
	options: { exclude_tables?: ReadonlyArray<string> } = {}
): Promise<SchemaSnapshot> => {
	const raw = await rpc_via_transport(
		handle.keeper_daemon_transport,
		handle.config.rpc_path,
		'_testing_schema_snapshot',
		{ exclude_tables: [...(options.exclude_tables ?? [])] },
		handle.config.name,
		{ [DAEMON_TOKEN_HEADER]: handle.daemon_token }
	);
	// TODO: cast, not parse — `parse(SchemaSnapshot, raw)` would validate the wire
	// against the schema (the `capture_action_manifest` twin parses + uses a
	// strict object); parsing here may surface a latent schema-model gap to
	// reconcile first, so it's left as a follow-up.
	return raw as SchemaSnapshot;
};

/**
 * Parse a `capture_*` probe's answer with `schema`: the
 * parsed value, or a throw naming `method` with the issues, so a shape drift
 * between the TS and Rust answers fails loud at the boundary.
 *
 * @param method - the `_testing_*` method that answered, named in the error
 * @param schema - the answer's schema
 * @param raw - the answer as it came off the wire
 * @returns the parsed answer, the schema's output
 * @throws Error when `raw` fails `schema`
 */
export const parse_capture_answer = <T extends AnySchema>(
	method: string,
	schema: T,
	raw: unknown
): Infer<T> => {
	const parsed = parse(schema, raw);
	if (!parsed.ok) {
		throw new Error(`${method}: the answer fails its schema:\n${format_issues(parsed.issues)}`);
	}
	return parsed.value;
};

/**
 * Capture a no-arg (void-input) daemon-token introspection RPC, sent with no
 * params, and validate the wire response against `schema`.
 * The shared shape behind the parse-based `capture_*` cross-impl parity
 * probes: call a `_testing_*` introspection action over the keeper's
 * daemon-token channel, then `parse_capture_answer`.
 *
 * (`capture_schema_snapshot` deliberately stays separate: it *casts* rather
 * than parses — narrowing a large snapshot to the schema model would silently
 * drop unmodeled fields the parity diff should still see — and it takes an
 * `exclude_tables` param.)
 */
const capture_via_daemon = async <T extends AnySchema>(
	handle: ReconstructedBootstrappedBackendHandle,
	method: string,
	schema: T
): Promise<Infer<T>> => {
	const raw = await rpc_via_transport(
		handle.keeper_daemon_transport,
		handle.config.rpc_path,
		method,
		undefined,
		handle.config.name,
		{ [DAEMON_TOKEN_HEADER]: handle.daemon_token }
	);
	return parse_capture_answer(method, schema, raw);
};

/**
 * Capture a backend's live RPC action manifest over the
 * `_testing_action_manifest` RPC action (keeper daemon-token channel). The
 * action-surface twin of `capture_schema_snapshot` — pair two calls with
 * `assert_action_manifests_equal` (`testing/cross_backend/action_manifest_parity.ts`)
 * to gate that the TS spine and the Rust `testing_spine_stub` mount the same
 * method set with the same per-method auth shape. Each impl answers from its
 * own live registry (TS via `build_action_manifest`, Rust via the
 * `fuz_testing` mirror); the normalized shapes match by design.
 */
export const capture_action_manifest = async (
	handle: ReconstructedBootstrappedBackendHandle
): Promise<ActionManifest> =>
	capture_via_daemon(handle, '_testing_action_manifest', ActionManifest);

/**
 * Capture a backend's `schema_version` migration tracker over the
 * `_testing_migration_tracker` RPC action (keeper daemon-token channel). The
 * provenance twin of `capture_schema_snapshot` — where that reads the
 * resulting schema (and excludes the tracker), this reads the tracker rows
 * themselves. Pair two calls with `assert_migration_trackers_equal`
 * (`testing/schema_parity.ts`) to gate that the TS spine and the Rust
 * `testing_spine_stub` record byte-identical migration identity
 * (`namespace` + `name` + `sequence`) — the invariant the schema-snapshot
 * gate is blind to.
 */
export const capture_migration_tracker = async (
	handle: ReconstructedBootstrappedBackendHandle
): Promise<MigrationTracker> =>
	capture_via_daemon(handle, '_testing_migration_tracker', MigrationTracker);

/**
 * The seconds `mint_expired_token` and `mint_expired_session` pull a
 * credential's expiry in to — over
 * `_testing_shorten_credential_expiry` cross-process, with its statement
 * in-process — the backdoor's floor
 * (`TESTING_SHORTEN_CREDENTIAL_EXPIRY_MIN_SECONDS`, which this module does not
 * import: its module carries the in-process backend), so the wait is as short
 * as the backdoor allows; a floor raised past it fails the call loud.
 */
export const EXPIRED_CREDENTIAL_SHORTEN_SECONDS = 1;

/**
 * How long the cross-process `mint_expired_token` and `mint_expired_session`
 * wait after the shorten answers: the row's `expires_at` is
 * `EXPIRED_CREDENTIAL_SHORTEN_SECONDS` past the
 * database's `NOW()` of a statement that ran before the answer, so once this
 * much has passed on the same clock the row is expired when the token is sent.
 * The margin covers the timer firing early by its rounding. The in-process
 * fixture moves the rows back by it rather than waiting.
 */
export const EXPIRED_CREDENTIAL_WAIT_MS = EXPIRED_CREDENTIAL_SHORTEN_SECONDS * 1000 + 50;

/** The account id an `account_verify` answer names, all a liveness check reads of it. */
const VerifyResponseShape = strip_object({ id: string });

/** What `assert_credential_authenticates` sends and expects. */
export interface AssertCredentialAuthenticatesOptions {
	/**
	 * A transport carrying no credential of its own: an empty jar, refused
	 * otherwise, since a cookie it carried would answer for the credential.
	 */
	readonly transport: FetchTransport;
	/** The RPC endpoint `account_verify` (`account_verify_action_spec`) is mounted on. */
	readonly rpc_path: string;
	/** The credential, alone: a `cookie`, an `authorization`, or a daemon token. */
	readonly headers: Readonly<Record<string, string>>;
	/** The account the credential must answer as. */
	readonly account_id: string;
	/** The fixture accessor checking, named in the error. */
	readonly accessor: string;
}

/**
 * Prove a credential authenticates — `account_verify` answers 200 naming the
 * expected account — before a fixture relies on it. A refusal reaches the same
 * answer whether the credential was killed, never worked, or belongs to
 * another account, so without this a `mint_revoked_*` that minted nothing, an
 * expiry over a token that never worked, or a `scoped_token` minted on the
 * wrong account would pass every row its principal backs; with it, the
 * principal's refusal can only come from the state the fixture put it in (the
 * revocation, the expiry, the scope).
 *
 * @param options - the transport, endpoint, credential and expected account
 * @throws Error naming the accessor when the credential does not answer as the account
 */
export const assert_credential_authenticates = async (
	options: AssertCredentialAuthenticatesOptions
): Promise<void> => {
	const { transport, rpc_path, headers, account_id, accessor } = options;
	if (transport.cookies().length > 0) {
		throw new Error(
			`${accessor}: the liveness check's transport carries a cookie jar of its own, which would ` +
				`answer for the credential — pass a fresh one`
		);
	}
	const response = await transport(rpc_path, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...headers },
		body: JSON.stringify({
			jsonrpc: '2.0',
			method: account_verify_action_spec.method,
			id: account_verify_action_spec.method
		})
	});
	const body = (await response.json().catch(() => undefined)) as { result?: unknown } | undefined;
	const parsed = parse(VerifyResponseShape, body?.result);
	if (response.status !== 200 || !parsed.ok || parsed.value.id !== account_id) {
		throw new Error(
			`${accessor}: the credential did not authenticate as account ${account_id} — ` +
				`${account_verify_action_spec.method} answered ${response.status} ${JSON.stringify(body)}`
		);
	}
};

/** Structural subset of `account_token_create`'s output that the revoked-token mint reads. */
const MintTokenResponseShape = strip_object({ token: string, id: string });

/** Structural subset of `account_session_list`'s output that the revoked-session mint reads. */
const SessionListResponseShape = strip_object({
	sessions: array(strip_object({ id: string, is_current: boolean }))
});

/** Structural subset of `account_*_revoke`'s output. */
const RevokeResponseShape = strip_object({ revoked: literal(true) });

/** Structural subset of `_testing_shorten_credential_expiry`'s output. */
const ShortenResponseShape = strip_object({ sessions: number, api_tokens: number });

/** Output shape of a `_testing_reset` seeded account (keeper or extra). */
interface SeededAccountResponse {
	readonly account: { readonly id: Uuid; readonly username: string };
	readonly actor: { readonly id: Uuid };
	readonly api_token: string;
	readonly session_cookie: string;
}

/** Structural subset of `_testing_reset`'s output. */
const TestingResetResponseShape = strip_object({
	account: strip_object({ id: Uuid, username: string }),
	actor: strip_object({ id: Uuid }),
	api_token: string,
	session_cookie: string,
	extra_accounts: array(
		strip_object({
			account: strip_object({ id: Uuid, username: string }),
			actor: strip_object({ id: Uuid }),
			api_token: string,
			session_cookie: string
		})
	),
	extra_actors: array(strip_object({ id: Uuid, name: string }))
});

/** The seeds a `_testing_reset` answer carries, matched to what was requested. */
export interface MatchedTestingResetSeeds<TAccount> {
	/** Each requested account's seed, keyed by the username as requested. */
	readonly extra_accounts: Readonly<Record<string, TAccount>>;
	/** The seeded actors in the requested order. */
	readonly extra_actors: ReadonlyArray<{ id: Uuid; name: string }>;
}

/**
 * Match a `_testing_reset` answer's seeded accounts and actors to the request,
 * by username (as the spines store it, lowercase) and by actor name — never by
 * position. Every spine implements the backdoor itself, so a seed it drops,
 * duplicates, renames, or reorders must fail the setup rather than hand a test
 * the wrong account or none.
 *
 * @param backend_name - the backend that answered, for the error
 * @param requested - the usernames and actor names the reset asked for
 * @param seeded - the reset's `extra_accounts` and `extra_actors`
 * @throws Error naming the backend and each missing, unexpected, or duplicated seed
 */
export const match_testing_reset_seeds = <
	TAccount extends { readonly account: { readonly username: string } }
>(
	backend_name: string,
	requested: {
		readonly usernames: ReadonlyArray<string>;
		readonly actor_names: ReadonlyArray<string>;
	},
	seeded: {
		readonly extra_accounts: ReadonlyArray<TAccount>;
		readonly extra_actors: ReadonlyArray<{ id: Uuid; name: string }>;
	}
): MatchedTestingResetSeeds<TAccount> => {
	const problems: Array<string> = [];
	if (seeded.extra_accounts.length !== requested.usernames.length) {
		problems.push(
			`requested ${requested.usernames.length} extra_accounts, got ${seeded.extra_accounts.length}`
		);
	}
	if (seeded.extra_actors.length !== requested.actor_names.length) {
		problems.push(
			`requested ${requested.actor_names.length} extra_actors, got ${seeded.extra_actors.length}`
		);
	}

	const by_username = new Map<string, TAccount>();
	for (const s of seeded.extra_accounts) {
		const { username } = s.account;
		if (by_username.has(username)) problems.push(`extra account '${username}' seeded twice`);
		else by_username.set(username, s);
	}
	const extra_accounts: Record<string, TAccount> = {};
	for (const username of requested.usernames) {
		const key = username.toLowerCase();
		const s = by_username.get(key);
		if (!s) {
			problems.push(`extra account '${username}' missing (no seed with username '${key}')`);
			continue;
		}
		by_username.delete(key);
		extra_accounts[username] = s;
	}
	for (const username of by_username.keys()) {
		problems.push(`extra account '${username}' seeded but not requested`);
	}

	const unclaimed_actors = [...seeded.extra_actors];
	const extra_actors: Array<{ id: Uuid; name: string }> = [];
	for (const name of requested.actor_names) {
		const index = unclaimed_actors.findIndex((a) => a.name === name);
		const [actor] = index === -1 ? [] : unclaimed_actors.splice(index, 1);
		if (!actor) {
			problems.push(`extra actor '${name}' missing`);
			continue;
		}
		extra_actors.push(actor);
	}
	for (const a of unclaimed_actors) {
		problems.push(`extra actor '${a.name}' seeded but not requested`);
	}

	if (problems.length > 0) {
		throw new Error(
			`_testing_reset(${backend_name}) seeds don't match the request: ${problems.join('; ')}`
		);
	}
	return { extra_accounts, extra_actors };
};

/**
 * Fire the `_testing_reset` RPC action over the keeper's daemon-token
 * channel. Wipes the DB, re-seeds a fresh keeper (with any
 * `extra_keeper_roles`), and seeds any caller-requested
 * `extra_accounts`. Returns the new credentials so the per-test fixture
 * can close over them.
 */
const fire_testing_reset = async (
	handle: ReconstructedBootstrappedBackendHandle,
	options: {
		extra_keeper_roles?: ReadonlyArray<string>;
		extra_accounts?: ReadonlyArray<ExtraAccountSpec>;
		extra_actors?: ReadonlyArray<string>;
	}
): Promise<{
	keeper: SeededAccountResponse;
	extra_accounts: Readonly<Record<string, SeededAccountResponse>>;
	extra_actors: ReadonlyArray<{ id: Uuid; name: string }>;
}> => {
	const raw = await rpc_via_transport(
		handle.keeper_daemon_transport,
		handle.config.rpc_path,
		'_testing_reset',
		{
			extra_keeper_roles: options.extra_keeper_roles ?? [],
			extra_accounts: (options.extra_accounts ?? []).map((spec) => ({
				username: spec.username,
				...(spec.password_value !== undefined && { password_value: spec.password_value }),
				roles: [...spec.roles]
			})),
			extra_actors: [...(options.extra_actors ?? [])]
		},
		handle.config.name,
		{ [DAEMON_TOKEN_HEADER]: handle.daemon_token }
	);
	const parsed = parse(TestingResetResponseShape, raw);
	if (!parsed.ok) {
		throw new Error(
			`_testing_reset(${handle.config.name}) returned unexpected result: ${JSON.stringify(raw)} (${format_issues(
				parsed.issues
			)})`
		);
	}
	const matched = match_testing_reset_seeds(
		handle.config.name,
		{
			usernames: (options.extra_accounts ?? []).map((spec) => spec.username),
			actor_names: options.extra_actors ?? []
		},
		parsed.value
	);
	return {
		keeper: {
			account: parsed.value.account,
			actor: parsed.value.actor,
			api_token: parsed.value.api_token,
			session_cookie: parsed.value.session_cookie
		},
		extra_accounts: matched.extra_accounts,
		extra_actors: matched.extra_actors
	};
};

/**
 * Extract the named cookie's value from `transport.cookies()`. The jar
 * stores `name=value` heads; this peels the value side for the named
 * cookie. Throws when the cookie is missing — every authenticated
 * mint should land one in the jar, so absence is a setup bug.
 */
const extract_cookie_value = (
	transport: FetchTransport,
	cookie_name: string,
	backend_name: string
): string => {
	for (const raw of transport.cookies()) {
		const eq = raw.indexOf('=');
		if (eq <= 0) continue;
		if (raw.slice(0, eq).trim() === cookie_name) {
			return raw.slice(eq + 1);
		}
	}
	throw new Error(
		`session cookie '${cookie_name}' missing from ${backend_name} transport jar after auth — ` +
			`got ${JSON.stringify(transport.cookies())}`
	);
};

/**
 * Mint an account via invite-gated `POST /signup` + `POST /login` on a
 * fresh `FetchTransport`, then create an API token via the
 * `account_token_create` RPC so the returned account has both session
 * + bearer credentials.
 *
 * The keeper (admin via bootstrap, holds both `ROLE_KEEPER` +
 * `ROLE_ADMIN`) creates a username-scoped invite via `invite_create`
 * RPC; signup claims the invite atomically. Lets the cross-process
 * harness stay on the production `open_signup: false` default —
 * mirroring real-user signup semantics rather than synthetically
 * opening signup for the duration of the suite.
 *
 * Signup and login both fire so the per-test fixture exercises both
 * production code paths — signup mints the account + initial session;
 * login replaces the cookie with a fresh one (so any login-specific
 * post-conditions hold). See §Open Q10 for the design rationale.
 */
const mint_account = async (
	handle: ReconstructedBootstrappedBackendHandle,
	options: {
		username?: string;
		password_value?: string;
		email?: string;
		signup_path: string;
		login_path: string;
	}
): Promise<{
	transport: FetchTransport;
	account: { id: Uuid; username: string };
	actor: { id: Uuid };
	session_cookie: string;
	api_token: string;
}> => {
	const transport = create_fetch_transport({ base_url: handle.config.base_url });
	// Caller-supplied usernames pass through as-is — fresh-keeper-per-test
	// wipes the DB between tests, so hardcoded names (e.g. `'eve_attacker'`,
	// `'user_two'`) don't collide. Default to a unique generated name when
	// the caller doesn't care.
	const username = options.username ?? generate_default_username();
	// Use the shared `DEFAULT_TEST_PASSWORD` so the cross-process bootstrap
	// can never drift from the in-process default — the integration suite's
	// hardcoded login bodies also import the same constant, so a future
	// divergence becomes a typecheck miss instead of a runtime password
	// mismatch (which previously silently 401'd ~20 login tests).
	const password = options.password_value ?? DEFAULT_TEST_PASSWORD;

	// Keeper creates a username-scoped invite so the signup below can claim
	// it. The keeper holds `ROLE_ADMIN` from bootstrap (see
	// `bootstrap_account.ts` — both `ROLE_KEEPER` and `ROLE_ADMIN` grants
	// are created in the bootstrap transaction), so `invite_create` (admin-
	// only) authorizes without any extra grants. It acts as the keeper's
	// bootstrap actor, the one holding those grants, so a keeper seeded with
	// `extra_actors` resolves it too rather than answering `actor_required`.
	const invite_result = (await rpc_via_transport(
		handle.keeper_transport,
		handle.config.rpc_path,
		'invite_create',
		{ username, acting: handle.keeper_actor.id },
		handle.config.name
	)) as { ok?: true; invite?: { id?: string } } | undefined;
	if (!invite_result?.invite?.id) {
		throw new Error(
			`invite_create(${handle.config.name}, username=${username}) returned unexpected result: ` +
				JSON.stringify(invite_result)
		);
	}

	// Thread the optional email onto the production signup body — the
	// username-scoped invite above matches on username regardless of the
	// email, so the account lands with the email set (exercising the
	// username-or-email login lookup). Guard on `!== undefined` (not truthy)
	// to match the other three email guards (`create_account` here +
	// `app_server.ts`): "requested" is `undefined` vs present, so a
	// caller-supplied value is forwarded verbatim and signup validates it,
	// rather than the truthy form silently dropping an empty string.
	const signup_response = await transport(options.signup_path, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			username,
			password,
			...(options.email !== undefined && { email: options.email })
		})
	});
	if (!signup_response.ok) {
		const body = await signup_response.text().catch(() => '<unreadable>');
		throw new Error(
			`signup(${handle.config.name}) failed: status=${signup_response.status} body=${body}`
		);
	}
	const signup_raw: unknown = await signup_response.json();
	const parsed = parse(SignupResponseShape, signup_raw);
	if (!parsed.ok) {
		throw new Error(
			`signup(${handle.config.name}) returned unexpected body: ${JSON.stringify(signup_raw)} (${format_issues(
				parsed.issues
			)})`
		);
	}

	const login_response = await transport(options.login_path, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ username, password })
	});
	if (!login_response.ok) {
		const body = await login_response.text().catch(() => '<unreadable>');
		throw new Error(
			`login(${handle.config.name}) failed: status=${login_response.status} body=${body}`
		);
	}
	// Drain the body so the connection releases — Hono's login returns
	// `{ok: true}` and we already have the cookie via the jar.
	await login_response.arrayBuffer().catch(() => undefined);

	// `scope` is required at mint — there is no absent state, which is the whole
	// point of the default-deny design. A minted-account fixture stands in for an
	// ordinary account credential, so it takes full account authority; the
	// narrowed credential is the conformance table's `scoped_token` principal.
	const token_result = await rpc_via_transport(
		transport,
		handle.config.rpc_path,
		'account_token_create',
		{ scope: { kind: 'full' }, lifetime: { kind: 'eternal' } },
		handle.config.name
	);
	const token_parsed = parse(TokenCreateResponseShape, token_result);
	if (!token_parsed.ok) {
		throw new Error(
			`account_token_create(${handle.config.name}) returned unexpected result: ${JSON.stringify(
				token_result
			)}`
		);
	}

	return {
		transport,
		account: parsed.value.account,
		actor: parsed.value.actor,
		session_cookie: extract_cookie_value(transport, handle.config.cookie_name, handle.config.name),
		api_token: token_parsed.value.token
	};
};

/**
 * Grant additional roles to a per-test account by driving the production
 * `role_grant_offer_create` (keeper) + `role_grant_offer_accept`
 * (account) consent flow. After this returns, the account holds a real
 * `role_grant` row for each role — indistinguishable from a production
 * grant. Costs ~2 RPCs (~30-50ms) per role.
 *
 * Used by `fixture.create_account({roles: [...]})`. Roles whose
 * `RoleSpec.grant_paths` don't include `'admin'` reject at
 * offer-create time and surface a loud RPC error — those roles must be
 * declared via `extra_accounts` instead (bootstrap-time seeding).
 */
const grant_roles_via_offer_accept = async (
	handle: ReconstructedBootstrappedBackendHandle,
	minted: { transport: FetchTransport; account: { id: Uuid } },
	roles: ReadonlyArray<string>
): Promise<void> => {
	for (const role of roles) {
		const offer_result = (await rpc_via_transport(
			handle.keeper_transport,
			handle.config.rpc_path,
			'role_grant_offer_create',
			// as the keeper's bootstrap actor, like `mint_account`'s invite
			{ to_account_id: minted.account.id, role, acting: handle.keeper_actor.id },
			`${handle.config.name}, role=${role}`
		)) as { offer?: { id?: string } } | undefined;
		if (!offer_result?.offer?.id) {
			throw new Error(
				`role_grant_offer_create(${handle.config.name}, role=${
					role
				}) returned unexpected result: ` + JSON.stringify(offer_result)
			);
		}
		const offer_id = offer_result.offer.id;

		const accept_result = await rpc_via_transport(
			minted.transport,
			handle.config.rpc_path,
			'role_grant_offer_accept',
			{ offer_id },
			`${handle.config.name}, role=${role}`
		);
		if (!accept_result) {
			throw new Error(
				`role_grant_offer_accept(${handle.config.name}, role=${
					role
				}) returned unexpected result: ` + JSON.stringify(accept_result)
			);
		}
	}
};

/**
 * Build a keeper-authenticated `FetchTransport` that closes over the
 * supplied session cookie. Used by the per-test fixture so each call to
 * `setup_test()` builds a transport carrying the freshly re-seeded
 * keeper's cookie (not the original `globalSetup` keeper's, which is
 * stale after `_testing_reset` wipes it).
 */
const create_keeper_transport = (
	handle: ReconstructedBootstrappedBackendHandle,
	cookie_name: string,
	session_cookie: string
): FetchTransport =>
	create_fetch_transport({
		base_url: handle.config.base_url,
		initial_cookies: [`${cookie_name}=${session_cookie}`]
	});

/**
 * The daemon-token twin of `create_keeper_transport`: no cookie jar, so a
 * daemon-token call carries that credential alone, and `origin: null` so the
 * daemon-token middleware doesn't discard the credential as browser-context.
 * Used for the per-test `_testing_*` daemon-token calls (the rebuilt handle's
 * `keeper_daemon_transport`).
 */
const create_keeper_daemon_transport = (
	handle: ReconstructedBootstrappedBackendHandle
): FetchTransport =>
	create_fetch_transport({
		base_url: handle.config.base_url,
		origin: null
	});

/**
 * Build a `SetupTest` against a spawned + bootstrapped backend.
 *
 * Per-test body (unconditional reset — fresh keeper every test):
 *
 * 1. Fire `_testing_reset` via the keeper's daemon-token channel. The
 *    action wipes auth tables, seeds a fresh keeper (with
 *    `extra_keeper_roles` applied), seeds any `extra_accounts`, and
 *    returns the new credentials.
 * 2. Build the `TestFixture` closing over the new keeper as the
 *    fixture's primary `account` / `actor` (matching in-process
 *    semantics). `fixture.extra_accounts[username]` exposes any
 *    bootstrap-time secondaries.
 * 3. `fixture.create_account()` mints additional *post-bootstrap*
 *    accounts via the production signup + login flow (invite → signup
 *    → login → token). Roles go through offer/accept (production
 *    consent path).
 *
 * No `reset: boolean` opt-in — every test runs against a freshly
 * bootstrapped keeper. This converges in-process and cross-process
 * keeper lifetimes; mutation-cascade tests (password change,
 * revoke-all) and hardcoded-username signup tests work uniformly.
 */
export const default_cross_process_setup = (
	handle: ReconstructedBootstrappedBackendHandle,
	options?: CrossProcessSetupOptions
): SetupTest => {
	const extra_keeper_roles = options?.extra_keeper_roles ?? [];
	const extra_account_specs = options?.extra_accounts ?? [];
	const extra_actor_names = options?.extra_actors ?? [];
	const signup_path = options?.signup_path ?? SPINE_ACCOUNT_SIGNUP_PATH;
	const login_path = options?.login_path ?? SPINE_ACCOUNT_LOGIN_PATH;
	const { cookie_name } = handle.config;
	const exclude_db_invariants = options?.exclude_db_invariants;
	const setup_label = `default_cross_process_setup(${handle.config.name})`;
	announce_db_invariant_exclusions(exclude_db_invariants, setup_label);
	const check_db_invariants = exclude_db_invariants?.[DB_INVARIANTS_EXCLUDE_ALL] === undefined;
	if (
		check_db_invariants &&
		!handle.config.capabilities.testing_backdoors.includes('_testing_db_invariants')
	) {
		throw new Error(
			`${setup_label}: the backend doesn't declare _testing_db_invariants in ` +
				`capabilities.testing_backdoors, so the per-test database invariant check can't run — ` +
				`mount the backdoor and declare it, or turn the check off with ` +
				`exclude_db_invariants: {${DB_INVARIANTS_EXCLUDE_ALL}: '<reason>'} on this setup ` +
				`(through describe_spine_cross_suites, its ` +
				`setup: {exclude_db_invariants: {${DB_INVARIANTS_EXCLUDE_ALL}: '<reason>'}})`
		);
	}
	return async () => {
		const {
			keeper,
			extra_accounts: seeded_extras,
			extra_actors
		} = await fire_testing_reset(handle, {
			extra_keeper_roles,
			extra_accounts: extra_account_specs,
			extra_actors: extra_actor_names
		});

		// Rebuild the keeper transport with the new session cookie — the
		// reset action wiped the `globalSetup` keeper's auth_session row,
		// so the handle's `keeper_transport` is now signing requests with
		// a stale cookie. The new transport closes over the fresh
		// `session_cookie` for any keeper-acting calls this test makes
		// (e.g. `fixture.create_account()`'s `invite_create` step).
		const keeper_transport = create_keeper_transport(handle, cookie_name, keeper.session_cookie);
		// a fresh cookie-free daemon-token transport per test
		const keeper_daemon_transport = create_keeper_daemon_transport(handle);
		const refreshed_handle: ReconstructedBootstrappedBackendHandle = {
			...handle,
			keeper_transport,
			keeper_daemon_transport,
			keeper_account: keeper.account,
			keeper_actor: keeper.actor,
			keeper_cookies: [`${cookie_name}=${keeper.session_cookie}`]
		};

		const create_session_headers = (extra?: Record<string, string>): Record<string, string> => ({
			cookie: `${cookie_name}=${keeper.session_cookie}`,
			...extra
		});

		const create_bearer_headers = (extra?: Record<string, string>): Record<string, string> => ({
			authorization: `Bearer ${keeper.api_token}`,
			...extra
		});

		const create_daemon_token_headers = (
			extra?: Record<string, string>
		): Record<string, string> => ({
			[DAEMON_TOKEN_HEADER]: handle.daemon_token,
			...extra
		});

		const create_account = async (
			account_options?: CreateTestAccountOptions
		): Promise<TestAccount> => {
			const other = await mint_account(refreshed_handle, {
				signup_path,
				login_path,
				...(account_options?.username !== undefined && { username: account_options.username }),
				...(account_options?.password_value !== undefined && {
					password_value: account_options.password_value
				}),
				...(account_options?.email !== undefined && { email: account_options.email })
			});
			if (account_options?.roles && account_options.roles.length > 0) {
				await grant_roles_via_offer_accept(refreshed_handle, other, account_options.roles);
			}
			return to_test_account(other, cookie_name);
		};

		const extra_accounts: Record<string, TestAccount> = {};
		for (const [username, seeded] of Object.entries(seeded_extras)) {
			extra_accounts[username] = to_test_account(seeded, cookie_name);
		}

		// The expired-credential mints' shared shape: a fresh account, its
		// credential proven live, then every credential of the account pulled
		// in through the backdoor and waited out — refused for the expiry alone.
		const mint_expired_account = async (
			accessor: string,
			kind: 'sessions' | 'api_tokens',
			credential: (account: TestAccount) => Record<string, string>
		): Promise<TestAccount> => {
			const other = await create_account();
			await assert_credential_authenticates({
				transport: create_fetch_transport({ base_url: handle.config.base_url, origin: null }),
				rpc_path: handle.config.rpc_path,
				headers: credential(other),
				account_id: other.account.id,
				accessor
			});
			const shortened = parse_capture_answer(
				'_testing_shorten_credential_expiry',
				ShortenResponseShape,
				await rpc_via_transport(
					refreshed_handle.keeper_daemon_transport,
					handle.config.rpc_path,
					'_testing_shorten_credential_expiry',
					{ account_id: other.account.id, seconds: EXPIRED_CREDENTIAL_SHORTEN_SECONDS },
					handle.config.name,
					{ [DAEMON_TOKEN_HEADER]: handle.daemon_token }
				)
			);
			if (shortened[kind] < 1) {
				throw new Error(
					`${accessor}: _testing_shorten_credential_expiry(${handle.config.name}) shortened no ${kind}`
				);
			}
			await new Promise((resolve) => setTimeout(resolve, EXPIRED_CREDENTIAL_WAIT_MS));
			return other;
		};

		// Per-test transport — fresh jar carrying the new keeper's cookie
		// so requests authenticate as the keeper without callers having to
		// thread cookies manually. Tests acting as the fresh keeper use
		// this transport directly; tests minting secondaries thread the
		// secondary's transport via `fixture.create_account()`.
		const transport = create_fetch_transport({
			base_url: handle.config.base_url,
			initial_cookies: [`${cookie_name}=${keeper.session_cookie}`]
		});

		const fixture: TestFixture = {
			transport,
			fresh_transport: (fresh_options) =>
				create_fetch_transport({
					base_url: handle.config.base_url,
					...(fresh_options?.origin !== undefined && { origin: fresh_options.origin })
				}),
			account: keeper.account,
			actor: keeper.actor,
			create_session_headers,
			create_bearer_headers,
			create_daemon_token_headers,
			create_account,
			extra_accounts,
			extra_actors,
			reject_unknown_audit_metadata_keys: options?.reject_unknown_audit_metadata_keys ?? false,
			// over the backdoor on the daemon-token channel, unrecorded by a
			// transcript, so a `memory://` backend is checked like any other
			assert_db_invariants: async () => {
				if (!check_db_invariants) return;
				const answer = await capture_via_daemon(
					refreshed_handle,
					'_testing_db_invariants',
					DbInvariantRows
				);
				assert_db_invariant_rows(answer.rows, handle.config.name, exclude_db_invariants);
			},
			// the backend outlives the fixture; the next setup resets it
			close: async () => {},
			mint_expired_session: async () => {
				const other = await mint_expired_account('mint_expired_session', 'sessions', (account) => ({
					cookie: `${cookie_name}=${account.session_cookie}`
				}));
				return `${cookie_name}=${other.session_cookie}`;
			},
			mint_revoked_session: async () => {
				// a second keeper session over the production login, so the
				// fixture's own keeper session is not the one revoked
				const session_transport = create_fetch_transport({ base_url: handle.config.base_url });
				const login = await session_transport(login_path, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						username: keeper.account.username,
						password: DEFAULT_TEST_PASSWORD
					})
				});
				if (!login.ok) {
					const body = await login.text().catch(() => '<unreadable>');
					throw new Error(
						`mint_revoked_session: login(${handle.config.name}) failed: status=${login.status} body=${body}`
					);
				}
				await login.arrayBuffer().catch(() => undefined);
				const session_cookie = extract_cookie_value(
					session_transport,
					cookie_name,
					handle.config.name
				);
				await assert_credential_authenticates({
					transport: create_fetch_transport({ base_url: handle.config.base_url, origin: null }),
					rpc_path: handle.config.rpc_path,
					headers: { cookie: `${cookie_name}=${session_cookie}` },
					account_id: keeper.account.id,
					accessor: 'mint_revoked_session'
				});
				const listed = parse_capture_answer(
					'account_session_list',
					SessionListResponseShape,
					await rpc_via_transport(
						session_transport,
						handle.config.rpc_path,
						'account_session_list',
						undefined,
						handle.config.name
					)
				);
				const current = listed.sessions.find((session) => session.is_current);
				if (!current) {
					throw new Error(
						`mint_revoked_session: account_session_list(${handle.config.name}) marked no session current`
					);
				}
				parse_capture_answer(
					'account_session_revoke',
					RevokeResponseShape,
					await rpc_via_transport(
						session_transport,
						handle.config.rpc_path,
						'account_session_revoke',
						{ session_id: current.id },
						handle.config.name
					)
				);
				return `${cookie_name}=${session_cookie}`;
			},
			mint_revoked_token: async () => {
				const minted = parse_capture_answer(
					'account_token_create',
					MintTokenResponseShape,
					await rpc_via_transport(
						keeper_transport,
						handle.config.rpc_path,
						'account_token_create',
						{
							name: 'conformance revoked token',
							scope: { kind: 'full' },
							lifetime: { kind: 'eternal' }
						},
						handle.config.name
					)
				);
				await assert_credential_authenticates({
					transport: create_fetch_transport({ base_url: handle.config.base_url, origin: null }),
					rpc_path: handle.config.rpc_path,
					headers: { authorization: `Bearer ${minted.token}` },
					account_id: keeper.account.id,
					accessor: 'mint_revoked_token'
				});
				parse_capture_answer(
					'account_token_revoke',
					RevokeResponseShape,
					await rpc_via_transport(
						keeper_transport,
						handle.config.rpc_path,
						'account_token_revoke',
						{ token_id: minted.id },
						handle.config.name
					)
				);
				return minted.token;
			},
			mint_expired_token: async () => {
				const other = await mint_expired_account('mint_expired_token', 'api_tokens', (account) => ({
					authorization: `Bearer ${account.api_token}`
				}));
				return other.api_token;
			}
		};
		register_db_invariants_check(fixture.assert_db_invariants);
		return fixture;
	};
};
