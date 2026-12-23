/**
 * PostgreSQL driver adapter for `Db`.
 *
 * Provides `create_pg_pool()` to build the pool with a bounded checkout, and
 * `create_pg_db()` to construct a `Db` backed by it.
 *
 * ## Checkout timeout
 *
 * Every checkout from a `create_pg_pool` pool — the wait for a free client,
 * or a new client's connect — gives up after `checkout_timeout_ms`
 * (`connectionTimeoutMillis`; default `DEFAULT_DB_CHECKOUT_TIMEOUT_MS`, 5 s)
 * and throws a `DbCheckoutError` (`db/db_checkout_error.ts`), which every
 * request surface answers with a 503. A query that fails on a client already
 * checked out throws the driver's error (a 500, but for a timed-out statement). Per-statement
 * `pool.query` and each transaction's `pool.connect()` both check out through
 * the pool's `connect`, so both are bounded. The wait and the connect are
 * bounded one by one, so a checkout that waits and is then handed a slot to
 * connect in can take about twice the bound. `Db.with_checkout_timeout` gives
 * a caller its own bound on the same pool — the audit emitter's pool writes
 * wait `DEFAULT_DB_AUDIT_CHECKOUT_TIMEOUT_MS` (30 s), so a pool saturated
 * enough to shed requests does not also drop the failure rows recording them.
 * A failure row is a fire-and-forget pool write (`auth/audit_emitter.ts`), so no
 * request waits on that bound outside `await_pending_effects`. Twin of the Rust
 * `fuz_db::create_pool` / `PoolOptions`.
 *
 * ## Session timeouts
 *
 * Every connection a `create_pg_pool` pool opens sets its `session_timeouts` at
 * startup: a statement that runs too long or waits too long for a lock fails
 * (`57014`, `55P03`), and a transaction left idle too long is ended by the
 * server, which closes its connection. They are set at startup rather than with
 * a `SET`, so they are what a `RESET` returns to, and here rather than on the
 * role, so `psql` and `pg_dump` run unbounded; a CLI over a pool is bounded
 * as a server is. A pooler that refuses unknown startup parameters (PgBouncer's
 * default) refuses the connection. A request surface answers the first two with a
 * 503 (`is_db_unavailable_error`); an idle transaction's end reaches the caller
 * as a closed connection (or its `25P03`, when the process was too busy to hear
 * the close first), a 500. The migration runner exempts
 * its transactions (`db/migrate.ts`). A URL that sets one is refused, since pg
 * lets a URL's parameter override the code's, and so is one that sets `options`,
 * whose own timeouts these would override. Twin of the Rust
 * `fuz_db::SessionTimeouts`.
 *
 * Statically imports only `pg` types; the `pg` runtime is dynamically
 * imported where needed — by callers (e.g., `create_db`) that construct the
 * `Pool`, and by `register_pg_type_parsers` to reach `pg.types`. pglite-only
 * consumers never reach either path, so `pg` stays an optional peer dep.
 *
 * @module
 */

import type { Pool, PoolClient, PoolConfig } from 'pg';
import type { Logger } from '@fuzdev/fuz_util/log.ts';
import { to_error_message } from '@fuzdev/fuz_util/error.ts';

import {
	Db,
	no_nested_transaction,
	to_transaction_callback_error,
	TransactionCommitError,
	type DbDriverResult,
	type PreparedSql
} from './db.ts';
import { DbCheckoutError } from './db_checkout_error.ts';

/** Default bound on one request's pool checkout — Rust `fuz_db::DEFAULT_CHECKOUT_TIMEOUT`. */
export const DEFAULT_DB_CHECKOUT_TIMEOUT_MS = 5_000;

/**
 * Default bound on the checkout behind one audit pool write — Rust
 * `fuz_db::DEFAULT_AUDIT_CHECKOUT_TIMEOUT`.
 */
export const DEFAULT_DB_AUDIT_CHECKOUT_TIMEOUT_MS = 30_000;

/** The largest checkout bound either env var admits (10 minutes) — Rust `DB_CHECKOUT_TIMEOUT_MAX_MS`. */
export const DB_CHECKOUT_TIMEOUT_MAX_MS = 600_000;

/** The bounds Postgres holds a pooled session to (module doc, "Session timeouts"), in ms. */
export interface DbSessionTimeouts {
	/** `statement_timeout`: the longest one statement runs, lock waits included. */
	statement_ms: number;
	/** `lock_timeout`: the longest one lock wait. */
	lock_ms: number;
	/**
	 * `idle_in_transaction_session_timeout`: the longest a transaction waits for
	 * its client's next statement.
	 */
	idle_in_transaction_ms: number;
}

/** Default `DbSessionTimeouts` — Rust `fuz_db::DEFAULT_SESSION_TIMEOUTS`. */
export const DEFAULT_DB_SESSION_TIMEOUTS: Readonly<DbSessionTimeouts> = Object.freeze({
	statement_ms: 30_000,
	lock_ms: 10_000,
	idle_in_transaction_ms: 30_000
});

/**
 * The startup parameters a URL may not set: the pool's session timeouts, and
 * `options`, which can carry them.
 */
const POOL_STARTUP_PARAMS: ReadonlyArray<string> = [
	'options',
	'statement_timeout',
	'lock_timeout',
	'idle_in_transaction_session_timeout'
];

/** A Postgres timeout setting: at least 1 ms, since 0 turns the timeout off. */
const to_timeout_setting = (ms: number): number => Math.max(1, Math.ceil(ms));

/**
 * Refuse a URL that sets one of `POOL_STARTUP_PARAMS`. The message names
 * the parameter and nothing else of the URL, which may hold a password.
 */
const refuse_pool_startup_params = (connection_string: string): void => {
	// pg parses the URL with the WHATWG parser, which drops tabs and newlines
	const query = /\?([^#]*)/.exec(connection_string.replace(/[\t\n\r]/g, ''))?.[1] ?? '';
	const params = new URLSearchParams(query);
	const refused = POOL_STARTUP_PARAMS.find((name) => params.has(name));
	if (refused !== undefined) {
		throw new Error(`database URL parameter ${refused} is refused: the pool sets it`);
	}
};

/**
 * A `pg.Pool` from `create_pg_pool`: a failed checkout throws `DbCheckoutError`,
 * and `query_with_checkout_timeout` runs one statement under its own bound.
 */
export interface DbCheckoutPool extends Pool {
	/**
	 * `pool.query` with the checkout bounded by `timeout_ms` in place of the
	 * pool's own; a `PreparedSql` runs as its named statement.
	 */
	query_with_checkout_timeout: <T>(
		timeout_ms: number,
		text: string | PreparedSql,
		values?: Array<unknown>
	) => Promise<{ rows: Array<T> }>;
	/**
	 * `CreatePgPoolOptions.log`, where the pool and its transactions report a
	 * lost connection and a failed `ROLLBACK`. Not `log`: pg-pool's own debug
	 * hook has that name.
	 */
	readonly connection_log?: Pick<Logger, 'warn'>;
}

/** Options for `create_pg_pool`. */
export interface CreatePgPoolOptions {
	/** The `postgres://` URL. */
	connection_string: string;
	/** Bound on every checkout, in ms — `DEFAULT_DB_CHECKOUT_TIMEOUT_MS` in production. */
	checkout_timeout_ms: number;
	/** The session bounds (module doc) — `DEFAULT_DB_SESSION_TIMEOUTS` when omitted. */
	session_timeouts?: DbSessionTimeouts;
	/**
	 * Where a lost connection — an idle client's, or a transaction's client's —
	 * and a failed `ROLLBACK` are reported, at `warn`; unreported when omitted.
	 */
	log?: Pick<Logger, 'warn'>;
}

/**
 * Build a `pg.Pool` whose every checkout is bounded by
 * `options.checkout_timeout_ms` and throws `DbCheckoutError` when it fails
 * (module doc, "Checkout timeout").
 *
 * The pool wraps every error of its `connect` — the wait timing out, a new
 * client's connect timing out or failing, a closed pool — and nothing a query
 * on a checked-out client throws. `pool.query` checks out through the same
 * `connect` (pg-pool's `query` calls `this.connect`), so per-statement queries
 * keep pg-pool's own error-listener handling.
 *
 * `query_with_checkout_timeout` lends one statement its own bound by setting
 * `options.connectionTimeoutMillis` for the synchronous span of `query` →
 * `connect`: pg-pool reads it there, to arm the queue wait's timer or a new
 * client's connect timer, and nowhere later on that checkout's path but one —
 * a waiter that a freed slot later hands a brand-new client connects under the
 * pool's own bound. Pinned against the installed pg-pool by
 * `src/test/db/db_pg.db.test.ts`.
 *
 * The pool listens for `error`, which pg-pool emits when an idle client loses
 * its connection (Postgres restarted, the backend terminated): unheard, Node
 * would throw it and end the process. pg-pool has already dropped the client,
 * so the next checkout connects a fresh one — and fails on its own if Postgres
 * is still down. The error goes to `options.log` at `warn`.
 *
 * @param pg - the `pg` module (dynamically imported by the caller)
 * @param options - the URL, the checkout bound, and where connection loss is reported
 * @returns the pool
 * @throws Error when the URL sets one of the session timeouts or `options`
 */
export const create_pg_pool = (
	pg: { Pool: typeof Pool },
	options: CreatePgPoolOptions
): DbCheckoutPool => {
	refuse_pool_startup_params(options.connection_string);
	const session_timeouts = options.session_timeouts ?? DEFAULT_DB_SESSION_TIMEOUTS;
	const config: PoolConfig = {
		connectionString: options.connection_string,
		connectionTimeoutMillis: options.checkout_timeout_ms,
		statement_timeout: to_timeout_setting(session_timeouts.statement_ms),
		lock_timeout: to_timeout_setting(session_timeouts.lock_ms),
		idle_in_transaction_session_timeout: to_timeout_setting(session_timeouts.idle_in_transaction_ms)
	};
	const to_checkout_error = (err: unknown): DbCheckoutError => new DbCheckoutError({ cause: err });
	class CheckoutPool extends pg.Pool implements DbCheckoutPool {
		// both forms: pg-pool's `query` passes a callback, a transaction awaits
		override connect(): Promise<PoolClient>;
		override connect(
			callback: (
				err: Error | undefined,
				client: PoolClient | undefined,
				done: (release?: any) => void
			) => void
		): void;
		override connect(
			callback?: (
				err: Error | undefined,
				client: PoolClient | undefined,
				done: (release?: any) => void
			) => void
		): Promise<PoolClient> | void {
			if (callback) {
				super.connect((err, client, done) => {
					callback(err ? to_checkout_error(err) : undefined, client, done);
				});
				return;
			}
			return super.connect().catch((err: unknown) => {
				throw to_checkout_error(err);
			});
		}

		readonly connection_log = options.log;

		query_with_checkout_timeout = <T>(
			timeout_ms: number,
			text: string | PreparedSql,
			values?: Array<unknown>
		): Promise<{ rows: Array<T> }> => {
			const previous = this.options.connectionTimeoutMillis;
			this.options.connectionTimeoutMillis = timeout_ms;
			try {
				const result: Promise<unknown> =
					typeof text === 'string'
						? this.query(text, values)
						: this.query(to_named_query(text, values));
				return result as Promise<{ rows: Array<T> }>;
			} finally {
				this.options.connectionTimeoutMillis = previous;
			}
		};
	}
	const pool = new CheckoutPool(config);
	pool.on('error', (err) => {
		options.log?.warn('database client lost its connection while idle:', to_error_message(err));
	});
	return pool;
};

/** A `PreparedSql` as node-pg's named query, which pg prepares once per connection. */
const to_named_query = (
	sql: PreparedSql,
	values: Array<unknown> | undefined
): { name: string; text: string; values?: Array<unknown> } => ({
	name: sql.name,
	text: sql.text,
	values
});

/** Run a `PreparedSql` by name on a pool or a checked-out client. */
const query_named = <T>(
	target: Pick<Pool | PoolClient, 'query'>,
	sql: PreparedSql,
	values?: Array<unknown>
): Promise<{ rows: Array<T> }> => {
	const result: Promise<unknown> = target.query(to_named_query(sql, values));
	return result as Promise<{ rows: Array<T> }>;
};

/**
 * Register the shared pg type-parser overrides on the module-global `pg.types`.
 *
 * Dynamically imports the `pg` runtime (so pglite-only consumers, who never
 * call this, don't need `pg` installed) and coerces int8 (`BIGINT`, OID 20)
 * to a JS number. pg defaults to returning
 * int8 as a string to avoid 2^53 precision loss; our int8 columns today
 * (`audit_log.seq`, `fact.size`) stay well under that
 * bound, and reading as a number keeps the wire shape uniform with PGlite —
 * which returns int8 as a number — so `AuditLogEvent.seq` and friends
 * validate identically across both drivers.
 *
 * Both `create_db` (production) and the test pg factory (`testing/db.ts`)
 * register through this single site so test and prod read the same shape; a
 * divergence here is exactly the test/prod write-semantics gap the parser
 * exists to close.
 *
 * CAVEAT: `setTypeParser` mutates `pg.types` globally — every `pg.Pool` in
 * the process inherits the coercion, including pools the consumer constructs
 * against unrelated databases. Any future int8 column that could legitimately
 * exceed 2^53 (byte offsets, counters) will silently round; if one lands,
 * localize via a per-pool `types` override instead of widening this global.
 *
 * @mutates `pg.types` - registers the int8 parser on the global pg type registry
 */
export const register_pg_type_parsers = async (): Promise<void> => {
	const { types } = await import('pg');
	types.setTypeParser(types.builtins.INT8, (val) => Number(val));
};

/**
 * Create a transaction implementation for a `pg.Pool`.
 *
 * Acquires a dedicated client from the pool for each transaction,
 * ensuring `BEGIN` / `COMMIT` / `ROLLBACK` all hit the same connection.
 * Releases the client in `finally` regardless of outcome.
 *
 * A failed `ROLLBACK` never replaces the error that caused it: when the
 * connection dies mid-transaction the `ROLLBACK` rejects too, and the caller
 * still gets the original error (a `MigrationError`, a route's own). The
 * client goes back released as broken, so the pool destroys it rather than
 * reuse it; the server discards a transaction whose connection closed. The
 * client is listened to for `error` while the transaction holds it, so a lost
 * connection fails the transaction rather than the process. Both the failed
 * `ROLLBACK` and the heard `error` go to the pool's `connection_log` at `warn`
 * (the Rust spine warns on both).
 *
 * A `COMMIT` that rejects, refused or never answered, throws a
 * `TransactionCommitError`, the driver's error its `cause`. A `COMMIT`
 * PostgreSQL answers with `ROLLBACK` throws a plain error: a statement in the
 * transaction failed and its error was swallowed (an un-awaited promise, a
 * `catch` that never rethrew), so nothing committed, for certain. Without that
 * check the caller would read the rolled-back transaction as a success. A
 * handler that answers normally from a failed statement runs it under a
 * savepoint and rolls back to it (`http/db_routes.ts`'s row delete does). A
 * throw from `fn` is rethrown as it was (`to_transaction_callback_error`).
 */
const create_pg_transaction =
	(pool: DbCheckoutPool) =>
	async <T>(fn: (tx_db: Db) => Promise<T>): Promise<T> => {
		const client = await pool.connect();
		let broken = false;
		// pg emits a lost connection's `error` on the client, and pg-pool stops
		// listening while it is checked out: unheard, Node throws it. The
		// statement in flight rejects on its own; this marks the client.
		const on_client_error = (err: Error): void => {
			broken = true;
			pool.connection_log?.warn('database connection error:', to_error_message(err));
		};
		client.on('error', on_client_error);
		try {
			await client.query('BEGIN');
			const tx_db = new Db({
				client,
				transaction: no_nested_transaction,
				query_prepared: <T>(sql: PreparedSql, values?: Array<unknown>) =>
					query_named<T>(client, sql, values)
			});
			let result: T;
			try {
				result = await fn(tx_db);
			} catch (err) {
				throw to_transaction_callback_error(err);
			}
			let commit;
			try {
				commit = await client.query('COMMIT');
			} catch (err) {
				throw new TransactionCommitError({ cause: err });
			}
			if (commit.command === 'ROLLBACK') {
				// a swallowed statement error: certainly not committed, so not the
				// commit step's failure
				throw new Error('transaction aborted before COMMIT: PostgreSQL rolled it back');
			}
			return result;
		} catch (err) {
			try {
				await client.query('ROLLBACK');
			} catch (rollback_err) {
				// the connection is gone: the server already discarded the
				// transaction, and `err` is what the caller needs
				broken = true;
				pool.connection_log?.warn(
					'database transaction rollback failed:',
					to_error_message(rollback_err)
				);
			}
			throw err;
		} finally {
			// no await between the two: `release` puts pg-pool's own listener back
			client.removeListener('error', on_client_error);
			client.release(broken);
		}
	};

/**
 * Create a `Db` backed by a `create_pg_pool` pool.
 *
 * Owns the transaction implementation, acquiring a dedicated pool client
 * per transaction. `db.with_checkout_timeout(ms)` returns a `Db` over the
 * same pool whose statements check out under `ms` instead (its transactions
 * keep the pool's own bound).
 *
 * @param pool - a pool from `create_pg_pool`
 * @returns the `Db` instance and a `close` callback bound to `pool.end()`
 */
export const create_pg_db = (pool: DbCheckoutPool): DbDriverResult => {
	const transaction = create_pg_transaction(pool);
	const with_checkout_timeout = (timeout_ms: number): Db =>
		new Db({
			client: {
				query: <T>(text: string, values?: Array<unknown>) =>
					pool.query_with_checkout_timeout<T>(timeout_ms, text, values)
			},
			transaction,
			query_prepared: <T>(sql: PreparedSql, values?: Array<unknown>) =>
				pool.query_with_checkout_timeout<T>(timeout_ms, sql, values),
			with_checkout_timeout
		});
	return {
		db: new Db({
			client: pool,
			transaction,
			query_prepared: <T>(sql: PreparedSql, values?: Array<unknown>) =>
				query_named<T>(pool, sql, values),
			with_checkout_timeout
		}),
		close: () => pool.end()
	};
};
