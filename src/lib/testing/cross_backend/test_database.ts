import '../assert_dev_env.ts';

/**
 * The database a spawned test backend runs over, provisioned by the harness before the spawn
 * and gone after its teardown. It starts empty, so a backend boots over nothing another run
 * or another backend wrote.
 *
 * By default it is a native `pglet_server` of its own, on a port the kernel picks. pglet
 * speaks the Postgres wire protocol, so `tokio-postgres` and `pg` both reach it. Under
 * `FUZ_TEST_POSTGRES_URL` (`FUZ_TEST_POSTGRES_URL_ENV`) it is instead a PostgreSQL database
 * on that server, `fuz_testing_<repo>_<name>` (`to_test_database_name`). `close()` drops it,
 * and the next run drops one that a killed run left.
 *
 * It is a pglet server per database because pglet keeps one store per process and ignores
 * the database name a client asks for. Two backends that must share rows, such as both
 * spines live over one database, share one `TestDatabase`.
 *
 * @module
 */

import { spawn } from 'node:child_process';
import type { Socket } from 'node:net';
import { basename } from 'node:path';
import { createInterface } from 'node:readline';
import { to_error_message } from '@fuzdev/fuz_util/error.ts';

import { create_db } from '../../db/create_db.ts';
import { redact_database_url, with_database_name } from '../../db/postgres_url.ts';
import {
	assert_test_database_name_part,
	create_test_postgres_database,
	drop_test_postgres_database,
	FUZ_TEST_POSTGRES_URL_ENV,
	reset_public_schema,
	TEST_DATABASE_PREFIX,
	to_test_postgres_url
} from '../db.ts';
import type { BackendConfig } from './backend_config.ts';
import { prepare_cargo_binary } from './cargo_binary.ts';
import { register_exit_cleanup } from './exit_cleanup.ts';

/** Env var naming a prebuilt `pglet_server` binary, which `prepare_pglet_server_binary` returns instead of building one. */
export const PGLET_SERVER_BIN_ENV = 'PGLET_SERVER_BIN';

/** The Cargo package, and binary, of the pglet wire server. */
export const PGLET_SERVER_CRATE = 'pglet_server';

export type TestDatabaseEngine = 'pglet' | 'postgres';

/** A database provisioned for spawned test backends. */
export interface TestDatabase {
	/** The URL a backend's `DATABASE_URL` takes. */
	readonly url: string;
	readonly engine: TestDatabaseEngine;
	/** Drops and recreates the `public` schema, so the next backend migrates and bootstraps from nothing (`empty_test_database`). */
	readonly empty: () => Promise<void>;
	/** Stop its pglet server, or drop its PostgreSQL database. Idempotent. */
	readonly close: () => Promise<void>;
}

export interface OpenTestDatabaseOptions {
	/**
	 * The database's name within the repo: lowercase ASCII, digits and `_`, starting with a
	 * letter. A pglet run never checks it. On PostgreSQL it is the end of the full name, and
	 * one that breaks the rule throws (`to_test_database_name`).
	 */
	readonly name: string;
	/**
	 * The PostgreSQL server to create the database on, through a role with `CREATEDB`:
	 * `process.env[FUZ_TEST_POSTGRES_URL_ENV]`. `undefined` starts a pglet server, and
	 * blank is refused.
	 */
	readonly postgres_url: string | undefined;
	/**
	 * Returns the `pglet_server` binary's path, such as from `prepare_pglet_server_binary`.
	 * Called only without a `postgres_url`, so a PostgreSQL run builds nothing.
	 *
	 * `null` for a database that must be PostgreSQL, for a gate pglet can't answer such as index
	 * rendering. Without a `postgres_url` it then throws naming the variable.
	 */
	readonly pglet_server_bin: (() => string) | null;
}

/** The longest database name PostgreSQL keeps whole, in bytes. */
const POSTGRES_NAME_LENGTH_MAX = 63;

/**
 * The PostgreSQL database `open_test_database` names for `name`: `fuz_testing_<repo>_<name>`,
 * `<repo>` the working directory's name, lowercased, with `_` for every character but ASCII
 * letters, digits and `_`.
 *
 * Two checkouts whose directory names come out equal, such as `my-app` and `my_app`, name
 * the same database.
 *
 * @throws Error when `name` breaks the naming rule or the whole name is too long
 */
export const to_test_database_name = (name: string): string => {
	const repo = basename(process.cwd())
		.toLowerCase()
		.replace(/[^a-z0-9_]/g, '_');
	const prefix = `${TEST_DATABASE_PREFIX}${repo}_`;
	assert_test_database_name_part(
		'test database name',
		name,
		Math.max(0, POSTGRES_NAME_LENGTH_MAX - prefix.length)
	);
	return prefix + name;
};

/**
 * Provision an empty database for spawned test backends: a pglet server of its own, or with
 * `postgres_url` a PostgreSQL database of its own.
 *
 * On PostgreSQL it first drops a database of the same name. A session advisory lock on the
 * name, held until `close()`, makes a second run through the same `postgres_url` throw
 * rather than drop the first's.
 *
 * @returns the database, to `close()` after the backends' teardown
 * @throws Error when the pglet server doesn't start, when the PostgreSQL database can't be created (naming the variable, or the missing `CREATEDB`), when another run holds its name, when `postgres_url` is blank, or when `pglet_server_bin` is `null` with no `postgres_url`
 */
export const open_test_database = async (
	options: OpenTestDatabaseOptions
): Promise<TestDatabase> => {
	const { name } = options;
	const postgres_url = to_test_postgres_url(options.postgres_url);
	if (postgres_url) {
		const database = to_test_database_name(name);
		// taken before the drop, which would otherwise take another run's live
		// database. A killed run's lock goes with its connection.
		const lock = await lock_test_database_name(postgres_url, database);
		const url = with_database_name(postgres_url, database);
		try {
			// a killed run's leftover, which the stable name finds
			await drop_test_postgres_database(postgres_url, database);
			await create_test_postgres_database(postgres_url, database);
		} catch (error) {
			await lock.end().catch(() => {});
			throw error;
		}
		let closed: Promise<void> | null = null;
		return {
			url,
			engine: 'postgres',
			empty: () => empty_test_database(url),
			close: () =>
				(closed ??= (async () => {
					try {
						await drop_test_postgres_database(postgres_url, database);
					} finally {
						await lock.end();
					}
				})())
		};
	}
	if (!options.pglet_server_bin) {
		throw new Error(
			`the test database ${JSON.stringify(name)} runs only on PostgreSQL: set ` +
				`${FUZ_TEST_POSTGRES_URL_ENV} to a server and a role with CREATEDB ` +
				`(e.g. postgres://localhost/postgres)`
		);
	}
	const server = await spawn_pglet_server(options.pglet_server_bin());
	return {
		url: server.url,
		engine: 'pglet',
		empty: () => empty_test_database(server.url),
		close: async () => server.kill()
	};
};

/**
 * Take a session advisory lock on `database`'s name, over a connection to `postgres_url` that
 * holds it until `end()`. PostgreSQL keeps advisory locks per database, so it excludes only a
 * run whose `postgres_url` names the same one.
 *
 * @throws Error when the server can't be reached, or another session holds the lock
 */
const lock_test_database_name = async (
	postgres_url: string,
	database: string
): Promise<{ end: () => Promise<void> }> => {
	const { default: pg } = await import('pg');
	const client = new pg.Client({ connectionString: postgres_url });
	try {
		await client.connect();
	} catch (error) {
		throw new Error(
			`connect through ${FUZ_TEST_POSTGRES_URL_ENV} (${redact_database_url(postgres_url)}): ` +
				to_error_message(error),
			{ cause: error }
		);
	}
	let locked: boolean;
	try {
		const result = await client.query<{ locked: boolean }>(
			'SELECT pg_try_advisory_lock(hashtext($1)) AS locked',
			[database]
		);
		locked = result.rows[0]!.locked;
	} catch (error) {
		await client.end().catch(() => {});
		throw error;
	}
	if (!locked) {
		await client.end().catch(() => {});
		throw new Error(`another run holds ${database} — wait for it, or stop it`);
	}
	return { end: () => client.end() };
};

/**
 * Refuse a backend config whose `DATABASE_URL` isn't the URL of the database provisioned for
 * it. A config factory that ignores the URL it was given still type-checks, and its backend
 * would run on another database beside an unused one.
 *
 * @throws Error naming the backend
 */
export const assert_config_on_database = (
	config: Pick<BackendConfig, 'name' | 'env'>,
	database: Pick<TestDatabase, 'url'>
): void => {
	if (config.env.DATABASE_URL !== database.url) {
		throw new Error(
			`backend ${config.name}'s DATABASE_URL is not the database provisioned for it — ` +
				'its config factory must pass on the URL it is given'
		);
	}
};

/**
 * Empty the database at `url`, a `TestDatabase`'s, by dropping and recreating its `public`
 * schema (`reset_public_schema`), which holds every table the spines migrate.
 *
 * It is `TestDatabase.empty` for a test file that has only the URL, since a global setup
 * provides only what serializes.
 */
export const empty_test_database = async (url: string): Promise<void> => {
	const { db, close } = await create_db(url);
	try {
		await reset_public_schema(db);
	} finally {
		await close();
	}
};

export interface PgletServerBinaryOptions {
	/**
	 * The Cargo workspace the backend's binary is built in, so the server is the pglet that
	 * workspace's `fuz_testing` runs.
	 */
	readonly workspace_dir: string;
	/**
	 * The Cargo profile. Pass the backend binary's, so the pglet library is built once.
	 *
	 * @default 'dev'
	 */
	readonly profile?: string;
	/**
	 * A prebuilt binary's path, returned as given in place of a build. An empty one builds.
	 *
	 * @default process.env.PGLET_SERVER_BIN
	 */
	readonly bin_override?: string;
}

/**
 * The path of the `pglet_server` binary a pglet `TestDatabase` spawns: `bin_override` as
 * given, else the absolute path of the one `prepare_cargo_binary` builds in the workspace.
 * `FUZ_TESTING_NO_REBUILD=1` skips the build and returns the path unchecked.
 *
 * @throws Error when the workspace is missing, the build fails, or `cargo metadata` fails
 */
export const prepare_pglet_server_binary = (options: PgletServerBinaryOptions): string => {
	const { workspace_dir, profile, bin_override = process.env[PGLET_SERVER_BIN_ENV] } = options;
	if (bin_override) return bin_override;
	return prepare_cargo_binary({ workspace_dir, package: PGLET_SERVER_CRATE, profile });
};

export interface PgletServer {
	readonly url: string;
	/** SIGKILL its process group. Idempotent. */
	readonly kill: () => void;
}

/** How long a spawned `pglet_server` may take to print its listening line (ms). */
const PGLET_SERVER_READY_TIMEOUT_MS = 10_000;

/** The line `pglet_server` prints once it listens, with the address it bound. */
const PGLET_LISTENING_LINE = /^pglet listening on (\S+)$/;

/**
 * Spawn `pglet_server` in memory, on a port the kernel picks, and resolve once it prints the
 * address it listens on. It accepts connections from then on.
 *
 * The server leads its own process group, which `kill()` SIGKILLs, and so does this process
 * as it ends (`register_exit_cleanup`). A vitest that is itself SIGKILLed leaves its servers
 * running, as it leaves its backends.
 *
 * @param bin - the `pglet_server` binary's path
 * @throws Error when it fails to spawn, exits, or prints no listening line in time
 */
export const spawn_pglet_server = (bin: string): Promise<PgletServer> =>
	new Promise((resolve, reject) => {
		const child = spawn(bin, ['--port', '0'], {
			stdio: ['ignore', 'pipe', 'inherit'],
			detached: true
		});
		let killed = false;
		const kill = (): void => {
			if (killed) return;
			killed = true;
			unregister_exit_cleanup();
			try {
				if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
			} catch {
				// already exited
			}
		};
		const unregister_exit_cleanup = register_exit_cleanup(kill);
		child.unref();
		let settled = false;
		const fail = (message: string, cause?: unknown): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			kill();
			reject(new Error(`pglet server ${bin}: ${message}`, { cause }));
		};
		const timer = setTimeout(
			() => fail(`printed no listening line in ${PGLET_SERVER_READY_TIMEOUT_MS}ms`),
			PGLET_SERVER_READY_TIMEOUT_MS
		);
		child.once('error', (error) => fail(`failed to spawn: ${error.message}`, error));
		child.once('exit', (code, signal) =>
			fail(`exited before listening (${signal ? `signal ${signal}` : `code ${code}`})`)
		);
		const lines = createInterface({ input: child.stdout });
		lines.on('line', (line) => {
			if (settled) return;
			const address = PGLET_LISTENING_LINE.exec(line)?.[1];
			if (address === undefined) return;
			settled = true;
			clearTimeout(timer);
			// keep draining what it prints, without holding the event loop open
			(child.stdout as Socket).unref();
			resolve({ url: `postgres://pglet@${address}/pglet`, kill });
		});
	});
