/**
 * PostgreSQL driver adapter for `Db`.
 *
 * `create_pg_pool` builds the pool, and `create_pg_db` a `Db` over it.
 *
 * ## Checkout timeout
 *
 * Every checkout from a `create_pg_pool` pool — the wait for a free client, or
 * a new client's connect — gives up after `checkout_timeout_ms` (pg-pool's
 * `connectionTimeoutMillis`) and throws a `DbCheckoutError`
 * (`db/db_checkout_error.ts`), answered as `service_unavailable`, a 503 over HTTP.
 * A query that fails on a client already checked out throws the driver's error.
 * Per-statement `pool.query` and each transaction's `pool.connect()` both check
 * out through the pool's `connect`, so both are bounded. One bound covers the
 * wait and the connect together. `Db.with_checkout_timeout` gives a caller its
 * own bound on the same pool — the audit emitter's pool writes wait
 * `DEFAULT_DB_AUDIT_CHECKOUT_TIMEOUT_MS`, so a pool saturated enough to shed
 * requests does not also drop the failure rows recording them. Twin of the Rust
 * `fuz_db::create_pool` / `PoolOptions`.
 *
 * ## Session timeouts
 *
 * Every connection a `create_pg_pool` pool opens sets its `session_timeouts` at
 * startup: a statement that runs too long or waits too long for a lock fails
 * (`57014`, `55P03`), and a transaction left idle too long is ended by the
 * server, which closes its connection. A `RESET` returns to these values. Every
 * user of the pool is bounded, a CLI included. `psql` and `pg_dump` are not,
 * since nothing is set on the role. A pooler that refuses unknown startup
 * parameters (PgBouncer's default) refuses the connection. A request surface
 * answers the first two as `service_unavailable` too (`is_db_unavailable_error`);
 * an idle transaction's end reaches the caller as a closed connection (or its
 * `25P03`, when the process was too busy to hear the close first), an
 * `internal_error`. The migration
 * runner exempts its transactions (`db/migrate.ts`). A URL that sets one is
 * refused, since pg lets a URL's parameter override the code's, and so is one
 * that sets `options`, whose own timeouts these would override. Twin of the Rust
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
import { PERIODIC_INTERVAL_MS_MAX } from '../periodic.ts';

/** Default bound on one request's pool checkout — Rust `fuz_db::DEFAULT_CHECKOUT_TIMEOUT`. */
export const DEFAULT_DB_CHECKOUT_TIMEOUT_MS = 5_000;

/**
 * Default bound on the checkout behind one audit pool write — Rust
 * `fuz_db::DEFAULT_AUDIT_CHECKOUT_TIMEOUT`.
 */
export const DEFAULT_DB_AUDIT_CHECKOUT_TIMEOUT_MS = 30_000;

/** The largest checkout bound either env var admits (10 minutes) — Rust `DB_CHECKOUT_TIMEOUT_MAX_MS`. */
export const DB_CHECKOUT_TIMEOUT_MAX_MS = 600_000;

/**
 * The bounds Postgres holds a pooled session to (module doc, "Session
 * timeouts"), in ms. A value under 1 is raised to 1, since 0 would turn
 * the timeout off.
 */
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

/** A bound as pg-pool hands it to `setTimeout`, which fires at once past the longest delay. */
const to_checkout_timeout = (ms: number): number => Math.min(ms, PERIODIC_INTERVAL_MS_MAX);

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
	 * pool's own; a `PreparedSql` runs as its named statement. A
	 * statement that first waited for a slot has its connect bounded by the
	 * pool's own too.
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

export interface CreatePgPoolOptions {
	/** The `postgres://` URL. */
	connection_string: string;
	/** Bound on every checkout, in ms (module doc, "Checkout timeout"). 0 removes it. */
	checkout_timeout_ms: number;
	/**
	 * The session bounds (module doc, "Session timeouts").
	 *
	 * @default DEFAULT_DB_SESSION_TIMEOUTS
	 */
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
 * (module doc, "Checkout timeout"). It connects on first use, so an unreachable
 * server throws nothing here.
 *
 * An idle client that loses its connection (Postgres restarted, the backend
 * terminated) goes to `options.log` at `warn`, and the next checkout connects a
 * fresh one.
 *
 * int8 columns read as strings unless `register_pg_type_parsers` has run, which
 * `create_db` does and this does not.
 *
 * @param pg - the `pg` module, imported by the caller
 * @throws Error when a query parameter of the URL sets one of the session timeouts or `options`
 */
export const create_pg_pool = (
	pg: { Pool: typeof Pool },
	options: CreatePgPoolOptions
): DbCheckoutPool => {
	refuse_pool_startup_params(options.connection_string);
	const session_timeouts = options.session_timeouts ?? DEFAULT_DB_SESSION_TIMEOUTS;
	const config: PoolConfig = {
		connectionString: options.connection_string,
		connectionTimeoutMillis: to_checkout_timeout(options.checkout_timeout_ms),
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
			// swapped for the synchronous span of `query` → `connect`, where pg-pool
			// reads it to arm the queue wait's timer or a new client's connect timer
			const previous = this.options.connectionTimeoutMillis;
			this.options.connectionTimeoutMillis = to_checkout_timeout(timeout_ms);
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
	// unheard, Node would throw it and end the process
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
 * Make every `pg` client in the process, the consumer's own pools included,
 * read int8 (`BIGINT`) as a JS number, where pg's default is a string. pglet
 * does so with `PGLET_COERCION`, and PGlite does for a safe integer.
 *
 * A value past 2^53 can round silently, where PGlite returns a `bigint`. A
 * column that could hold one needs a `types` override on its own pool.
 *
 * `create_db` calls it. Call it before querying a pool built with
 * `create_pg_pool` directly.
 *
 * @mutates `pg.types` - registers the int8 parser on the global pg type registry
 */
export const register_pg_type_parsers = async (): Promise<void> => {
	const { types } = await import('pg');
	types.setTypeParser(types.builtins.INT8, (val) => Number(val));
};

/**
 * Create a transaction implementation for a `pg.Pool`, which holds one pool
 * client from `BEGIN` to `COMMIT` or `ROLLBACK`.
 *
 * A failed `ROLLBACK` never replaces the error that caused it. Its client, or
 * one that lost its connection, is released as broken, so the pool destroys
 * it. Both are reported to the pool's `connection_log` at `warn`.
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
				// a swallowed statement error (an un-awaited promise, a `catch` that
				// never rethrew): certainly not committed, so not the commit step's
				// failure. Unchecked, the caller would read a success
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

/** Create a `Db` over a `create_pg_pool` pool. Its `close` ends the pool. */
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
