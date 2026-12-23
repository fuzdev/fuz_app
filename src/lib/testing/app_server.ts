import './assert_dev_env.ts';

/**
 * Bootstrapped app server factory for integration tests.
 *
 * `create_test_app_server` makes an `AppBackend` with a bootstrapped keeper account,
 * its API token, and its signed session cookie. By default it creates the database,
 * on pglet-wasm a fork of a migrated base (`create_default_db_factory`), and
 * `cleanup` closes it. Pass `db` to use an existing database on any driver.
 *
 * Keep its import graph free of vitest, since a spawned test binary imports it
 * outside a vitest run. The vitest-bound database helpers live in
 * `testing/describe_db.ts` for that reason, and the assembled Hono app
 * (`create_test_app`) in `testing/test_app.ts`.
 *
 * @module
 */

import { object } from '@fuzdev/fuz_schema/schema.ts';
import { Logger } from '@fuzdev/fuz_util/log.ts';
import { assert_username_not_email_shaped, type Uuid } from '../primitive_schemas.ts';

import { DEFAULT_TEST_PASSWORD } from './test_credentials.ts';
import { close_after_error } from './close_after_error.ts';
import { ROLE_ADMIN, ROLE_KEEPER } from '../auth/role_schema.ts';
import { create_keyring, type Keyring } from '../auth/keyring.ts';
import { generate_api_token } from '../auth/api_token.ts';
import type { Db, DbType } from '../db/db.ts';
import type { PasswordHashDeps } from '../auth/password.ts';
import { query_create_account_with_actor } from '../auth/account_queries.ts';
import { query_create_role_grant } from '../auth/role_grant_queries.ts';
import {
	generate_session_token,
	hash_session_token,
	query_create_session
} from '../auth/session_queries.ts';
import { create_test_session_row } from './db_entities.ts';
import { query_create_api_token } from '../auth/api_token_queries.ts';
import { create_session_cookie_value } from '../auth/session_cookie.ts';
import { run_migrations, type MigrationNamespace } from '../db/migrate.ts';
import type { AuditEmitter } from '../auth/audit_emitter.ts';
import { AUTH_MIGRATION_NS } from '../auth/migrations.ts';
import { create_realtime_closer } from '../actions/connection_closer.ts';
import { create_realtime_notification_sender } from '../actions/notification_sender.ts';
import {
	default_audit_factory,
	type AppBackend,
	type AuditFactory
} from '../server/app_backend.ts';
import type { AppServerOptions } from '../server/app_server.ts';
import { create_default_db_factory, reset_auth_singletons, type DbFactory } from './db.ts';
import { token_scope_full, type TokenScope } from '../auth/token_scope.ts';
import { format_allowed_origins_error, parse_allowed_origins } from '../http/origin.ts';
import { TEST_ORIGIN } from './test_origin.ts';
import { create_request_tracker } from '../http/pending_effects.ts';

/**
 * A password stub with no Argon2 cost. A hash is `stub_hash_<password>` and
 * verifies by equality, so login and password changes work with it.
 */
export const stub_password_deps: PasswordHashDeps = {
	hash_password: async (p) => `stub_hash_${p}`,
	verify_password: async (p, h) => h === `stub_hash_${p}`,
	verify_dummy: async () => false
};

/**
 * The test keeper's roles when none are given: keeper and admin, what a
 * production bootstrap (`bootstrap_account`) grants, so a test database starts
 * in a state production reaches. The Rust `_testing_reset`
 * (`fuz_testing/src/testing_reset.rs`) hardcodes the same two.
 */
export const DEFAULT_TEST_KEEPER_ROLES: ReadonlyArray<string> = [ROLE_KEEPER, ROLE_ADMIN];

/** The cookie secret every test backend here signs with, a fixed and public value. */
export const TEST_COOKIE_SECRET = 'a'.repeat(64);

/**
 * The auth-only `init_schema` (`AUTH_MIGRATION_NS`) the shipped suites and
 * `create_test_app_server`'s fallback pass to `create_default_db_factory`.
 * One module-level function, so on pglet-wasm they share one migrated base.
 */
export const init_test_auth_schema = async (db: Db): Promise<void> => {
	await run_migrations(db, [AUTH_MIGRATION_NS]);
};

/**
 * The factory `create_test_app_server` uses without `db` or extra namespaces. It is
 * built at import, so `set_default_db_factory` has to run before this module loads.
 */
const fallback_db_factory = create_default_db_factory(init_test_auth_schema);

/**
 * The default factories that migrate extra namespaces, one for each distinct list of them. A
 * list is matched by the namespace objects and their order, not their names: two namespaces
 * may share a name and hold different migrations.
 */
const fallback_factories_by_namespaces: Array<{
	namespaces: ReadonlyArray<MigrationNamespace>;
	factory: DbFactory;
}> = [];

/**
 * Resolve the no-`db` default factory for the requested extra migration
 * namespaces. Empty / omitted → the shared auth-only `fallback_db_factory`;
 * otherwise a memoized factory whose `init_schema` runs
 * `[AUTH_MIGRATION_NS, ...migration_namespaces]`.
 */
const resolve_fallback_factory = (
	migration_namespaces?: ReadonlyArray<MigrationNamespace>
): DbFactory => {
	if (!migration_namespaces || migration_namespaces.length === 0) {
		return fallback_db_factory;
	}
	const existing = fallback_factories_by_namespaces.find(
		({ namespaces }) =>
			namespaces.length === migration_namespaces.length &&
			namespaces.every((ns, i) => ns === migration_namespaces[i])
	);
	if (existing) return existing.factory;
	// copied, so a caller's later change to its array can't change what the factory migrates
	const namespaces = [...migration_namespaces];
	const factory = create_default_db_factory(async (db) => {
		await run_migrations(db, [AUTH_MIGRATION_NS, ...namespaces]);
	});
	fallback_factories_by_namespaces.push({ namespaces, factory });
	return factory;
};

/** Options for `bootstrap_test_keeper` and `create_test_account_with_credentials`. */
export interface CreateTestAccountWithCredentialsOptions {
	db: Db;
	keyring: Keyring;
	password: PasswordHashDeps;
	/** @default 'keeper' */
	username?: string;
	/** @default DEFAULT_TEST_PASSWORD */
	password_value?: string;
	/**
	 * Roles to grant. Omitted, `bootstrap_test_keeper` grants
	 * `DEFAULT_TEST_KEEPER_ROLES` and `create_test_account_with_credentials` none.
	 */
	roles?: Array<string>;
	/** Optional email stored on the account row — exercises the username-or-email login lookup. */
	email?: string;
	/**
	 * The scope the account's API token is minted with, such as
	 * `token_scope_methods([...])` for a narrowed one.
	 *
	 * @default token_scope_full()
	 */
	api_token_scope?: TokenScope;
}

/** An account `create_test_account_with_credentials` inserted, and its credentials. */
export interface TestAccountCredentials {
	account: { id: Uuid; username: string };
	actor: { id: Uuid };
	/** Raw API token for Bearer auth. */
	api_token: string;
	/** The API token's row id (`api_token.id`), for a test that reads or revokes it. */
	api_token_id: string;
	/** Signed session cookie value for cookie auth. */
	session_cookie: string;
}

/**
 * Creates an account with an actor, its roles, an API token, and a session with
 * its signed cookie. For accounts beside the keeper: it leaves `bootstrap_lock`
 * alone, which `bootstrap_test_keeper` flips.
 *
 * The username is stored lowercased, as every production creation path stores
 * it, so the returned `account.username` may differ from `options.username`.
 *
 * @throws Error when the username holds `@` (`assert_username_not_email_shaped`)
 * @mutates `options.db` - inserts rows into `account`, `actor`, `role_grant`
 *   (one per role), `api_token`, and `auth_session`
 */
export const create_test_account_with_credentials = async (
	options: CreateTestAccountWithCredentialsOptions
): Promise<TestAccountCredentials> => {
	const {
		db,
		keyring,
		password,
		username = 'keeper',
		password_value = DEFAULT_TEST_PASSWORD,
		roles = [],
		email,
		api_token_scope = token_scope_full()
	} = options;

	assert_username_not_email_shaped(username);
	const deps = { db };
	const password_hash = await password.hash_password(password_value);
	// lowercase, as `Username` stores every name production creates, and as the
	// `account_username_lowercase` CHECK requires
	const { account, actor } = await query_create_account_with_actor(deps, {
		username: username.toLowerCase(),
		password_hash,
		...(email !== undefined && { email })
	});

	// Grant roles
	for (const role of roles) {
		await query_create_role_grant(deps, { actor_id: actor.id, role, granted_by: null });
	}

	// Create API token (account-scoped — acting actor is per-request)
	const { token: api_token, id: token_id, token_hash } = generate_api_token();
	await query_create_api_token(deps, token_id, account.id, 'test-cli', token_hash, api_token_scope);

	// Create session (account-scoped — acting actor is per-request), through the
	// production insert: the full lifetime on the database clock
	const session_token = generate_session_token();
	await query_create_session({ db }, hash_session_token(session_token), account.id);
	const session_cookie = await create_session_cookie_value(keyring, session_token);

	return {
		account: { id: account.id, username: account.username },
		actor: { id: actor.id },
		api_token,
		api_token_id: token_id,
		session_cookie
	};
};

export interface MintTestSessionOptions {
	db: Db;
	keyring: Keyring;
	/** Account the minted session belongs to. */
	account_id: string;
	/**
	 * Seconds from the database's `NOW()` to the row's `expires_at`. Negative for a
	 * session already expired.
	 */
	expires_in_seconds: number;
}

/**
 * Inserts a session of any lifetime for an existing account, and returns its
 * signed cookie value and its row id (the token's hash).
 *
 * The cookie itself doesn't expire with the row: with a negative
 * `expires_in_seconds` it passes `parse_session_from_cookies`, and
 * `query_session_get_valid` refuses the row.
 *
 * @mutates `options.db` - inserts one `auth_session` row
 */
export const mint_test_session = async (
	options: MintTestSessionOptions
): Promise<{ session_cookie: string; session_hash: string }> => {
	const { db, keyring, account_id, expires_in_seconds } = options;
	const session_token = generate_session_token();
	const session_hash = hash_session_token(session_token);
	await create_test_session_row(db, session_hash, account_id, expires_in_seconds);
	const session_cookie = await create_session_cookie_value(keyring, session_token);
	return { session_cookie, session_hash };
};

/**
 * Creates the test keeper with `create_test_account_with_credentials` and flips
 * `bootstrap_lock`, as a real bootstrap does.
 *
 * Unlike a real bootstrap, it doesn't refuse a database already bootstrapped: a call
 * with another username adds a second keeper. It reads and burns no token, writes no
 * audit row, and sets no keeper on a daemon token state.
 *
 * @throws Error when the username holds `@`
 * @mutates `options.db` - inserts the account's rows, and sets
 *   `bootstrap_lock.bootstrapped`
 */
export const bootstrap_test_keeper = async (
	options: CreateTestAccountWithCredentialsOptions
): Promise<TestAccountCredentials> => {
	const result = await create_test_account_with_credentials({
		...options,
		roles: options.roles ?? [...DEFAULT_TEST_KEEPER_ROLES]
	});
	await options.db.query(
		'UPDATE bootstrap_lock SET bootstrapped = true WHERE id = 1 AND bootstrapped = false'
	);
	return result;
};

/** An `AppBackend` with a bootstrapped account, API token, and session cookie. */
export interface TestAppServer extends AppBackend {
	account: { id: Uuid; username: string };
	actor: { id: Uuid };
	/** Raw API token for Bearer auth. */
	api_token: string;
	/** The API token's row id (`api_token.id`). */
	api_token_id: string;
	/** Signed session cookie value for cookie auth. */
	session_cookie: string;
	/** Keyring used for cookie signing — exposed for forging expired/tampered cookies in tests. */
	keyring: Keyring;
	/** Closes the database it created. A no-op for a supplied `db`. */
	cleanup: () => Promise<void>;
}

export interface TestAppServerOptions {
	/**
	 * A database to use in place of a created one, with the auth schema migrated.
	 * The caller closes it, and empties its account tables between tests: an
	 * account left with the keeper's username fails the bootstrap.
	 */
	db?: Db;
	/**
	 * The driver the backend reports for a supplied `db`. Ignored without one.
	 *
	 * @default 'pglet-memory'
	 */
	db_type?: DbType;
	/**
	 * Migration namespaces to run after the auth one in the created database, for a
	 * backend that needs tables beyond auth. A non-empty list beside `db` throws,
	 * since the caller migrates a database it supplies.
	 *
	 * Pass the same namespace objects on each call: the migrated base is reused by
	 * identity, so a new object migrates another.
	 */
	migration_namespaces?: ReadonlyArray<MigrationNamespace>;
	/**
	 * Password implementation. Pass `argon2_password_deps` for a test of the real
	 * hashing.
	 *
	 * @default stub_password_deps
	 */
	password?: PasswordHashDeps;
	/** @default 'keeper' */
	username?: string;
	/** @default DEFAULT_TEST_PASSWORD */
	password_value?: string;
	/**
	 * Roles to grant the bootstrapped keeper. Roles without `ROLE_ADMIN` leave no
	 * live admin, which breaks the `bootstrapped_without_live_admin` database
	 * invariant.
	 *
	 * @default DEFAULT_TEST_KEEPER_ROLES
	 */
	roles?: Array<string>;
	/**
	 * Builds the backend's `AuditEmitter`. Pass one to give `create_audit_emitter`
	 * an `on_audit_event`, an `audit_log_config` or an `emit_decorator`.
	 *
	 * @default default_audit_factory
	 */
	audit_factory?: AuditFactory;
}

const test_log = new Logger('test', { level: 'off' });

interface BuildTestBackendOptions {
	db?: Db;
	db_type?: DbType;
	password?: PasswordHashDeps;
	audit_factory?: AuditFactory;
	migration_namespaces?: ReadonlyArray<MigrationNamespace>;
}

/**
 * Assembles the backend of `create_test_app_server`, with no account yet, and the
 * keyring that signs its session cookies.
 */
const _build_test_backend = async (
	options: BuildTestBackendOptions
): Promise<{ backend: AppBackend; keyring: Keyring }> => {
	const {
		db: existing_db,
		db_type = 'pglet-memory',
		password = stub_password_deps,
		audit_factory = default_audit_factory,
		migration_namespaces
	} = options;

	if (existing_db && migration_namespaces && migration_namespaces.length > 0) {
		throw new Error(
			'test app setup: pass either `db` (caller owns migrations) or `migration_namespaces` ' +
				'(harness migrates), not both'
		);
	}

	const keyring_result = create_keyring(TEST_COOKIE_SECRET);
	if (!keyring_result.ok) {
		throw new Error(`Test keyring failed: ${keyring_result.errors.join(', ')}`);
	}

	let db: Db;
	let db_name: string;
	let close_db: () => Promise<void>;
	if (existing_db) {
		// so a prior test's `open_signup` doesn't leak; `bootstrap_test_keeper` sets
		// the lock again
		await reset_auth_singletons(existing_db);
		db = existing_db;
		db_name = 'test';
		// the caller owns a supplied database
		close_db = async () => {};
	} else {
		const factory = resolve_fallback_factory(migration_namespaces);
		const created = await factory.create();
		db = created;
		db_name = '(memory)';
		close_db = () => factory.close(created);
	}
	let audit: AuditEmitter;
	try {
		audit = audit_factory({ db, log: test_log });
	} catch (error) {
		return close_after_error(close_db, error);
	}
	const backend: AppBackend = {
		// a created database names pglet even where `set_default_db_factory` installed
		// another driver: the field is reported, not dispatched on
		db_type: existing_db ? db_type : 'pglet-memory',
		db_name,
		// nothing left to run: the caller or the factory's `init_schema` migrated
		migration_results: [],
		close: close_db,
		deps: {
			keyring: keyring_result.keyring,
			password,
			db,
			log: test_log,
			audit,
			connection_closer: create_realtime_closer(),
			notification_sender: create_realtime_notification_sender(),
			request_tracker: create_request_tracker()
		}
	};
	return { backend, keyring: keyring_result.keyring };
};

/**
 * Creates an app backend, on a fresh database or `options.db`, with a keeper
 * bootstrapped on it (`bootstrap_test_keeper`). It mounts no routes: for the
 * assembled Hono app call `create_test_app`.
 *
 * Call `cleanup` when done. When this throws, a database it created is already
 * closed.
 *
 * @throws Error when `db` comes with a non-empty `migration_namespaces`, or when
 *   `audit_factory` or the keeper bootstrap fails
 * @mutates `options.db` - resets the `app_settings` and `bootstrap_lock` rows
 *   (`reset_auth_singletons`), then inserts the keeper's rows and sets the lock
 */
export const create_test_app_server = async (
	options: TestAppServerOptions
): Promise<TestAppServer> => {
	const {
		password = stub_password_deps,
		username = 'keeper',
		password_value = DEFAULT_TEST_PASSWORD,
		roles
	} = options;

	const { backend, keyring } = await _build_test_backend(options);

	let bootstrapped: Awaited<ReturnType<typeof bootstrap_test_keeper>>;
	try {
		bootstrapped = await bootstrap_test_keeper({
			db: backend.deps.db,
			keyring,
			password,
			username,
			password_value,
			roles
		});
	} catch (error) {
		return close_after_error(backend.close, error);
	}

	return {
		...backend,
		...bootstrapped,
		keyring,
		cleanup: () => backend.close()
	};
};

/**
 * The loopback `create_app_server` options an in-process test server takes:
 * the `TEST_ORIGIN` origin allowed (an exact list, parsed by
 * `parse_allowed_origins` as `create_app_server` requires), the loopback
 * proxy trusted (so `X-Forwarded-For` sets the client IP), and an empty env
 * schema. A fresh object per call — spread it ahead of the options a test
 * varies.
 */
export const create_loopback_app_server_options = (): Pick<
	AppServerOptions,
	'allowed_origins' | 'proxy' | 'env_schema'
> => {
	const parsed = parse_allowed_origins(TEST_ORIGIN);
	if (!parsed.ok) {
		throw new Error(
			`create_loopback_app_server_options: ${parsed.errors.map(format_allowed_origins_error).join('; ')}`
		);
	}
	return {
		allowed_origins: parsed.origins,
		proxy: { trusted_proxies: ['127.0.0.1'], get_connection_ip: () => '127.0.0.1' },
		env_schema: object({})
	};
};
