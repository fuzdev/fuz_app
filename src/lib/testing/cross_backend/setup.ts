import '../assert_dev_env.ts';

/**
 * The per-test fixture protocol the in-process and cross-process test setups
 * share.
 *
 * A standard suite takes a required `setup_test` callback (`SetupTest`) and
 * reads everything it needs from the `TestFixture` it resolves: a transport, a
 * bootstrapped keeper with its account, actor and header builders, and a factory
 * for further accounts.
 *
 * The cross-process producer, `default_cross_process_setup`, lives here. It works
 * over the handle of a backend already spawned and bootstrapped, which each call
 * resets. The in-process producers (`default_in_process_setup`,
 * `default_in_process_suite_options`) live in
 * `testing/cross_backend/in_process_setup.ts`, so this module stays free of the
 * in-process Hono app and its optional `hono` peer dependency.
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
import { MigrationTracker, SchemaSnapshot } from '../schema_introspect.ts';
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

export interface CreateTestAccountOptions {
	/** A generated `test_user_…` name when omitted. */
	readonly username?: string;
	/** @default DEFAULT_TEST_PASSWORD */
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
 * A secondary account seeded alongside the keeper, by `_testing_reset`
 * cross-process and by direct insert in-process (`default_in_process_setup`). For
 * accounts whose roles aren't admin-grantable via offer/accept, primarily
 * `ROLE_KEEPER`, whose `RoleSpec.grant_paths` is bootstrap-only.
 *
 * For admin-grantable roles, prefer `fixture.create_account({roles})`, which
 * cross-process goes through the production offer/accept handlers.
 */
export interface ExtraAccountSpec {
	readonly username: string;
	/** @default DEFAULT_TEST_PASSWORD */
	readonly password_value?: string;
	readonly roles: ReadonlyArray<string>;
}

/**
 * The keeper-only account (`ROLE_KEEPER`, no `ROLE_ADMIN`) that
 * `describe_standard_admin_integration_tests`'s keeper ≠ admin probe reads
 * from `fixture.extra_accounts`. `default_in_process_suite_options` seeds it by
 * default, and `describe_spine_cross_suites` for its `standard_auth` suite. A
 * setup built directly names it in `extra_accounts`.
 */
export const NON_ADMIN_KEEPER_ACCOUNT: ExtraAccountSpec = {
	username: 'non_admin_keeper',
	roles: [ROLE_KEEPER]
};

/**
 * Build a `TestAccount` from a seeded account's identity and credentials,
 * which its header builders close over.
 *
 * @param cookie_name - the backend's session cookie name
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
 * The per-test bundle returned by `SetupTest`, the same shape in-process and
 * cross-process.
 *
 * **Keeper ≠ admin.** `account` and `actor` are the **fresh keeper** seeded per
 * test. It holds `ROLE_KEEPER` + `ROLE_ADMIN` by default, as the production
 * `bootstrap_account` grants them, but the `ROLE_KEEPER` role itself does *not*
 * grant admin reach. Tests probing the keeper-vs-admin separation (e.g.
 * "non-admin cannot list accounts") declare a secondary at setup-time via
 * `extra_accounts: [{username, roles: [ROLE_KEEPER]}]` and read it from
 * `fixture.extra_accounts[username]`.
 */
export interface TestFixture {
	/**
	 * Transport for this test's HTTP requests. Cross-process its jar carries the
	 * keeper's session cookie, so a request that names no credential authenticates
	 * as the keeper, and `cookies()` gives a WS upgrade its cookie. In-process it
	 * has no jar: `cookies()` is always `[]`, and a request carries only the headers
	 * passed to it.
	 */
	readonly transport: FetchTransport;
	/**
	 * Build a new `FetchTransport` to the same backend with an empty cookie jar, for
	 * a call without the keeper's session. Cross-process, `transport` sends the
	 * keeper's cookie with a request that names no credential, and throws on one that
	 * names a bearer or daemon token without a `Cookie` (`create_fetch_transport`).
	 *
	 * Pass `origin: null` for a bearer or daemon-token call. The auth middleware
	 * discards either credential beside an `Origin` or `Referer`, so the default
	 * `Origin: <base_url>` would turn an expected 200 into a 401.
	 *
	 * In-process the result behaves as `transport` does, which has no jar and adds
	 * no `Origin`, and the option is ignored.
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
	 * Create an additional account for cross-account / multi-user tests.
	 *
	 * Cross-process it goes through the production surface: the keeper's
	 * `invite_create`, signup, login, `account_token_create`, then an offer and
	 * accept per role. A role an admin can't grant is refused there (seed it with
	 * `extra_accounts`), and the account starts with two live sessions, signup's and
	 * login's; `session_cookie` is the login's.
	 *
	 * In-process it inserts the rows directly
	 * (`create_test_account_with_credentials`): any role is granted, no audit row is
	 * written, and the account has one session.
	 */
	readonly create_account: (options?: CreateTestAccountOptions) => Promise<TestAccount>;
	/**
	 * Accounts seeded beside the keeper from the setup's `extra_accounts`, keyed by
	 * `username` as declared there.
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
	 * Return the ready-to-send `Cookie` header value (`name=value`) of a session
	 * that authenticated and whose row is now past its `expires_at`. The signed
	 * cookie still verifies, so only the row check (`query_session_get_valid`)
	 * refuses it. The session is a new account's (`create_account`), so the
	 * keeper's credentials live on.
	 *
	 * Cross-process the backend must mount `_testing_shorten_credential_expiry`, and
	 * each call waits `EXPIRED_CREDENTIAL_WAIT_MS`. Throws when the session did not
	 * authenticate or no session's expiry was shortened.
	 */
	readonly mint_expired_session: () => Promise<string>;
	/**
	 * Mint a session for the keeper account, prove it authenticates
	 * (`assert_credential_authenticates`), revoke it, and return the
	 * ready-to-send `Cookie` header value (`name=value`): the signed cookie
	 * still verifies, its `auth_session` row is gone. Throws when the session
	 * did not authenticate or the revoke removed no row. Backs the
	 * `revoked_session` conformance principal. In-process inserts the row
	 * (`mint_test_session`) and revokes with `query_session_revoke_for_account`;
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
	 * Return the raw API token of a new account that authenticated and whose row is
	 * now past its `expires_at`. It needs, waits and throws as `mint_expired_session`
	 * does.
	 */
	readonly mint_expired_token: () => Promise<string>;
	/**
	 * Whether the suites' audit reads refuse metadata keys an event type
	 * doesn't declare — the setup's `reject_unknown_audit_metadata_keys`.
	 * `find_audit_events` and the admin suite's readers pass it to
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
 * in `beforeAll` instead. Each call starts from a fresh keeper. Cross-process it
 * resets the backend, so a fixture from an earlier call is dead.
 */
export type SetupTest = () => Promise<TestFixture>;

/**
 * The base options of an imperative cross-backend parity suite, which extends
 * them with its own paths, or with `CapabilityGatedCrossSuiteOptions` when it
 * gates cases on a capability flag.
 */
export interface CrossSuiteOptions {
	/** Per-test fixture-producing function, with a fresh keeper on each call (`SetupTest`). */
	readonly setup_test: SetupTest;
}

/**
 * `CrossSuiteOptions` for a suite that reads capability flags. The field is on
 * this variant rather than the base so a suite's option type states whether it
 * consults capabilities.
 */
export interface CapabilityGatedCrossSuiteOptions extends CrossSuiteOptions {
	/** Backend capability declarations — each suite gates on its own flag. */
	readonly capabilities: BackendCapabilities;
}

/**
 * `CrossSuiteOptions` plus the RPC endpoint path the suite dispatches
 * against. Suites alias this under a self-documenting per-suite name (e.g.
 * `OriginCrossTestOptions`).
 */
export interface RpcPathCrossSuiteOptions extends CrossSuiteOptions {
	/**
	 * RPC endpoint path the methods are mounted on.
	 *
	 * @default SPINE_RPC_PATH
	 */
	readonly rpc_path?: string;
}

/** `RpcPathCrossSuiteOptions` and `CapabilityGatedCrossSuiteOptions` together. */
export interface RpcPathCapabilityGatedCrossSuiteOptions
	extends RpcPathCrossSuiteOptions, CapabilityGatedCrossSuiteOptions {}

/**
 * A spawned backend's handle with the bootstrapped keeper's credentials, as
 * `bootstrap_backend` builds it for vitest's `globalSetup`.
 *
 * The first `_testing_reset`, which each `setup_test()` of
 * `default_cross_process_setup` fires, wipes that keeper: `keeper_transport`,
 * `keeper_account`, `keeper_actor` and `keeper_cookies` are then stale, and a test
 * uses the fixture's keeper instead. `daemon_token` and `keeper_daemon_transport`
 * still work.
 */
export interface BootstrappedBackendHandle extends BackendHandle {
	/** Transport whose jar holds the keeper's session cookie, sending the default `Origin`. */
	readonly keeper_transport: FetchTransport;
	/**
	 * Transport for daemon-token calls, which every `_testing_*` action is. Its jar
	 * starts empty, so a call carries the daemon token alone (a cookie beside it
	 * would authenticate as the keeper's session if the token failed). It sends no
	 * `Origin`, since the daemon-token middleware discards the credential in a browser
	 * context (any `Origin` / `Referer`).
	 */
	readonly keeper_daemon_transport: FetchTransport;
	/** Keeper account JSON captured from the bootstrap response. */
	readonly keeper_account: { readonly id: Uuid; readonly username: string };
	/** Keeper actor JSON captured from the bootstrap response. */
	readonly keeper_actor: { readonly id: Uuid };
	/**
	 * The keeper's cookies as `name=value` pairs, for a keeper-authenticated WS
	 * upgrade (`ws_transport`) or a transport's `initial_cookies`.
	 */
	readonly keeper_cookies: ReadonlyArray<string>;
}

/**
 * `BootstrappedBackendHandle` as a test worker sees it, without the live
 * `child` / `teardown`, which stay in the `globalSetup` process
 * (`reconstruct_bootstrapped_handle`).
 */
export type ReconstructedBootstrappedBackendHandle = Omit<
	BootstrappedBackendHandle,
	'child' | 'teardown'
>;

/**
 * The part of a `BootstrappedBackendHandle` that vitest's `project.provide()`
 * accepts, since it rejects values that don't serialize: the child process,
 * `teardown` and the transports are left out.
 *
 * `globalSetup` calls `serialize_bootstrapped_handle` before
 * `project.provide`; test files call `reconstruct_bootstrapped_handle`
 * on the injected value to rebuild a usable handle.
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
 * vitest's `project.provide`.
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
 * Rebuild a usable handle from the serialized subset, with new transports:
 * `keeper_transport` primed with the keeper's cookies, `keeper_daemon_transport`
 * with none. No `child` or `teardown`: lifecycle stays with `globalSetup`.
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
	keeper_daemon_transport: create_fetch_transport({
		base_url: serialized.config.base_url,
		origin: null
	})
});

export interface CrossProcessSetupOptions {
	/**
	 * Additional roles to grant the fresh keeper on every per-test reset,
	 * *in addition to* the `[ROLE_KEEPER, ROLE_ADMIN]` that `_testing_reset`
	 * seeds, such as a consumer's own role (`teacher`) the keeper must hold.
	 */
	readonly extra_keeper_roles?: ReadonlyArray<string>;
	/**
	 * Secondary accounts seeded alongside the keeper on every per-test reset,
	 * exposed on `fixture.extra_accounts` (`ExtraAccountSpec`).
	 */
	readonly extra_accounts?: ReadonlyArray<ExtraAccountSpec>;
	/** Names of additional actors to seed on the keeper, exposed on `fixture.extra_actors`. */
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
	 * REST signup route `fixture.create_account` mints through. Set it for a backend
	 * mounting the account routes under another prefix.
	 *
	 * @default SPINE_ACCOUNT_SIGNUP_PATH
	 */
	readonly signup_path?: string;
	/**
	 * REST login route `fixture.create_account` and `fixture.mint_revoked_session` log
	 * in through.
	 *
	 * @default SPINE_ACCOUNT_LOGIN_PATH
	 */
	readonly login_path?: string;
	/**
	 * Database invariants (`DB_INVARIANTS`) left unchecked after each test, each with
	 * the non-empty reason it can't hold — tests that write rows directly, without the
	 * cascade the spine runs, or a gap an `xfail_until` marker tracks
	 * (`DbInvariantExclusions`). `all` turns the check off. The setup logs its
	 * exclusions once. Under `describe.concurrent` a violation can land on a sibling
	 * of the test that left it (`register_db_invariants_check`).
	 */
	readonly exclude_db_invariants?: DbInvariantExclusions;
}

/** What `mint_account` reads of `SignupOutput`. */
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

let username_counter = 0;
const PID_BASE36 = process.pid.toString(36);
/**
 * Matches the username a cross-process `fixture.create_account()` generates when
 * given none — fresh per call, so a cross-backend comparison treats it as a
 * volatile value. In-process names (`test_user_1`) don't match. Unanchored and
 * without flags; build a `g` copy to replace every match.
 */
export const GENERATED_USERNAME_PATTERN = /test_user_[0-9a-z]+_[0-9a-z]+_[0-9a-z]+/;
/**
 * The username `mint_account` uses when given none: `test_user_`, then the
 * process id, the time in milliseconds and a counter, each in base36. An edit to
 * the format changes `GENERATED_USERNAME_PATTERN` with it.
 */
const generate_default_username = (): string => {
	const suffix = `_${PID_BASE36}_${Date.now().toString(36)}_${(++username_counter).toString(36)}`;
	const max_prefix = USERNAME_LENGTH_MAX - suffix.length;
	const prefix = 'test_user';
	const safe_prefix = prefix.length > max_prefix ? prefix.slice(0, max_prefix) : prefix;
	return `${safe_prefix}${suffix}`;
};

/**
 * POST a JSON-RPC call over the transport and return its `result` unparsed,
 * for the caller to narrow.
 *
 * @param params - `undefined` leaves the key off the envelope, the no-arg call
 *   of a void-input method
 * @param backend_name - labels the error
 * @throws Error naming the method and backend on a non-2xx status or an error
 *   envelope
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
 * RPC action (keeper daemon-token channel). Pair two calls with
 * `assert_schema_snapshots_equal` (`testing/schema_parity.ts`) to compare two
 * backends' live schemas. The answer is parsed with `SchemaSnapshot`
 * (`parse_capture_answer`), so a malformed one fails here and not in the diff.
 *
 * @param options.exclude_tables - tables left out of the snapshot, for a
 *   documented divergence: pass the same list to both calls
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
	return parse_capture_answer('_testing_schema_snapshot', SchemaSnapshot, raw);
};

/**
 * Parse a backend's answer with `schema`, so a missing or mistyped field fails
 * here, naming `method` and the issues. A key the schema doesn't declare throws
 * only when the schema is strict: a `strip_object` drops it silently.
 *
 * @param method - the RPC method that answered, named in the error
 * @param raw - the answer as it came off the wire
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
 * Call a void-input `_testing_*` introspection action over the keeper's
 * daemon-token channel and parse the answer (`parse_capture_answer`).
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
 * action-surface twin of `capture_schema_snapshot`: pair two calls with
 * `assert_action_manifests_equal` (`testing/cross_backend/action_manifest_parity.ts`)
 * to check that two backends mount the same methods with the same per-method auth
 * shape.
 */
export const capture_action_manifest = async (
	handle: ReconstructedBootstrappedBackendHandle
): Promise<ActionManifest> =>
	capture_via_daemon(handle, '_testing_action_manifest', ActionManifest);

/**
 * Capture a backend's `schema_version` migration tracker over the
 * `_testing_migration_tracker` RPC action (keeper daemon-token channel): the
 * rows `capture_schema_snapshot` leaves out. Pair two calls with
 * `assert_migration_trackers_equal` (`testing/schema_parity.ts`) to check that two
 * backends record the same migration identity (`namespace` + `name` + `sequence` +
 * `checksum`).
 */
export const capture_migration_tracker = async (
	handle: ReconstructedBootstrappedBackendHandle
): Promise<MigrationTracker> =>
	capture_via_daemon(handle, '_testing_migration_tracker', MigrationTracker);

/**
 * Seconds from now that `mint_expired_token` and `mint_expired_session` cut a
 * credential's expiry to. It is the lowest `_testing_shorten_credential_expiry`
 * accepts (`TESTING_SHORTEN_CREDENTIAL_EXPIRY_MIN_SECONDS`), to keep the wait
 * short, and is written out because importing that constant would load the
 * in-process backend.
 */
export const EXPIRED_CREDENTIAL_SHORTEN_SECONDS = 1;

/**
 * How long the cross-process `mint_expired_token` and `mint_expired_session` wait
 * once the backdoor answers. The expiry counts from a database `NOW()` before that
 * answer, so the row is expired when the wait ends. The margin covers a timer that
 * fires early. In-process the rows are moved back by this much instead.
 */
export const EXPIRED_CREDENTIAL_WAIT_MS = EXPIRED_CREDENTIAL_SHORTEN_SECONDS * 1000 + 50;

/** The account id an `account_verify` answer names, all a liveness check reads of it. */
const VerifyResponseShape = strip_object({ id: string });

export interface AssertCredentialAuthenticatesOptions {
	/**
	 * A transport with an empty jar, refused otherwise. Build it with `origin: null`
	 * for a bearer or daemon token, which the auth middleware discards beside an
	 * `Origin`.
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
 * Prove a credential authenticates, by `account_verify` answering 200 as the
 * expected account, before a fixture relies on it. One that never worked is
 * refused just as a revoked or expired one is, so a case built on it would pass
 * for the wrong reason.
 *
 * @throws Error naming the accessor when the credential does not answer as the
 *   account, or when `transport` holds a cookie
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

/** Structural subset of `account_session_find`'s output that the revoked-session mint reads. */
const SessionFindResponseShape = strip_object({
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
 * duplicates or renames must fail the setup rather than hand a test the wrong
 * account or none.
 *
 * @param backend_name - the backend that answered, for the error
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
 * channel: the backend wipes its auth rows and whatever its `reset_state`
 * clears, seeds a fresh keeper (with any `extra_keeper_roles`, `extra_actors`)
 * and any `extra_accounts`, and answers the new credentials.
 *
 * @throws Error when the answer is malformed or its seeds don't match the
 *   request (`match_testing_reset_seeds`)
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
 * Extract the named cookie's value from `transport.cookies()`. Throws when the
 * cookie is missing — every authenticated mint should land one in the jar, so
 * absence is a setup bug.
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
 * Mint an account through the production surface: the keeper's username-scoped
 * `invite_create`, `POST /signup` and `POST /login` on a fresh `FetchTransport`,
 * then `account_token_create`, so it has both session and bearer credentials.
 * The invite lets the backend keep its production `open_signup: false` default.
 *
 * The login doesn't end signup's session, so the account holds two; the
 * transport and `session_cookie` carry the login's.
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
	// a hardcoded name is free again after each reset, which wipes the accounts
	const username = options.username ?? generate_default_username();
	const password = options.password_value ?? DEFAULT_TEST_PASSWORD;

	// `invite_create` is admin-only. It acts as the keeper's bootstrap actor,
	// the one holding the `ROLE_ADMIN` grant, so a keeper seeded with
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

	// `email` is guarded on `!== undefined`, not truthiness, so an empty string
	// reaches signup and is refused there rather than silently dropped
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
 * Grant roles to a minted account by driving the production
 * `role_grant_offer_create` (keeper) + `role_grant_offer_accept`
 * (account) consent flow, one role at a time.
 *
 * @throws Error on a role whose `RoleSpec.grant_paths` doesn't include `'admin'`,
 *   refused at the offer: seed it with `extra_accounts` instead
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

/** A keeper-authenticated `FetchTransport`, its jar holding `session_cookie`. */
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
 * The daemon-token twin of `create_keeper_transport`: its jar starts empty and it
 * sends no `Origin` (`BootstrappedBackendHandle.keeper_daemon_transport`).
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
 * Each call of the result fires `_testing_reset` with the seeds `options` names
 * and resolves a `TestFixture` over the fresh keeper. The reset wipes the auth
 * rows, every earlier fixture's sessions and API tokens with them, and whatever
 * the test binary's `reset_state` clears. A domain row it doesn't clear can outlive
 * the test that wrote it. Called inside a test, the result also registers the
 * database invariant check for when that test finishes
 * (`register_db_invariants_check`).
 *
 * @throws Error at once, not from the returned function, on a backend that doesn't
 *   declare `_testing_db_invariants` in `capabilities.testing_backdoors`, unless
 *   `options.exclude_db_invariants` names `all`, or on an invalid exclusion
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

		// the reset wiped the handle's keeper, whose cookie is now stale
		const keeper_transport = create_keeper_transport(handle, cookie_name, keeper.session_cookie);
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

		// a jar of its own, apart from `keeper_transport`'s, which `create_account` uses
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
					'account_session_find',
					SessionFindResponseShape,
					await rpc_via_transport(
						session_transport,
						handle.config.rpc_path,
						'account_session_find',
						undefined,
						handle.config.name
					)
				);
				const current = listed.sessions.find((session) => session.is_current);
				if (!current) {
					throw new Error(
						`mint_revoked_session: account_session_find(${handle.config.name}) marked no session current`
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
