import '../assert_dev_env.ts';

/**
 * In-process fixture producers of the cross-backend suite protocol
 * (`testing/cross_backend/setup.ts`): `default_in_process_setup` makes a
 * `SetupTest` over `create_test_app`, and `default_in_process_suite_options`
 * the whole options bag a standard suite takes.
 *
 * Kept out of `testing/cross_backend/setup.ts` (`default_cross_process_setup`,
 * the same contract over a spawned backend) because it loads `hono`, an optional
 * peer that a consumer testing only a spawned backend may not install.
 *
 * @module
 */

import type { Uuid } from '../../primitive_schemas.ts';
import type { Db } from '../../db/db.ts';
import type { MigrationNamespace } from '../../db/migrate.ts';
import type { AuditFactory } from '../../server/app_backend.ts';

import type { RouteSpec } from '../../http/route_spec.ts';
import type { AppSurfaceSpec } from '../../http/surface.ts';
import type { BootstrapServerOptions } from '../../server/app_server.ts';
import type { AppServerContext } from '../../server/app_server_context.ts';
import {
	AUTH_SESSION_LIFETIME_MS,
	query_session_revoke_for_account
} from '../../auth/session_queries.ts';
import { generate_api_token } from '../../auth/api_token.ts';
import {
	query_create_api_token,
	query_revoke_api_token_for_account
} from '../../auth/api_token_queries.ts';
import { token_scope_full } from '../../auth/token_scope.ts';
import { ROLE_ADMIN, ROLE_KEEPER } from '../../auth/role_schema.ts';
import { create_test_extra_actor } from '../db_entities.ts';
import {
	create_test_account_with_credentials,
	DEFAULT_TEST_KEEPER_ROLES,
	mint_test_session
} from '../app_server.ts';
import {
	create_test_app,
	type CreateTestAppOptions,
	type SuiteAppOptions,
	type TestAccount
} from '../test_app.ts';
import { create_test_app_surface_spec } from '../stubs.ts';
import {
	validate_db_invariant_exclusions,
	type DbInvariantExclusions
} from '../db_invariant_queries.ts';
import {
	find_rpc_action,
	http_transport,
	resolve_rpc_endpoints_for_setup,
	type RpcTestTransport,
	type RpcEndpointsSuiteOption
} from '../rpc_helpers.ts';
import { query_shorten_credential_expiry } from './testing_reset_actions.ts';
import { in_process_capabilities, type BackendCapabilities } from './capabilities.ts';
import type { FetchTransport } from '../transports/fetch_transport.ts';
import {
	assert_credential_authenticates,
	EXPIRED_CREDENTIAL_SHORTEN_SECONDS,
	EXPIRED_CREDENTIAL_WAIT_MS,
	to_test_account,
	NON_ADMIN_KEEPER_ACCOUNT,
	type SetupTest,
	type TestFixture,
	type ExtraAccountSpec
} from './setup.ts';

/**
 * A Hono-style app as a `FetchTransport`. It holds no cookie jar, so
 * `cookies()` is always `[]`, and it adds no `Origin`: a request carries only
 * the headers passed to it.
 */
const in_process_fetch_transport = (app: Parameters<typeof http_transport>[0]): FetchTransport => {
	const call = http_transport(app);
	const transport = ((url: string, init: RequestInit) => call(url, init)) as RpcTestTransport;
	return Object.assign(transport, { cookies: (): ReadonlyArray<string> => [] });
};

export interface InProcessSetupOptions extends CreateTestAppOptions {
	/**
	 * Accounts seeded beside the keeper by direct insert, keyed by username on
	 * `fixture.extra_accounts`. For roles no offer can grant, such as
	 * `ROLE_KEEPER` (`ExtraAccountSpec`).
	 */
	readonly extra_accounts?: ReadonlyArray<ExtraAccountSpec>;
	/** Names of additional actors to seed on the keeper, exposed on `fixture.extra_actors`. */
	readonly extra_actors?: ReadonlyArray<string>;
	/**
	 * Refuse undeclared audit metadata keys in the fixture's audit reads — see
	 * `CrossProcessSetupOptions.reject_unknown_audit_metadata_keys`.
	 */
	readonly reject_unknown_audit_metadata_keys?: boolean;
}

/**
 * Move every session and API token row of an account back by `ms` — each
 * timestamp the row carries, so their order holds: what the rows would read
 * had they been written `ms` earlier. How the in-process `mint_expired_token`
 * and `mint_expired_session` stand in for the cross-process fixture's wait.
 *
 * @mutates `auth_session` and `api_token` - the account's rows' timestamps
 */
const backdate_account_credentials = async (
	db: Db,
	account_id: string,
	ms: number
): Promise<void> => {
	const shift = `($2::int4 * INTERVAL '1 millisecond')`;
	await db.query(
		`UPDATE auth_session SET created_at = created_at - ${shift}, expires_at = expires_at - ${shift}
		 WHERE account_id = $1`,
		[account_id, ms]
	);
	await db.query(
		`UPDATE api_token SET created_at = created_at - ${shift}, expires_at = expires_at - ${shift},
		 last_used_at = last_used_at - ${shift}
		 WHERE account_id = $1`,
		[account_id, ms]
	);
};

/**
 * A `SetupTest` that builds a fresh `TestApp` per call (`create_test_app`) and
 * hands it out as a `TestFixture`.
 *
 * Each call gets a database of its own unless `options.db` is given. That one
 * is not emptied between calls: the caller truncates its auth tables
 * (`auth_integration_truncate_tables`), or the next keeper bootstrap fails.
 *
 * The keeper holds `options.roles`, `DEFAULT_TEST_KEEPER_ROLES` when omitted.
 * A fixture built inside a test has its database invariants checked when the
 * test finishes, less `options.exclude_db_invariants`, which is validated here
 * rather than when a test runs.
 */
export const default_in_process_setup = (options: InProcessSetupOptions): SetupTest => {
	validate_db_invariant_exclusions(options.exclude_db_invariants, 'default_in_process_setup');
	return async () => {
		const test_app = await create_test_app(options);

		const extra_accounts: Record<string, TestAccount> = {};
		const cookie_name = options.session_cookie_name;
		// where `account_verify` is mounted, for the liveness checks of the
		// dead-credential mints; read only when one runs
		const account_verify_rpc_path = (accessor: string): string => {
			const found = find_rpc_action(
				resolve_rpc_endpoints_for_setup(options.rpc_endpoints ?? [], options.session_cookie_name),
				'account_verify'
			);
			if (!found) {
				throw new Error(
					`${accessor}: the in-process app mounts no account_verify to prove the credential live`
				);
			}
			return found.path;
		};
		for (const spec of options.extra_accounts ?? []) {
			const seeded = await create_test_account_with_credentials({
				db: test_app.backend.deps.db,
				keyring: test_app.backend.keyring,
				password: test_app.backend.deps.password,
				username: spec.username,
				password_value: spec.password_value,
				roles: [...spec.roles]
			});
			extra_accounts[spec.username] = to_test_account(seeded, cookie_name);
		}

		// a direct insert, since no production wire mints a second actor; stamped
		// at the wall clock, like the reset's, so they sort after the bootstrap actor
		const extra_actors: Array<{ id: Uuid; name: string }> = [];
		for (const name of options.extra_actors ?? []) {
			const seeded_actor = await create_test_extra_actor(
				test_app.backend.deps.db,
				test_app.backend.account.id,
				name
			);
			extra_actors.push({ id: seeded_actor.id, name: seeded_actor.name });
		}

		// The expired-credential mints' shared shape: a fresh account, its
		// credential proven live, then every credential of the account pulled
		// in with the expiry backdoor's statement — refused for the expiry alone.
		const mint_expired_account = async (
			accessor: string,
			kind: 'sessions' | 'api_tokens',
			credential: (account: TestAccount) => Record<string, string>
		): Promise<TestAccount> => {
			const db = test_app.backend.deps.db;
			const other = await test_app.create_account();
			await assert_credential_authenticates({
				transport: in_process_fetch_transport(test_app.app),
				rpc_path: account_verify_rpc_path(accessor),
				headers: credential(other),
				account_id: other.account.id,
				accessor
			});
			const shortened = await query_shorten_credential_expiry(
				db,
				other.account.id,
				EXPIRED_CREDENTIAL_SHORTEN_SECONDS
			);
			if (shortened[kind] < 1) throw new Error(`${accessor}: the expiry rewrote no ${kind} row`);
			// in place of the cross-process wait: the account's credential rows
			// moved back by it whole, as if minted, used and shortened that long
			// ago — so `expires_at` lands past, still after `created_at`
			await backdate_account_credentials(db, other.account.id, EXPIRED_CREDENTIAL_WAIT_MS);
			return other;
		};

		const fixture: TestFixture = {
			transport: in_process_fetch_transport(test_app.app),
			// `options` is dropped: there is no `Origin` to replace or suppress
			fresh_transport: () => in_process_fetch_transport(test_app.app),
			account: test_app.backend.account,
			actor: test_app.backend.actor,
			create_session_headers: test_app.create_session_headers,
			create_bearer_headers: test_app.create_bearer_headers,
			create_daemon_token_headers: test_app.create_daemon_token_headers,
			create_account: test_app.create_account,
			extra_accounts,
			extra_actors,
			reject_unknown_audit_metadata_keys: options.reject_unknown_audit_metadata_keys ?? false,
			assert_db_invariants: test_app.assert_db_invariants,
			close: test_app.cleanup,
			mint_expired_session: async () => {
				const other = await mint_expired_account('mint_expired_session', 'sessions', (account) => ({
					cookie: `${cookie_name}=${account.session_cookie}`
				}));
				return `${cookie_name}=${other.session_cookie}`;
			},
			// The revoked-session mint writes its row with `mint_test_session` (a
			// full lifetime past the database's `NOW()`); the token mints, the
			// revocations and the expiries go through the queries the production
			// paths (and the expiry backdoor) write with, so the rows match what
			// the cross-process accessors leave. Each credential is proven live
			// first, so its refusal can only be the revocation or the expiry.
			mint_revoked_session: async () => {
				const db = test_app.backend.deps.db;
				const account_id = test_app.backend.account.id;
				const { session_cookie, session_hash } = await mint_test_session({
					db,
					keyring: test_app.backend.keyring,
					account_id,
					expires_in_seconds: AUTH_SESSION_LIFETIME_MS / 1000
				});
				const cookie = `${cookie_name}=${session_cookie}`;
				await assert_credential_authenticates({
					transport: in_process_fetch_transport(test_app.app),
					rpc_path: account_verify_rpc_path('mint_revoked_session'),
					headers: { cookie },
					account_id,
					accessor: 'mint_revoked_session'
				});
				if (!(await query_session_revoke_for_account({ db }, session_hash, account_id))) {
					throw new Error('mint_revoked_session: the revoke removed no session row');
				}
				return cookie;
			},
			mint_revoked_token: async () => {
				const deps = { db: test_app.backend.deps.db };
				const account_id = test_app.backend.account.id;
				const { token, id, token_hash } = generate_api_token();
				await query_create_api_token(
					deps,
					id,
					account_id,
					'conformance revoked token',
					token_hash,
					token_scope_full()
				);
				await assert_credential_authenticates({
					transport: in_process_fetch_transport(test_app.app),
					rpc_path: account_verify_rpc_path('mint_revoked_token'),
					headers: { authorization: `Bearer ${token}` },
					account_id,
					accessor: 'mint_revoked_token'
				});
				if (!(await query_revoke_api_token_for_account(deps, id, account_id))) {
					throw new Error('mint_revoked_token: the revoke removed no token row');
				}
				return token;
			},
			mint_expired_token: async () => {
				const other = await mint_expired_account('mint_expired_token', 'api_tokens', (account) => ({
					authorization: `Bearer ${account.api_token}`
				}));
				return other.api_token;
			}
		};
		return fixture;
	};
};

export interface DefaultInProcessSuiteOptions {
	session_cookie_name: string;
	create_route_specs: (ctx: AppServerContext) => Array<RouteSpec>;
	rpc_endpoints?: RpcEndpointsSuiteOption;
	/**
	 * Bootstrap config, read by both the default surface and the live app. No
	 * bootstrap route is mounted when omitted.
	 */
	bootstrap?: BootstrapServerOptions;
	app_options?: SuiteAppOptions;
	/**
	 * Roles granted to the keeper on top of `DEFAULT_TEST_KEEPER_ROLES`
	 * (`ROLE_KEEPER` and `ROLE_ADMIN`), never in place of them.
	 */
	extra_keeper_roles?: Array<string>;
	/**
	 * Accounts seeded beside the keeper, keyed by username on
	 * `fixture.extra_accounts` (`ExtraAccountSpec`). `NON_ADMIN_KEEPER_ACCOUNT`
	 * is always seeded with these, for the admin suite's keeper ≠ admin probe; an
	 * entry with its username replaces it, and must hold `ROLE_KEEPER` without
	 * `ROLE_ADMIN` (else `default_in_process_suite_options` throws).
	 */
	extra_accounts?: ReadonlyArray<ExtraAccountSpec>;
	/** Names of additional actors to seed on the keeper, exposed on `fixture.extra_actors`. */
	extra_actors?: ReadonlyArray<string>;
	/**
	 * Refuse undeclared audit metadata keys in the fixture's audit reads — see
	 * `CrossProcessSetupOptions.reject_unknown_audit_metadata_keys`.
	 */
	reject_unknown_audit_metadata_keys?: boolean;
	/**
	 * Database invariants left unchecked after each test, each with its reason
	 * — see `CrossProcessSetupOptions.exclude_db_invariants`.
	 */
	exclude_db_invariants?: DbInvariantExclusions;
	/**
	 * Builds the test backend's `AuditEmitter`, for a suite that needs the
	 * consumer's own audit config — see `InProcessSetupOptions.audit_factory`.
	 */
	audit_factory?: AuditFactory;
	/**
	 * Namespaces migrated after the auth one in each test's database, for a
	 * suite whose routes read the consumer's own tables — see
	 * `InProcessSetupOptions.migration_namespaces`.
	 */
	migration_namespaces?: ReadonlyArray<MigrationNamespace>;
	/**
	 * The database each test's app runs on, for a suite whose routes need the
	 * consumer's own schema — passed as `InProcessSetupOptions.db`. A function,
	 * read on each `setup_test` call: `describe_db` fills its `get_db` in a
	 * `beforeAll`, after these options are built. Exclusive with
	 * `migration_namespaces` (each `setup_test` refuses both). Only the auth
	 * singleton rows are reset on it, so the suite's `describe_db` must truncate
	 * the auth tables (`auth_integration_truncate_tables`), or the next keeper
	 * bootstrap fails.
	 */
	get_db?: () => Db;
	/**
	 * The surface to use in place of the default, which
	 * `create_test_app_surface_spec` builds from these options. Of
	 * `app_options`, the default reads only `surface_route`, `max_body_size`,
	 * `host_gate` and `origin_carve_outs`: pass a surface of your own when
	 * anything else shapes it (such as `env_schema`, `event_specs`,
	 * `ws_endpoints`, `transform_middleware`).
	 */
	surface_source?: AppSurfaceSpec;
}

/**
 * The consumer's `extra_accounts` plus `NON_ADMIN_KEEPER_ACCOUNT`, unless
 * one of them already takes its username.
 *
 * @throws Error when the entry taking its username lacks `ROLE_KEEPER` or
 *   carries `ROLE_ADMIN` — the keeper ≠ admin probe reading it would pass for
 *   the wrong reason, or fail without naming why
 */
const with_non_admin_keeper = (
	extra_accounts: ReadonlyArray<ExtraAccountSpec> = []
): ReadonlyArray<ExtraAccountSpec> => {
	const { username } = NON_ADMIN_KEEPER_ACCOUNT;
	const own = extra_accounts.find((spec) => spec.username === username);
	if (!own) return [...extra_accounts, NON_ADMIN_KEEPER_ACCOUNT];
	if (!own.roles.includes(ROLE_KEEPER) || own.roles.includes(ROLE_ADMIN)) {
		throw new Error(
			`extra_accounts entry '${username}' replaces NON_ADMIN_KEEPER_ACCOUNT, which the admin ` +
				`suite's keeper ≠ admin probe reads, so it must hold ROLE_KEEPER without ROLE_ADMIN ` +
				`(roles: ${JSON.stringify(own.roles)}) — fix its roles or pick another username`
		);
	}
	return extra_accounts;
};

/**
 * The options bag of an in-process standard suite: `setup_test`,
 * `surface_source` and `capabilities`, the factory inputs suites read at their
 * top level (`session_cookie_name`, `create_route_specs`, `rpc_endpoints`), and
 * the middleware-gate suite's `base_url` (`null`, no socket) and
 * `max_body_bytes` (`app_options.max_body_size`). Pass it as is, or spread it
 * and add the suite's own options (such as `roles`, `skip_routes`,
 * `input_overrides`, `db_factories`).
 * ```ts
 * // Suite-extras-free call: helper output is the entire options bag.
 * describe_round_trip_validation(default_in_process_suite_options({
 *   session_cookie_name,
 *   create_route_specs,
 *   rpc_endpoints: [rpc_endpoint_spec],
 * }));
 *
 * // With suite-specific extras: spread and add.
 * describe_standard_admin_integration_tests({
 *   ...default_in_process_suite_options({
 *     session_cookie_name, create_route_specs, rpc_endpoints,
 *     extra_keeper_roles: [MY_APP_ROLE],
 *   }),
 *   roles,
 * });
 * ```
 *
 * A suite that doesn't read `session_cookie_name` or `rpc_endpoints` takes the
 * spread anyway: TS doesn't check a spread for excess properties. Most read the
 * endpoints from `surface_source`, so one of your own must declare them too.
 *
 * @throws Error when the surface built here gets an `rpc_endpoints` factory that
 *   `resolve_rpc_endpoints_for_setup` refuses
 */
export const default_in_process_suite_options = <const O extends DefaultInProcessSuiteOptions>(
	options: O
): {
	setup_test: SetupTest;
	surface_source: AppSurfaceSpec;
	capabilities: BackendCapabilities;
	session_cookie_name: O['session_cookie_name'];
	create_route_specs: O['create_route_specs'];
	rpc_endpoints: O['rpc_endpoints'];
	base_url: null;
	max_body_bytes: number | undefined;
} => {
	const setup_options: InProcessSetupOptions = {
		session_cookie_name: options.session_cookie_name,
		create_route_specs: options.create_route_specs,
		rpc_endpoints: options.rpc_endpoints,
		bootstrap: options.bootstrap,
		app_options: options.app_options,
		roles: [...new Set([...DEFAULT_TEST_KEEPER_ROLES, ...(options.extra_keeper_roles ?? [])])],
		extra_accounts: with_non_admin_keeper(options.extra_accounts),
		extra_actors: options.extra_actors,
		reject_unknown_audit_metadata_keys: options.reject_unknown_audit_metadata_keys,
		exclude_db_invariants: options.exclude_db_invariants,
		audit_factory: options.audit_factory,
		migration_namespaces: options.migration_namespaces
	};
	const { get_db } = options;
	let setup_test: SetupTest;
	if (get_db) {
		// the per-test setup validates too, but only once a test runs
		validate_db_invariant_exclusions(
			options.exclude_db_invariants,
			'default_in_process_suite_options'
		);
		setup_test = () => default_in_process_setup({ ...setup_options, db: get_db() })();
	} else {
		setup_test = default_in_process_setup(setup_options);
	}
	return {
		setup_test,
		surface_source:
			options.surface_source ??
			create_test_app_surface_spec({
				session_cookie_name: options.session_cookie_name,
				create_route_specs: options.create_route_specs,
				// checked, since the live app calls the factory again per test
				rpc_endpoints:
					options.rpc_endpoints &&
					resolve_rpc_endpoints_for_setup(options.rpc_endpoints, options.session_cookie_name),
				bootstrap: options.bootstrap,
				surface_route: options.app_options?.surface_route,
				max_body_size: options.app_options?.max_body_size,
				host_gate: options.app_options?.host_gate,
				origin_carve_outs: options.app_options?.origin_carve_outs,
				// `create_test_app` always passes a `daemon_token_state`
				daemon_token: true
			}),
		capabilities: in_process_capabilities,
		session_cookie_name: options.session_cookie_name,
		create_route_specs: options.create_route_specs,
		rpc_endpoints: options.rpc_endpoints,
		// in-process: no socket
		base_url: null,
		max_body_bytes: options.app_options?.max_body_size ?? undefined
	};
};
