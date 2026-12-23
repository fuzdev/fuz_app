/**
 * The first half of a server's assembly: `create_app_backend` opens the database, runs
 * the migrations, and builds the `AppDeps` that `create_app_server` serves from.
 *
 * @module
 */

import { Logger } from '@fuzdev/fuz_util/log.ts';

import type { AppDeps } from '../auth/deps.ts';
import { create_audit_emitter, type AuditEmitter } from '../auth/audit_emitter.ts';
import { create_realtime_closer, type RealtimeCloser } from '../actions/connection_closer.ts';
import { create_realtime_notification_sender } from '../actions/notification_sender.ts';
import type { DbType, Db } from '../db/db.ts';
import type { Keyring } from '../auth/keyring.ts';
import type { PasswordHashDeps } from '../auth/password.ts';
import { run_migrations, type MigrationNamespace, type MigrationResult } from '../db/migrate.ts';
import { AUTH_MIGRATION_NS } from '../auth/migrations.ts';
import { create_db, is_pg_database_url } from '../db/create_db.ts';
import { DEFAULT_DB_AUDIT_CHECKOUT_TIMEOUT_MS } from '../db/db_pg.ts';
import { create_request_tracker } from '../http/pending_effects.ts';

/**
 * The initialized backend `create_app_backend` returns: the database and the
 * capabilities over it. Pass it to `create_app_server` to assemble the HTTP server.
 */
export interface AppBackend {
	deps: AppDeps;
	db_type: DbType;
	db_name: string;
	/**
	 * One entry for each namespace that had migrations to run, the auth namespace
	 * included. Empty when the database was up to date.
	 */
	readonly migration_results: ReadonlyArray<MigrationResult>;
	/**
	 * Closes the database. `AppServer.close` calls it last, so a process that serves the
	 * app calls that instead.
	 */
	close: () => Promise<void>;
}

/**
 * Builds the backend's `AuditEmitter`, which becomes `AppDeps.audit`.
 * `create_app_backend` calls it once, after the migrations have run.
 *
 * Build the emitter over the `db` passed in, whose checkouts wait up to
 * `db_audit_checkout_timeout_ms`. An emitter over another `db` writes its pool rows
 * there.
 *
 * ```ts
 * audit_factory: ({db, log}) => create_audit_emitter({
 *   db,
 *   log,
 *   on_audit_event,
 *   audit_log_config,
 * })
 * ```
 */
export type AuditFactory = (params: { db: Db; log: Logger }) => AuditEmitter;

/**
 * The `AuditFactory` for a consumer that needs none of `create_audit_emitter`'s other
 * options, such as `on_audit_event` and `audit_log_config`.
 */
export const default_audit_factory: AuditFactory = ({ db, log }) =>
	create_audit_emitter({ db, log });

export interface CreateAppBackendOptions {
	/** Database URL: `postgres://`, `postgresql://`, `file://`, or `memory://` (`create_db`). */
	database_url: string;
	/** The cookie signing keyring, validated by the caller. */
	keyring: Keyring;
	/** Password hashing implementation. Use `argon2_password_deps` in production. */
	password: PasswordHashDeps;
	/**
	 * The backend's logger, which the server uses too.
	 *
	 * @default new Logger('server')
	 */
	log?: Logger;
	/**
	 * Builds the audit emitter over the backend's database and logger (`AuditFactory`).
	 * Required: pass `default_audit_factory` when there is nothing to configure.
	 */
	audit_factory: AuditFactory;
	/**
	 * The closer to put on `AppDeps.connection_closer`. Omit for a fresh one
	 * — the usual case, since `create_app_server` adds the transports it
	 * mounts. Pass one built up front (`create_realtime_closer()`) when a
	 * transport is constructed before the backend and has to be added to the
	 * same closer the handlers will hold — e.g. an audit stream from
	 * `create_audit_log_sse` whose listener `audit_factory` registers.
	 */
	connection_closer?: RealtimeCloser;
	/**
	 * Migration namespaces to run after the auth namespace, in order.
	 *
	 * An applied entry must keep its name and its position. An entry whose text changed
	 * after a database ran it refuses that database's boot, unless its namespace is
	 * declared `editable`, which logs a warning instead (`docs/migrations.md`
	 * §Schema stability).
	 *
	 * A name in `reserved_migration_namespaces` is refused, unless the entry is the
	 * spine's own namespace object, such as `CELL_MIGRATION_NS` or `FACT_MIGRATION_NS`.
	 */
	migration_namespaces?: ReadonlyArray<MigrationNamespace>;
	/**
	 * Bound on each pool checkout a request makes, in ms: the server env's
	 * `FUZ_DB_CHECKOUT_TIMEOUT_MS`. One bound covers the wait and the connect together
	 * (`db/db_pg.ts`, "Checkout timeout"). `0` removes it. A failed checkout is answered
	 * as `service_unavailable`, a 503 over HTTP.
	 *
	 * Postgres only: PGlite and pglet have no pool, and a value passed with one is
	 * warned of at boot. Twin of the Rust `BaseServerEnv::db_checkout_timeout`.
	 *
	 * @default DEFAULT_DB_CHECKOUT_TIMEOUT_MS
	 */
	db_checkout_timeout_ms?: number;
	/**
	 * Bound on the checkout behind each audit pool write, such as a failure row, in ms:
	 * the server env's `FUZ_DB_AUDIT_CHECKOUT_TIMEOUT_MS`. Outside
	 * `AppServerOptions.await_pending_effects`, no response waits on such a write.
	 * A row whose checkout misses the bound is dropped, and logged. Postgres only, like
	 * `db_checkout_timeout_ms`. Twin of the Rust
	 * `BaseServerEnv::db_audit_checkout_timeout`.
	 *
	 * @default DEFAULT_DB_AUDIT_CHECKOUT_TIMEOUT_MS
	 */
	db_audit_checkout_timeout_ms?: number;
}

/**
 * The one `default_transaction_isolation` the server runs under. Twin of the
 * Rust `REQUIRED_TRANSACTION_ISOLATION`.
 *
 * `Db.transaction` opens with a plain `BEGIN`, so transactions run at the
 * database's default. A read made after a lock, such as the migration chain's read
 * after its advisory lock, has to see what committed during the wait, and only
 * READ COMMITTED takes a fresh snapshot for each statement.
 *
 * `read uncommitted` is refused too, though Postgres runs it as READ COMMITTED,
 * since a Postgres-compatible engine might honor it.
 */
export const REQUIRED_TRANSACTION_ISOLATION = 'read committed';

/**
 * Thrown by `create_app_backend` when the database runs new transactions at a
 * level other than `REQUIRED_TRANSACTION_ISOLATION`. The message says how to
 * change it back. Twin of the Rust `StartupError::TransactionIsolation`.
 */
export class TransactionIsolationError extends Error {
	/** The setting as `current_setting('default_transaction_isolation')` reports it. */
	readonly found: string;

	constructor(found: string) {
		super(
			`Postgres's default_transaction_isolation is ${JSON.stringify(found)}; ` +
				`the server requires ${JSON.stringify(REQUIRED_TRANSACTION_ISOLATION)}. ` +
				`Hint: set default_transaction_isolation back to 'read committed', the Postgres default, ` +
				`wherever it was changed: postgresql.conf, ALTER DATABASE ... SET, or ALTER ROLE ... SET ` +
				`(psql's \\drds lists the database and role settings).`
		);
		this.name = 'TransactionIsolationError';
		this.found = found;
	}
}

/**
 * Refuse a `default_transaction_isolation` setting that is not exactly
 * `REQUIRED_TRANSACTION_ISOLATION`. Twin of the Rust
 * `check_transaction_isolation`.
 *
 * @param value - the setting, as `current_setting` reports it
 * @throws TransactionIsolationError for any other value
 */
export const check_transaction_isolation = (value: string): void => {
	if (value !== REQUIRED_TRANSACTION_ISOLATION) throw new TransactionIsolationError(value);
};

/**
 * Refuse a database whose `default_transaction_isolation` is anything but
 * `REQUIRED_TRANSACTION_ISOLATION`. Twin of the Rust `ensure_read_committed`.
 *
 * It reads the setting on one connection, which answers for the pool: every
 * connection opens with the same server, database, role and startup options. A
 * setting changed while the server runs reaches new connections unchecked until
 * the next restart.
 *
 * @param db - the backend's pool-level `Db`
 * @throws TransactionIsolationError for any other setting
 */
export const ensure_read_committed = async (db: Db): Promise<void> => {
	const row = await db.query_one<{ value: string }>(
		`SELECT current_setting('default_transaction_isolation') AS value`
	);
	check_transaction_isolation(row?.value ?? '');
};

/**
 * Open the database, check its transaction isolation, run the migrations, and
 * bundle the capabilities a server needs. The auth migrations run first, then
 * `migration_namespaces` in order.
 *
 * When a step after the open fails, the database is closed and the original error
 * is rethrown.
 *
 * @throws TransactionIsolationError when the database's `default_transaction_isolation` is not `read committed`, before anything is written
 * @throws MigrationError when `run_migrations` refuses a namespace or can't bring one up to date; `kind` says why. A namespace already migrated stays so.
 * @throws Error when the database can't be opened (`create_db`) or reached
 */
export const create_app_backend = async (options: CreateAppBackendOptions): Promise<AppBackend> => {
	const { database_url, keyring, password, audit_factory } = options;
	const log = options.log ?? new Logger('server');
	const { db, close, db_type, db_name } = await create_db(database_url, {
		checkout_timeout_ms: options.db_checkout_timeout_ms,
		log
	});
	// set but inert: fail loud rather than let an operator believe it applies
	if (
		!is_pg_database_url(database_url) &&
		(options.db_checkout_timeout_ms !== undefined ||
			options.db_audit_checkout_timeout_ms !== undefined)
	) {
		log.warn(
			`${db_type} has no connection pool; FUZ_DB_CHECKOUT_TIMEOUT_MS and FUZ_DB_AUDIT_CHECKOUT_TIMEOUT_MS have no effect`
		);
	}
	// Everything after `create_db` can throw — `ensure_read_committed`,
	// `run_migrations` (its `MigrationError` kinds include the
	// reserved-namespace refusal), `audit_factory`.
	// Without this guard the pool leaks because `close` is only returned
	// on the success path. Cleanup errors are logged and swallowed so the
	// caller sees the original failure, not a teardown-shaped one.
	try {
		await ensure_read_committed(db);
		const migration_results = await run_migrations(
			db,
			[AUTH_MIGRATION_NS, ...(options.migration_namespaces ?? [])],
			{ log }
		);
		const audit = audit_factory({
			db: db.with_checkout_timeout(
				options.db_audit_checkout_timeout_ms ?? DEFAULT_DB_AUDIT_CHECKOUT_TIMEOUT_MS
			),
			log
		});
		return {
			db_type,
			db_name,
			migration_results,
			close,
			deps: {
				keyring,
				password,
				db,
				log,
				audit,
				connection_closer: options.connection_closer ?? create_realtime_closer(),
				notification_sender: create_realtime_notification_sender(),
				request_tracker: create_request_tracker()
			}
		};
	} catch (err) {
		try {
			await close();
		} catch (close_err) {
			log.error('create_app_backend: failed to close db after init error:', close_err);
		}
		throw err;
	}
};
