/**
 * Database wrapper with a duck-typed client (`DbClient`).
 *
 * Transaction safety is provided by an injected `transaction` callback —
 * the driver adapters (`db/db_pg.ts`, `db/db_pglite.ts`, `db/db_pglet.ts`) supply the driver-appropriate
 * implementation. Close is handled externally (returned alongside the `Db`
 * as `DbDriverResult`), not as a method on this class.
 *
 * Every adapter throws a `TransactionCommitError` when the commit step itself
 * fails, so a caller can tell a commit that may have landed from a callback
 * that threw.
 *
 * @module
 */

import { to_error_message } from '@fuzdev/fuz_util/error.ts';
import { hash_blake3 } from '@fuzdev/fuz_util/hash_blake3.ts';

/**
 * Minimal interface that pg, pglite and pglet satisfy.
 */
export interface DbClient {
	query: <T = unknown>(text: string, values?: Array<unknown>) => Promise<{ rows: Array<T> }>;
}

/**
 * A fixed SQL text that a driver with prepared statements prepares once per
 * connection: build it once, as a module constant, with `prepared_sql`.
 *
 * `Db.query` and `Db.query_one` take one beside a plain string. The pg adapter
 * runs it as a named statement (`DbDeps.query_prepared`), so each pooled
 * connection parses it once and PostgreSQL can reuse its plan. That pays for a
 * statement whose parse and plan cost more than its execution, as the cell
 * gate's one read does. PGlite and pglet run its text. node-pg's statement
 * cache is per connection and never evicts, so never build one from a text that
 * varies per call. Twin of the Rust `fuz_db::query_opt_prepared`.
 *
 * A server migrates before it serves, since a schema change can break a
 * statement already prepared. PostgreSQL re-plans it, but refuses it (`0A000`,
 * "cached plan must not change result type") once a column it returns changes
 * type, a type dropped and recreated included. The refusal lasts until the
 * connection closes.
 *
 * A `DISCARD ALL` or `DEALLOCATE` drops the statement while node-pg still
 * counts it as prepared, so it fails with `26000` until the connection closes.
 * A pooler in transaction mode can cause the same error, since a transaction
 * may get another server connection.
 */
export class PreparedSql {
	readonly text: string;
	#name: string | undefined;

	constructor(text: string) {
		this.text = text;
	}

	/**
	 * The statement's name: a hash of its text, so two texts never share one,
	 * even from two copies of fuz_app on one pool (node-pg refuses a name
	 * prepared with another text). Hashed on first use.
	 */
	get name(): string {
		return (this.#name ??= `fuz_${hash_blake3(this.text).slice(0, 32)}`);
	}
}

/** Make a `PreparedSql` from SQL text with `$1`, `$2`, ... placeholders. Keep it as a module constant. */
export const prepared_sql = (text: string): PreparedSql => new PreparedSql(text);

/** What a driver adapter supplies to construct a `Db`. */
export interface DbDeps {
	client: DbClient;
	/**
	 * Runs `fn` in a transaction on one connection, as `Db.transaction`
	 * specifies. A transaction-scoped `Db` takes `no_nested_transaction`.
	 */
	transaction: <T>(fn: (tx_db: Db) => Promise<T>) => Promise<T>;
	/**
	 * A `Db` over the same pool whose statements check out under `timeout_ms` —
	 * supplied by the pg adapter (`create_pg_db`). Omitted where there is no
	 * pool (PGlite, pglet), so `Db.with_checkout_timeout` returns the `Db`
	 * itself.
	 */
	with_checkout_timeout?: (timeout_ms: number) => Db;
	/**
	 * Run a `PreparedSql` as a named statement, prepared once on the connection
	 * — supplied by the pg adapter (`create_pg_db`). Omitted where the driver
	 * runs the text (PGlite, pglet), so `Db.query` passes `client` the text.
	 */
	query_prepared?: <T>(sql: PreparedSql, values?: Array<unknown>) => Promise<{ rows: Array<T> }>;
}

/** A `Db` from a driver adapter, with the `close` it doesn't have as a method. */
export interface DbDriverResult {
	db: Db;
	/** Closes the pool, or the in-process database. Call it once: a second call can reject. */
	close: () => Promise<void>;
}

export type DbType = 'postgres' | 'pglite-file' | 'pglet-memory';

/**
 * Realm-global brand on `TransactionCommitError.prototype`, so
 * `is_transaction_commit_error` recognizes one from any copy of fuz_app.
 */
const TRANSACTION_COMMIT_ERROR_BRAND: unique symbol = Symbol.for(
	'@fuzdev/fuz_app/TransactionCommitError'
);

/**
 * The commit step of a transaction failed: the `COMMIT` was refused or got no
 * answer. The callback had returned, so its writes were sent. A refused commit
 * landed nothing; one that got no answer (a lost connection) may have landed.
 *
 * `cause` carries the driver's error, which `pg_error_code` reads through to,
 * and the message repeats it for the server's log.
 *
 * A throw from the callback is not one of these, nor is a `COMMIT` PostgreSQL
 * answers with `ROLLBACK` (a swallowed statement error): in both, the
 * transaction certainly rolled back. Twin of the Rust spine's commit-failed
 * settle arm.
 */
export class TransactionCommitError extends Error {
	constructor(options: ErrorOptions) {
		super(`transaction commit failed: ${to_error_message(options.cause)}`, options);
		this.name = 'TransactionCommitError';
	}
}

Object.defineProperty(TransactionCommitError.prototype, TRANSACTION_COMMIT_ERROR_BRAND, {
	value: true
});

/**
 * Whether `err` is a `TransactionCommitError` from any copy of fuz_app,
 * recognized by its realm-global brand.
 */
export const is_transaction_commit_error = (err: unknown): err is TransactionCommitError =>
	err instanceof Error &&
	(err as { [TRANSACTION_COMMIT_ERROR_BRAND]?: unknown })[TRANSACTION_COMMIT_ERROR_BRAND] === true;

/**
 * What a transaction adapter rethrows for a throw from its callback: the error
 * as it was, unless it is a `TransactionCommitError` — a commit of another
 * transaction the callback ran failing — which is rewrapped as a plain error
 * (`cause` kept), so it can't pass for the failure of this transaction's own
 * commit, which never ran.
 *
 * @param err - what the callback threw
 * @returns the error to rethrow
 */
export const to_transaction_callback_error = (err: unknown): unknown =>
	is_transaction_commit_error(err)
		? new Error(`a transaction inside the callback failed to commit: ${err.message}`, {
				cause: err
			})
		: err;

/**
 * Throw when the transaction was aborted by a statement whose error the
 * callback swallowed. An adapter calls it once the callback returns, when its
 * engine sends the `COMMIT` itself and hides the tag (pglet's and PGlite's
 * `transaction()`): that `COMMIT` would roll back, and the transaction resolve
 * as if it landed.
 *
 * It runs a `SELECT 1`, which answers `25P02` in an aborted transaction; any
 * other failure is rethrown as it is. The throw is a plain error, not a
 * `TransactionCommitError`, since nothing committed. Twin of the pg adapter's
 * `ROLLBACK`-tag check and the Rust spine's `commit_checked` probe.
 *
 * @param tx_db - the transaction's `Db`, after its callback returned
 * @throws Error `transaction aborted before COMMIT` when the transaction is aborted
 */
export const assert_transaction_not_aborted = async (tx_db: Db): Promise<void> => {
	try {
		await tx_db.query('SELECT 1');
	} catch (err) {
		if ((err as { code?: unknown } | null)?.code === '25P02') {
			throw new Error('transaction aborted before COMMIT: an earlier statement failed', {
				cause: err
			});
		}
		throw err;
	}
};

/**
 * The `transaction` of a transaction-scoped `Db`. An adapter passes this
 * function itself, not a wrapper: `Db.in_transaction` compares against it.
 *
 * @throws Error always — nested transactions are not supported
 */
export const no_nested_transaction: DbDeps['transaction'] = () => {
	throw new Error('Nested transactions are not supported');
};

/**
 * Database wrapper providing a consistent query and transaction interface.
 *
 * Construct via `create_pg_db()` from `db/db_pg.ts`, `create_pglite_db()` from
 * `db/db_pglite.ts` or `create_pglet_db_driver()` from `db/db_pglet.ts` for proper
 * transaction support, or via `create_db()` for
 * URL-based auto-detection.
 *
 * @example
 * ```ts
 * const {db, close} = await create_db('postgres://...');
 * const users = await db.query<User>('SELECT id, name FROM users WHERE active = $1', [true]);
 * await db.transaction(async (tx) => {
 *   await tx.query('INSERT INTO users ...');
 *   await tx.query('INSERT INTO audit_log ...');
 * });
 * await close();
 * ```
 */
export class Db {
	readonly client: DbClient;

	readonly #transaction: <T>(fn: (tx_db: Db) => Promise<T>) => Promise<T>;
	readonly #with_checkout_timeout: ((timeout_ms: number) => Db) | undefined;
	readonly #query_prepared: DbDeps['query_prepared'];

	constructor(options: DbDeps) {
		this.client = options.client;
		this.#transaction = options.transaction;
		this.#with_checkout_timeout = options.with_checkout_timeout;
		this.#query_prepared = options.query_prepared;
	}

	/**
	 * A `Db` over the same pool whose statements check out under `timeout_ms`
	 * instead of the pool's own bound (`db/db_pg.ts`, "Checkout timeout"). Its
	 * transactions keep the pool's bound. With no pool (PGlite, pglet, a
	 * transaction-scoped `Db`) there is no checkout to bound, and the `Db`
	 * itself is returned.
	 *
	 * @param timeout_ms - the checkout bound, in ms; 0 removes it, but for one case
	 *   (`DbCheckoutPool.query_with_checkout_timeout`)
	 */
	with_checkout_timeout(timeout_ms: number): Db {
		return this.#with_checkout_timeout?.(timeout_ms) ?? this;
	}

	/**
	 * Whether this `Db` is scoped to an open transaction — the `Db` a driver
	 * adapter hands a `transaction` callback, which it builds with
	 * `no_nested_transaction`. A pool-level `Db` answers `false`.
	 */
	get in_transaction(): boolean {
		return this.#transaction === no_nested_transaction;
	}

	/**
	 * Execute a query and return all rows.
	 *
	 * @param text - SQL text with `$1`, `$2`, ... parameter placeholders, or a
	 *   `PreparedSql` the driver prepares once per connection
	 * @throws DbCheckoutError when no pool client can be checked out, so the statement never ran
	 */
	async query<T>(text: string | PreparedSql, values?: Array<unknown>): Promise<Array<T>> {
		const result =
			typeof text === 'string'
				? await this.client.query<T>(text, values)
				: this.#query_prepared
					? await this.#query_prepared<T>(text, values)
					: await this.client.query<T>(text.text, values);
		return result.rows;
	}

	/**
	 * Execute a query and return the first row, or `undefined` if no rows.
	 *
	 * @param text - SQL text with `$1`, `$2`, ... parameter placeholders, or a
	 *   `PreparedSql` the driver prepares once per connection
	 * @throws DbCheckoutError when no pool client can be checked out, so the statement never ran
	 */
	async query_one<T>(text: string | PreparedSql, values?: Array<unknown>): Promise<T | undefined> {
		const rows = await this.query<T>(text, values);
		return rows[0];
	}

	/**
	 * Run `fn` in a database transaction: commit when it returns, roll back when
	 * it throws.
	 *
	 * Inside `fn`, query through the `Db` it receives. A query on the outer `Db`
	 * is not part of the transaction: Postgres runs it on another pool client,
	 * while PGlite and pglet hold it until the transaction ends, so awaiting it
	 * there hangs.
	 *
	 * A failed statement aborts the transaction even when `fn` catches its error.
	 * To go on after one, run it under a `SAVEPOINT` and roll back to that.
	 *
	 * @throws DbCheckoutError when no pool client can be checked out, before `fn` runs
	 * @throws TransactionCommitError when the commit step fails after `fn` returned
	 * @throws Error what `fn` threw, after the rollback; a `TransactionCommitError`
	 *   it threw comes back wrapped (`to_transaction_callback_error`)
	 * @throws Error when `fn` swallowed a statement's error, with nothing committed
	 * @throws Error when this `Db` is already in a transaction
	 */
	async transaction<T>(fn: (tx_db: Db) => Promise<T>): Promise<T> {
		return this.#transaction(fn);
	}
}
