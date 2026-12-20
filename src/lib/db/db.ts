/**
 * Database wrapper with duck-typed interface.
 *
 * Accepts any client with a query(text, values) method.
 * `pg.Pool`, `@electric-sql/pglite` and `@fuzdev/pglet-wasm` all satisfy this interface.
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
 * connection parses and plans it once, for a statement whose parse and plan
 * cost more than its execution, as the cell gate's one read does. PGlite and
 * pglet run its text. node-pg's statement cache is per connection and never
 * evicts, so never build one from a text that varies per call. Twin of the
 * Rust `fuz_db::query_opt_prepared`.
 *
 * A statement stays prepared through a schema change on its connection:
 * PostgreSQL re-plans it, and refuses it (`0A000`, "cached plan must not
 * change result type") once a column it returns changes type, a type
 * dropped and recreated included (`reset_public_schema` and a
 * re-migration). The refusal holds on that connection until it closes,
 * since the name stays cached; so does the `26000` a `DISCARD ALL` or
 * `DEALLOCATE` on the connection causes, and a pooler in transaction mode,
 * which hands each transaction another server connection. A server migrates
 * before it serves.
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

/**
 * Make a `PreparedSql` from a fixed SQL text.
 *
 * @param text - SQL text with `$1`, `$2`, ... parameter placeholders, fixed for the process
 * @returns the statement, to keep as a module constant
 */
export const prepared_sql = (text: string): PreparedSql => new PreparedSql(text);

/**
 * Configuration for constructing a `Db` with transaction support.
 *
 * `transaction` is injected by `create_db` which knows the driver.
 * For `pg`: acquires a dedicated pool client per transaction.
 * For PGlite: delegates to `pglite.transaction()`.
 * For pglet: delegates to the adapter's `transaction()`.
 */
export interface DbDeps {
	client: DbClient;
	transaction: <T>(fn: (tx_db: Db) => Promise<T>) => Promise<T>;
	/**
	 * A `Db` over the same pool whose checkouts are bounded by `timeout_ms` —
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

/**
 * Result of constructing a driver-specific `Db`.
 *
 * Returned by `create_pg_db()`, `create_pglite_db()` and `create_pglet_db_driver()`.
 * The `close` callback is bound to the actual driver — callers
 * never need to know which driver is in use.
 */
export interface DbDriverResult {
	db: Db;
	/** Close the database connection. Bound to the actual driver at construction. */
	close: () => Promise<void>;
}

/** Database driver type. */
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
 * A `COMMIT` PostgreSQL answers with `ROLLBACK` (a swallowed statement error)
 * is not one: nothing committed, for certain. `cause` carries the driver's error, and
 * the message repeats it for the server's log.
 *
 * A callback that throws is never wrapped: its error reaches the caller as it
 * was thrown, and its transaction certainly rolled back — one of these thrown
 * by a transaction the callback ran is rewrapped (`to_transaction_callback_error`). The request
 * dispatchers read the difference: on this error they still run the
 * revocation closes the request queued (`http/pending_effects.ts`). Twin of
 * the Rust spine's commit-failed settle arm. `pg_error_code` reads through to
 * `cause`, so a SQLSTATE the commit failed with is still classified.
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
 *
 * @param err - the thrown value
 * @returns `true` when the commit step of a transaction failed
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
 * Refuse a transaction a swallowed statement error aborted, before its
 * `COMMIT`: for an adapter whose engine sends the `COMMIT` itself and hides
 * its tag (pglet's and PGlite's `transaction()`), where that `COMMIT` would
 * roll back silently and the transaction resolve as if it landed. A
 * `SELECT 1` answers `25P02` in an aborted transaction, and the throw rolls it
 * back as a plain error: nothing committed, for certain, so not a
 * `TransactionCommitError`. Twin of the pg adapter's `ROLLBACK`-tag check and
 * the Rust spine's `commit_checked` probe. A probe failing any other way is
 * rethrown as it is.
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
 * Sentinel transaction function for transaction-scoped `Db` instances.
 *
 * Used by driver adapters when constructing the inner `Db` passed
 * to transaction callbacks.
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
	 * instead of the pool's own bound — the audit emitter's longer wait
	 * (`db/db_pg.ts`, "Checkout timeout"). With no pool (PGlite, pglet, a
	 * transaction-scoped `Db`) there is no checkout to bound, and the `Db`
	 * itself is returned.
	 *
	 * @param timeout_ms - the checkout bound, in ms
	 * @returns a `Db` sharing this one's pool
	 */
	with_checkout_timeout(timeout_ms: number): Db {
		return this.#with_checkout_timeout?.(timeout_ms) ?? this;
	}

	/**
	 * Whether this `Db` is scoped to an open transaction — the `Db` a driver
	 * adapter hands a `transaction` callback, which it builds with
	 * `no_nested_transaction`. A pool-level `Db` answers `false`.
	 *
	 * The audit emitter reads it to write a success row inside the request's
	 * transaction when one is open (`auth/audit_emitter.ts`).
	 */
	get in_transaction(): boolean {
		return this.#transaction === no_nested_transaction;
	}

	/**
	 * Execute a query and return all rows.
	 *
	 * @param text - SQL text with `$1`, `$2`, ... parameter placeholders, or a
	 *   `PreparedSql` the driver prepares once per connection
	 * @param values - parameter values bound to the placeholders in `text`
	 * @returns the result rows, typed as `T`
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
	 * @param values - parameter values bound to the placeholders in `text`
	 * @returns the first row, or `undefined` when the result set is empty
	 */
	async query_one<T>(text: string | PreparedSql, values?: Array<unknown>): Promise<T | undefined> {
		const rows = await this.query<T>(text, values);
		return rows[0];
	}

	/**
	 * Run a function inside a database transaction.
	 *
	 * The callback receives a transaction-scoped `Db`. Queries inside the callback
	 * go through the transaction connection; queries outside use the pool normally.
	 * Commits on success, rolls back on error.
	 *
	 * @param fn - async function receiving a transaction-scoped `Db`
	 * @returns the value returned by `fn`
	 * @throws Error propagated from `fn` after `ROLLBACK`, or from the driver
	 *   if `BEGIN` itself fails
	 * @throws TransactionCommitError when the commit step fails after `fn` returned
	 */
	async transaction<T>(fn: (tx_db: Db) => Promise<T>): Promise<T> {
		return this.#transaction(fn);
	}
}
