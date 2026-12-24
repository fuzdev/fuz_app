/**
 * Database initialization with driver auto-detection.
 *
 * Selects the appropriate database driver based on `database_url`:
 * - `postgres://` or `postgresql://` — uses `pg` (PostgreSQL)
 * - `file://` — uses `@electric-sql/pglite` (file-based)
 * - `memory://` — uses `@fuzdev/pglet-wasm` (in-memory)
 *
 * `pg`, `@electric-sql/pglite` and `@fuzdev/pglet-wasm` are optional peer
 * dependencies, dynamically imported only when needed. For direct driver
 * construction without auto-detection, use `db/db_pg.ts`, `db/db_pglite.ts`
 * or `db/db_pglet.ts` — an in-memory PGlite is `create_pglite_db(new PGlite())`.
 *
 * @module
 */

import type { Logger } from '@fuzdev/fuz_util/log.ts';

import type { Db, DbType } from './db.ts';
import {
	create_pg_db,
	create_pg_pool,
	DEFAULT_DB_CHECKOUT_TIMEOUT_MS,
	register_pg_type_parsers
} from './db_pg.ts';
import { create_pglite_db } from './db_pglite.ts';
import { create_pglet_db_driver, create_pglet_instance } from './db_pglet.ts';

export interface CreateDbOptions {
	/**
	 * Bound on every pool checkout, in ms (`db/db_pg.ts`, "Checkout timeout").
	 * 0 removes the bound. Postgres only: PGlite and pglet have no pool.
	 *
	 * @default DEFAULT_DB_CHECKOUT_TIMEOUT_MS
	 */
	checkout_timeout_ms?: number;
	/**
	 * Where the pool reports a lost connection, an idle client's or a
	 * transaction's, and a failed `ROLLBACK`, at `warn` (`create_pg_pool`);
	 * unreported when omitted. Postgres only.
	 */
	log?: Pick<Logger, 'warn'>;
}

export interface CreateDbResult {
	db: Db;
	/** Closes the pool, or the in-process database. Call it once: a second call can reject. */
	close: () => Promise<void>;
	db_type: DbType;
	/**
	 * A name for display: the `file://` path, `(memory)`, or the database in a
	 * Postgres URL, neither path nor database percent-decoded. It is `postgres`
	 * for a URL that names no database, where `pg` connects to `PGDATABASE` or
	 * the one named after the user.
	 */
	db_name: string;
}

/**
 * Open the database `database_url` names, with the driver its scheme picks
 * (the module comment lists them).
 *
 * A Postgres URL connects on first use: an unreachable server resolves here,
 * and the first query or transaction throws `DbCheckoutError`. A `file://`
 * database is open once this resolves. A missing directory is created, as an
 * empty database, when its parent exists.
 *
 * A `file://` URL needs an absolute path, as in `file:///data/db`. A relative
 * one loses its first segment with no error: `file://./data/db` opens
 * `/data/db`. Percent-escapes in the path are not decoded.
 *
 * @mutates `pg.types` - for a Postgres URL, makes every `pg` client in the process read int8 as a number (`register_pg_type_parsers`)
 * @throws TypeError when a Postgres or `file://` URL doesn't parse
 * @throws Error when the scheme is missing or unsupported, a Postgres URL sets a
 *   session timeout or `options` (`create_pg_pool`), a `file://` database can't be
 *   opened, or the driver's package isn't installed
 */
export const create_db = async (
	database_url: string,
	options?: CreateDbOptions
): Promise<CreateDbResult> => {
	if (is_pg_database_url(database_url)) {
		// `new URL`'s own error carries the whole URL, password included
		if (!URL.canParse(database_url)) throw new TypeError('Invalid URL');
		const { default: pg } = await import('pg');
		await register_pg_type_parsers();
		const pool = create_pg_pool(pg, {
			connection_string: database_url,
			checkout_timeout_ms: options?.checkout_timeout_ms ?? DEFAULT_DB_CHECKOUT_TIMEOUT_MS,
			log: options?.log
		});
		const { db, close } = create_pg_db(pool);
		return {
			db,
			close,
			db_type: 'postgres',
			db_name: new URL(database_url).pathname.slice(1) || 'postgres'
		};
	}

	if (database_url.startsWith('memory://')) {
		const { db, close } = create_pglet_db_driver(await create_pglet_instance());
		return { db, close, db_type: 'pglet-memory', db_name: '(memory)' };
	}

	if (database_url.startsWith('file://')) {
		const path = new URL(database_url).pathname;
		const { PGlite } = await import('@electric-sql/pglite');
		const pglite = new PGlite(path);
		// a failed open rejects here, and unhandled would end the process
		await pglite.waitReady;
		const { db, close } = create_pglite_db(pglite);
		return { db, close, db_type: 'pglite-file', db_name: path };
	}

	// only a scheme is printed: a string without one may hold a password
	const scheme = /^[a-z][a-z\d+.-]*:\/\//i.exec(database_url)?.[0];
	throw new Error(
		`Unsupported database URL scheme${
			scheme === undefined ? '' : `: ${scheme}`
		}. Expected postgres://, postgresql://, file://, or memory://`
	);
};

/**
 * Whether `database_url` starts with `postgres://` or `postgresql://`, the
 * schemes of the one driver with a pool. The rest of the URL isn't checked.
 */
export const is_pg_database_url = (database_url: string): boolean =>
	database_url.startsWith('postgres://') || database_url.startsWith('postgresql://');
