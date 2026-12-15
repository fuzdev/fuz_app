/**
 * Dev workflow helpers for setup, reset, and database management.
 *
 * Composable functions that consumer projects use in their dev setup and
 * reset tasks. Files come through directory handles (`runtime/dir.ts`) the task
 * root opens, so a helper reaches the directories it was handed and no others;
 * gro's `fs.project` and `fs_paths.open_path` make them. Nothing here reads the
 * environment. The Postgres client programs the database helpers run come
 * through `PostgresProgramDeps`, each a factory the task root writes over its
 * spawn (with gro, `(env) => spawn.find('createdb', {pass_env: ['PG*'], env})`),
 * so the root decides which binary runs and which environment it sees.
 *
 * @module
 */

import { to_hex } from '@fuzdev/fuz_util/hex.ts';
import { posix_normalize } from '@fuzdev/fuz_util/path.ts';

import type { ProgramFactory, ProgramOutput } from '../runtime/deps.ts';
import {
	join_dir_path,
	to_dir_display_path,
	write_dir_file_atomic,
	type DirPath,
	type DirRead,
	type DirRemove,
	type DirWrite
} from '../runtime/dir.ts';
import type { QueryDeps } from '../db/query_deps.ts';
import { is_pg_database_url } from '../db/create_db.ts';
import {
	is_createdb_already_exists,
	parse_db_name,
	to_createdb_args,
	to_dropdb_args,
	to_postgres_password_env
} from '../db/postgres_url.ts';
import { generate_random_base64url } from '../crypto.ts';
import { parse_dotenv } from '../env/dotenv.ts';
import { update_env_content } from '../env/update_env_variable.ts';
import {
	query_account_by_username,
	query_actors_by_account,
	query_create_account_with_actor
} from '../auth/account_queries.ts';
import {
	query_create_role_grant,
	query_role_grant_find_account_id_for_role
} from '../auth/role_grant_queries.ts';
import { BUILTIN_ROLES } from '../auth/role_schema.ts';
import { assert_username_not_email_shaped } from '../primitive_schemas.ts';

/**
 * Optional logger for setup helpers.
 *
 * Functions that accept a logger use it for status messages.
 * When omitted, a default bracket-format logger writes to console.
 */
export interface SetupLogger {
	ok: (msg: string) => void;
	skip: (msg: string) => void;
	/** A state the run leaves that an operator must act on, though nothing failed. */
	warn: (msg: string) => void;
	error: (msg: string) => void;
}

/** Default logger using bracket format. */
export const default_setup_logger: SetupLogger = {
	ok: (msg) => console.log(`  [ok] ${msg}`),
	skip: (msg) => console.log(`  [skip] ${msg}`),
	warn: (msg) => console.warn(`  [warn] ${msg}`),
	error: (msg) => console.error(`  [error] ${msg}`)
};

/**
 * A `SetupLogger` that also prints plain lines, the sink of a consumer's
 * setup flow.
 *
 * The helpers here take a `SetupLogger` and only print bracketed status
 * lines. A flow composing them (a dev setup or reset task, a db-status
 * report) also prints headings, blank lines, and next steps, so it takes
 * this wider sink and passes the same object to the helpers, keeping the
 * flow's output in order wherever it goes.
 */
export interface SetupFlowLogger extends SetupLogger {
	/** Prints `msg` as it is to stdout; `''` prints a blank line. */
	print: (msg: string) => void;
	/** Prints `msg` as it is to stderr, unlike `error`'s bracketed status line. */
	print_error: (msg: string) => void;
}

/** Default flow logger: `default_setup_logger`'s bracket format plus plain `console` lines. */
export const default_setup_flow_logger: SetupFlowLogger = {
	...default_setup_logger,
	print: (msg) => console.log(msg),
	print_error: (msg) => console.error(msg)
};

/** Result of `setup_env_file`. */
export interface SetupEnvResult {
	/** Whether a new file was created (vs updating existing). */
	created: boolean;
	/** Whether any values were generated/replaced. */
	updated: boolean;
	/** The env file, relative to the directory it was set up in. */
	path: string;
}

/** Result of `setup_bootstrap_token`. */
export interface SetupTokenResult {
	/** Whether a new token was created (false if already existed). */
	created: boolean;
	/** The token file's absolute path, for display. */
	token_path: string;
}

/**
 * The kind of database a `DATABASE_URL` names, by the scheme `create_db`
 * routes on: `postgres://` / `postgresql://`, `file://` (PGlite), `memory://`
 * (pglet), or `'none'` for an empty or unsupported URL.
 */
export type SetupDbType = 'postgres' | 'pglite' | 'memory' | 'none';

/** Result of `create_database`. */
export type CreateDatabaseResult =
	/** `createdb` created the database. */
	| { kind: 'created'; database: string }
	/** The database already existed. */
	| { kind: 'exists'; database: string }
	/** Nothing to create: a URL that isn't Postgres, or no `createdb` installed. */
	| { kind: 'skipped'; db_type: SetupDbType; message: string }
	/** The database was not created; `message` is what was logged. */
	| { kind: 'failed'; message: string };

/** Result of `reset_database`. */
export interface ResetDbResult {
	/** Whether the database was actually reset. */
	reset: boolean;
	/** Whether there was nothing to reset (no URL, an in-memory URL, PGlite with no data dir). */
	skipped: boolean;
	/** What type of database the URL names. */
	db_type: SetupDbType;
}

/** Options for `setup_env_file`. */
export interface SetupEnvOptions {
	/**
	 * Extra env var replacements beyond the default `SECRET_FUZ_COOKIE_KEYS`.
	 *
	 * Keys are env var names, values are async generators. Each fills a key
	 * the env file assigns an empty value (`KEY=`, `KEY=""`), written through
	 * `update_env_content` (quoted when the value needs it, never interpreted);
	 * a key the file doesn't assign is left out.
	 */
	replacements?: Record<string, () => Promise<string>>;
	log?: SetupLogger;
}

/** Options for `setup_bootstrap_token`. */
export interface SetupBootstrapTokenOptions {
	log?: SetupLogger;
}

/** Options for `create_database`. */
export interface CreateDatabaseOptions {
	log?: SetupLogger;
}

/** Options for `reset_database`. */
export interface ResetDatabaseOptions {
	log?: SetupLogger;
}

/**
 * The Postgres client programs the database helpers run, each as a factory
 * that makes the program with extra environment, `null` when it isn't
 * installed. A helper calls each factory once per run with the environment
 * that carries `DATABASE_URL`'s password (`{PGPASSWORD}`, or `{}` for a URL
 * with none), so the password reaches the program the way libpq reads it and
 * never its argv. At a gro task root:
 * `(env) => spawn.find('createdb', {pass_env: ['PG*'], env})` — `env` wins over
 * a host `PGPASSWORD` that `PG*` forwards, and gro's spawn base passes `HOME`
 * for `~/.pgpass`.
 *
 * Each program connects to the server `DATABASE_URL` names: host, port, role,
 * and query parameters (`sslmode`, a socket `host`) all come from the URL,
 * through `--maintenance-db` (`to_maintenance_database_url`). With no host,
 * as in `postgres:///app`, libpq uses its default socket.
 */
export interface PostgresProgramDeps {
	/** Makes `createdb`, or `null` when it isn't installed. */
	createdb: ProgramFactory;
	/** Makes `dropdb`, or `null` when it isn't installed. */
	dropdb: ProgramFactory;
}

/** Capabilities for `reset_database`. */
export interface ResetDatabaseDeps extends PostgresProgramDeps {
	/**
	 * Removes the PGlite data directory, for a `file://` URL, or `null` for an
	 * app with none, whose `file://` reset is skipped. The task root writes it
	 * over a remover that refuses the project, the working directory, and
	 * `$HOME`, with gro `fs_paths.remove_path(data_dir, {recursive: true,
	 * missing_ok: true})`, and names the directory itself, never deriving it
	 * from the URL, so a mistyped `DATABASE_URL` can't aim a recursive remove.
	 */
	remove_pglite_data_dir: (() => Promise<void>) | null;
}

// === Pure utilities ===

/** What kind of database `database_url` names, by `create_db`'s schemes. */
const to_setup_db_type = (database_url: string): SetupDbType => {
	if (is_pg_database_url(database_url)) return 'postgres';
	if (database_url.startsWith('file://')) return 'pglite';
	if (database_url.startsWith('memory://')) return 'memory';
	return 'none';
};

/** A program output's failure, as text: its stderr, or how it ended. */
const describe_program_failure = (output: ProgramOutput): string => {
	const stderr = output.stderr.trim();
	if (stderr) return stderr;
	switch (output.kind) {
		case 'exited':
			return `exited with code ${output.code}`;
		case 'signaled':
			return `ended by ${output.signal}`;
		default:
			return output.kind === 'timed_out' ? 'timed out' : 'aborted';
	}
};

/** Whether a program output is a clean exit. */
const is_program_success = (output: ProgramOutput): boolean =>
	output.kind === 'exited' && output.code === 0;

/**
 * The hint a failed Postgres client gets when the server wanted a password
 * `DATABASE_URL` doesn't carry: where else the program can read one.
 */
const password_hint = (output: ProgramOutput, password_env: Record<string, string>): string =>
	output.stderr.includes('password') && password_env.PGPASSWORD === undefined
		? ' (DATABASE_URL has no password: put it in the URL, or give the program PGPASSWORD ' +
			'in its environment or a ~/.pgpass entry)'
		: '';

/**
 * The URL's password as program environment, or a failure message when its
 * percent-escape is malformed — never naming the password.
 */
const read_password_env = (
	database_url: string
): { ok: true; env: Record<string, string> } | { ok: false; message: string } => {
	const env = to_postgres_password_env(database_url);
	return env === null
		? { ok: false, message: "DATABASE_URL's password has a malformed percent-escape" }
		: { ok: true, env };
};

/**
 * Mint an operator-facing secret: 32 random bytes as lowercase hex, the shape
 * `openssl rand -hex 32` writes, so a hand-made secret and a generated one
 * look the same.
 */
const generate_secret_hex = (): string => to_hex(crypto.getRandomValues(new Uint8Array(32)));

/**
 * Generate a cookie signing key in-process: 32 random bytes, hex-encoded.
 *
 * Hex, not base64url: `SECRET_FUZ_COOKIE_KEYS` separates rotated keys with
 * `__`, which base64url's alphabet can produce inside one key.
 *
 * @returns a 64-character lowercase hex key
 */
export const generate_cookie_key = (): string => generate_secret_hex();

// === File helpers ===

/**
 * Read the named variables from a dotenv-style file, in one read, so every
 * value comes from the same version of the file, and only the ones asked for
 * come back.
 *
 * Parses with `parse_dotenv`, so each value is tokenized exactly like every
 * other dotenv read — surrounding quotes, inline comments, and escapes are
 * handled, and a leading `export ` is tolerated. A name the file doesn't
 * assign, or every name when the file is absent, is left out; a read error
 * other than the file not existing (permission denied, I/O failure) propagates
 * rather than being masked as "not found".
 *
 * @param dir - the directory holding the env file
 * @param env_path - the env file, relative to `dir`
 * @param names - the variables to read
 * @returns each name the file assigns, with its value (`''` for `KEY=`)
 * @throws Error if reading fails for any reason but the file not existing
 */
export const read_env_vars = async <TName extends string>(
	dir: Pick<DirRead, 'read_text_if_exists'>,
	env_path: string,
	names: ReadonlyArray<TName>
): Promise<Partial<Record<TName, string>>> => {
	const content = await dir.read_text_if_exists(env_path);
	if (content === null) return {};
	const env = parse_dotenv(content);
	const values: Partial<Record<TName, string>> = {};
	for (const name of names) {
		if (Object.hasOwn(env, name)) values[name] = env[name];
	}
	return values;
};

// === Setup helpers ===

/**
 * Fill each key in `replacements` that `content` assigns an empty value.
 *
 * @returns the updated content and the keys it generated
 */
const fill_empty_env_values = async (
	content: string,
	replacements: Record<string, () => Promise<string>>
): Promise<{ content: string; generated: Array<string> }> => {
	const current = parse_dotenv(content);
	const generated: Array<string> = [];
	let next = content;
	for (const [key, generate] of Object.entries(replacements)) {
		if (current[key] !== '') continue;
		next = update_env_content(next, key, await generate());
		generated.push(key);
	}
	return { content: next, generated };
};

/**
 * Create an env file from its example template, auto-generating `SECRET_FUZ_COOKIE_KEYS`.
 *
 * If the file already exists, backfills any empty values that have generators.
 * Idempotent — safe to re-run. Values are written through `update_env_content`,
 * the one env-file writer.
 *
 * @param dir - the directory holding both files, usually the project's; a path
 * that leaves it, a symlink's target included, is refused by the handle
 * @param env_path - the env file, relative to `dir` (e.g. `.env.development`)
 * @param example_path - the example template, relative to `dir`
 * @param options - extra replacements, logger
 * @returns result indicating whether the file was created or updated
 * @mutates filesystem - writes `env_path` atomically at mode `0o600` (creating from `example_path` if missing)
 */
export const setup_env_file = async (
	dir: Pick<DirRead, 'read_text' | 'read_text_if_exists'> &
		Pick<DirWrite, 'write' | 'rename'> &
		DirRemove,
	env_path: string,
	example_path: string,
	options?: SetupEnvOptions
): Promise<SetupEnvResult> => {
	const log = options?.log ?? default_setup_logger;

	// build the full replacement map (SECRET_FUZ_COOKIE_KEYS + extras)
	const replacements: Record<string, () => Promise<string>> = {
		SECRET_FUZ_COOKIE_KEYS: () => Promise.resolve(generate_cookie_key()),
		...options?.replacements
	};

	const existing = await dir.read_text_if_exists(env_path);
	if (existing !== null) {
		// file exists — backfill any empty values
		const filled = await fill_empty_env_values(existing, replacements);
		for (const key of filled.generated) log.ok(`Generated ${key} in existing ${env_path}`);
		const changed = filled.generated.length > 0;

		if (changed) {
			// Atomic replace at 0600 — the backfill just wrote secrets into the
			// file, so publishing a fresh owner-only inode also repairs a
			// hand-made permissive .env in the same step the old chmod covered.
			await write_dir_file_atomic(dir, env_path, filled.content, { mode: 0o600 });
		} else {
			log.skip(`${env_path} already configured`);
		}

		return { created: false, updated: changed, path: env_path };
	}

	// create from example
	const filled = await fill_empty_env_values(await dir.read_text(example_path), replacements);
	await write_dir_file_atomic(dir, env_path, filled.content, { mode: 0o600 });
	log.ok(`Created ${env_path} with generated secrets`);
	return { created: true, updated: true, path: env_path };
};

/** The bootstrap token's file name in its state directory. */
const BOOTSTRAP_TOKEN_NAME = 'secret_bootstrap_token';

/**
 * Create each missing directory of `path` at mode `0o700`, which it has before
 * it gets its name: each is made under a random name beside it, set to `0o700`,
 * then renamed into place, since a directory handle's `mkdir` takes no mode.
 * Until then the temp directory has the umask's mode, so under a umask that
 * lets the group or others write, they could put an entry in it first.
 * An existing directory keeps its mode. Two runs racing to create the same
 * directory can replace each other's, leaving the loser's write to fail.
 *
 * @mutates filesystem - creates the missing directories
 */
const make_private_dirs = async (
	dir: Pick<DirRead, 'stat'> & DirWrite & DirRemove,
	path: string
): Promise<void> => {
	const segments = posix_normalize(path)
		.split('/')
		.filter((segment) => segment !== '' && segment !== '.');
	let parent = '';
	for (const segment of segments) {
		const at = join_dir_path(parent, segment);
		if ((await dir.stat(at)) === null) {
			const temp = join_dir_path(parent, `.${segment}.tmp.${generate_random_base64url(16)}`);
			await dir.mkdir(temp);
			try {
				await dir.set_mode(temp, 0o700);
				await dir.rename(temp, at);
			} catch (error) {
				try {
					await dir.remove(temp, { missing_ok: true });
				} catch {
					// the first error is the one to report
				}
				throw error;
			}
		}
		parent = at;
	}
};

/**
 * Create a bootstrap token file if it doesn't exist.
 *
 * The token is a one-shot secret used to create the first admin account:
 * 32 random bytes as 64 lowercase hex characters plus one LF, the file
 * `openssl rand -hex 32` writes. Stored as `secret_bootstrap_token` in the
 * state directory, which the task root names, like `~/.{app_name}`.
 *
 * @param state_dir - the state directory, created when missing; at a gro task
 * root, `await fs_paths.open_path(path)`, whose handle for a path outside the
 * project is on its nearest existing ancestor, usually `$HOME`, so the helper
 * holds writes and removals there
 * @param options - logger
 * @returns result indicating whether a token was created
 * @mutates filesystem - creates the state directory (`0o700`) and writes the token file atomically at `0o600`
 */
export const setup_bootstrap_token = async (
	state_dir: DirPath<Pick<DirRead, 'path' | 'stat'> & DirWrite & DirRemove>,
	options?: SetupBootstrapTokenOptions
): Promise<SetupTokenResult> => {
	const log = options?.log ?? default_setup_logger;
	const { dir } = state_dir;
	const token_path = to_dir_display_path(state_dir, BOOTSTRAP_TOKEN_NAME);
	const token_file = join_dir_path(state_dir.path, BOOTSTRAP_TOKEN_NAME);

	if ((await dir.stat(token_file))?.kind === 'file') {
		log.skip(`${token_path} already exists`);
		return { created: false, token_path };
	}

	// An already-existing state dir keeps its mode; each directory made here is
	// 0700 before it has its name. The token itself is always freshly created
	// (the stat above skipped existing files), so its 0600 holds unconditionally;
	// the server-side `read_secure_file` refuses anything laxer at read time.
	await make_private_dirs(dir, state_dir.path);
	await write_dir_file_atomic(dir, token_file, generate_secret_hex() + '\n', { mode: 0o600 });
	log.ok(`Created ${token_path} (one-shot, deleted after first use)`);
	return { created: true, token_path };
};

/**
 * Remove an existing bootstrap token and create a new one, in the state
 * directory `setup_bootstrap_token` uses.
 *
 * @param state_dir - the state directory
 * @param options - logger
 * @returns result from creating the new token
 * @mutates filesystem - removes the existing token file (if any) then writes a fresh one
 */
export const reset_bootstrap_token = async (
	state_dir: DirPath<Pick<DirRead, 'path' | 'stat'> & DirWrite & DirRemove>,
	options?: SetupBootstrapTokenOptions
): Promise<SetupTokenResult> => {
	const log = options?.log ?? default_setup_logger;
	const token_file = join_dir_path(state_dir.path, BOOTSTRAP_TOKEN_NAME);

	if ((await state_dir.dir.stat(token_file))?.kind === 'file') {
		await state_dir.dir.remove(token_file);
		log.ok(`Removed existing ${to_dir_display_path(state_dir, BOOTSTRAP_TOKEN_NAME)}`);
	}

	return setup_bootstrap_token(state_dir, { log });
};

// === Database helpers ===

/**
 * Create the PostgreSQL database `database_url` names, on the server it
 * names, when it's missing.
 *
 * Runs `createdb --no-password --maintenance-db=<maintenance URL> -- <name>`
 * (`to_createdb_args`) through the program `deps.createdb` makes, with the
 * URL's password in its environment (see `PostgresProgramDeps`). A URL that
 * isn't Postgres (`file://`, `memory://`) has nothing to create and is
 * skipped, as is a missing `createdb`. Does not throw on a failed `createdb` —
 * the result says what happened, and the log says why; a `createdb` that
 * can't start throws.
 *
 * On a server whose `lc_messages` isn't English, an existing database is
 * reported as `failed`, since only Postgres's English refusal is recognized.
 * A capped (truncated) output is read as it came: a clean exit is still
 * success, and a cut stderr is still searched for the refusal.
 *
 * @param deps - the `createdb` factory
 * @param database_url - the `DATABASE_URL` value
 * @param options - logger
 * @returns what happened
 * @mutates external database - creates the database on the server `database_url` names
 */
export const create_database = async (
	deps: Pick<PostgresProgramDeps, 'createdb'>,
	database_url: string,
	options?: CreateDatabaseOptions
): Promise<CreateDatabaseResult> => {
	const log = options?.log ?? default_setup_logger;

	const db_type = to_setup_db_type(database_url);
	if (db_type !== 'postgres') {
		const message =
			db_type === 'none'
				? 'No Postgres DATABASE_URL, skipping database creation'
				: `A ${db_type} DATABASE_URL needs no createdb`;
		log.skip(message);
		return { kind: 'skipped', db_type, message };
	}

	const database = parse_db_name(database_url);
	if (database === null) {
		const message = 'Could not parse database name from DATABASE_URL';
		log.error(message);
		return { kind: 'failed', message };
	}

	const password = read_password_env(database_url);
	if (!password.ok) {
		log.error(password.message);
		return { kind: 'failed', message: password.message };
	}

	const createdb = deps.createdb(password.env);
	if (createdb === null) {
		const message =
			'createdb not found — install PostgreSQL, or use a file:// (PGlite) or memory:// DATABASE_URL';
		log.skip(message);
		return { kind: 'skipped', db_type, message };
	}

	const output = await createdb.out(to_createdb_args(database, database_url));
	if (is_program_success(output)) {
		log.ok(`Created ${database} database`);
		return { kind: 'created', database };
	}
	if (is_createdb_already_exists(output.stderr, database)) {
		log.skip(`${database} database already exists`);
		return { kind: 'exists', database };
	}
	const message = `Failed to create database ${database}: ${describe_program_failure(output)}${password_hint(output, password.env)}`;
	log.error(message);
	return { kind: 'failed', message };
};

/**
 * Reset a database to a clean slate.
 *
 * For PostgreSQL: drops and recreates the database `database_url` names, on
 * the server it names, through the programs `deps.dropdb` and `deps.createdb`
 * make (see `PostgresProgramDeps`; argv from `to_dropdb_args` /
 * `to_createdb_args`). For PGlite (`file://`): runs
 * `deps.remove_pglite_data_dir` when there is one. For an in-memory (`memory://`),
 * empty, or missing URL: skips. An unsupported URL is an error, never dropped.
 *
 * @param deps - the Postgres program factories and the PGlite data directory's remover
 * @param database_url - the `DATABASE_URL` value
 * @param options - logger
 * @returns result describing what happened
 * @mutates external database - drops and recreates the PostgreSQL database on the server `database_url` names
 * @mutates filesystem - through `deps.remove_pglite_data_dir`, for `file://` URLs
 */
export const reset_database = async (
	deps: ResetDatabaseDeps,
	database_url: string,
	options?: ResetDatabaseOptions
): Promise<ResetDbResult> => {
	const log = options?.log ?? default_setup_logger;

	// empty or missing
	if (!database_url) {
		log.skip('No DATABASE_URL, skipping database reset');
		return { reset: false, skipped: true, db_type: 'none' };
	}

	const db_type = to_setup_db_type(database_url);

	if (db_type === 'none') {
		log.error('Unsupported DATABASE_URL scheme — expected postgres://, file://, or memory://');
		return { reset: false, skipped: false, db_type };
	}

	if (db_type === 'memory') {
		log.skip('An in-memory database has nothing to reset');
		return { reset: false, skipped: true, db_type };
	}

	if (db_type === 'pglite') {
		if (deps.remove_pglite_data_dir) {
			await deps.remove_pglite_data_dir();
			log.ok('Removed the PGlite data directory');
			return { reset: true, skipped: false, db_type };
		}
		log.skip('No PGlite data directory to remove');
		return { reset: false, skipped: true, db_type };
	}

	const db_name = parse_db_name(database_url);
	if (!db_name) {
		log.error('Could not parse database name from DATABASE_URL');
		return { reset: false, skipped: false, db_type };
	}

	const password = read_password_env(database_url);
	if (!password.ok) {
		log.error(password.message);
		return { reset: false, skipped: false, db_type };
	}

	const dropdb = deps.dropdb(password.env);
	const createdb = deps.createdb(password.env);
	if (dropdb === null || createdb === null) {
		const missing = [dropdb === null && 'dropdb', createdb === null && 'createdb']
			.filter(Boolean)
			.join(' and ');
		log.error(`${missing} not found — install PostgreSQL to reset a Postgres database`);
		return { reset: false, skipped: false, db_type };
	}

	const drop = await dropdb.out(to_dropdb_args(db_name, database_url));
	if (!is_program_success(drop)) {
		log.error(
			`Failed to drop database: ${describe_program_failure(drop)}${password_hint(drop, password.env)}`
		);
		return { reset: false, skipped: false, db_type };
	}
	log.ok(`Dropped database: ${db_name}`);

	const create = await createdb.out(to_createdb_args(db_name, database_url));
	if (!is_program_success(create)) {
		log.error(
			`Failed to create database: ${describe_program_failure(create)}${password_hint(create, password.env)}`
		);
		return { reset: false, skipped: false, db_type };
	}
	log.ok(`Created database: ${db_name}`);

	return { reset: true, skipped: false, db_type };
};

// === Dev account helpers ===

/** Input to `seed_dev_account`. */
export interface SeedDevAccountInput {
	/**
	 * Account username, stored lowercased, as the `account_username_lowercase`
	 * CHECK requires. Its length and grammar (`Username`) are not checked, but
	 * one holding `@` is refused (`assert_username_not_email_shaped`).
	 */
	username: string;
	/** Account password, hashed as given — the password policy is bypassed. */
	password: string;
	/** Roles to grant via role_grant (idempotent). */
	roles?: ReadonlyArray<string>;
}

/** Result of `seed_dev_account`. */
export interface SeedDevAccountResult {
	account_id: string;
	actor_id: string;
	/** True if a new account was created; false if one already existed. */
	created: boolean;
}

/** Dependencies for `seed_dev_account`. */
export interface SeedDevAccountDeps extends QueryDeps {
	/** Password hasher (e.g., `argon2_password_deps.hash_password`). */
	hash_password: (password: string) => Promise<string>;
}

/**
 * Seed a development test account, bypassing the username and password
 * policy: the username is stored lowercased, for the account and its actor's
 * `name`, its length and grammar unchecked but for `@`, which it refuses, and
 * the password is hashed as given.
 *
 * Idempotent by username, compared case-insensitively — if an account with
 * the given username already exists, reuses it and only reconciles the
 * requested role grants. Never updates an existing password (rerun would
 * silently rotate it).
 *
 * Flips `bootstrap_lock` in the same transaction as its writes, as a real
 * bootstrap and `bootstrap_test_keeper` do: a database holding an account
 * never reads as open for bootstrap, so the lock stays the single signal
 * production trusts. Seed after bootstrapping, or seed the keeper itself — a
 * keeper seeded while a server runs reaches its daemon-token leg after a
 * restart, which resolves the keeper once at startup. A seed that leaves the
 * database with no live keeper or no live admin logs a `warn`: bootstrap is
 * closed, so nothing will grant either, until an account is seeded with the
 * missing role or the database is reset.
 *
 * Intended for a dev setup task — do not call in production.
 *
 * @mutates database - inserts an account/actor pair when missing, grants any requested role role_grants, and flips `bootstrap_lock.bootstrapped`
 * @throws Error if the username contains `@` (it could equal another account's email, which the login lookup matches too)
 * @throws Error if an existing account is found without an associated actor row
 */
export const seed_dev_account = async (
	deps: SeedDevAccountDeps,
	input: SeedDevAccountInput,
	options?: { log?: SetupLogger }
): Promise<SeedDevAccountResult> => {
	const log = options?.log ?? default_setup_logger;
	assert_username_not_email_shaped(input.username);
	const username = input.username.toLowerCase();

	const { missing_roles, ...seeded } = await deps.db.transaction(async (tx) => {
		const query_deps: QueryDeps = { db: tx };
		await tx.query(
			'UPDATE bootstrap_lock SET bootstrapped = true WHERE id = 1 AND bootstrapped = false'
		);

		const resolve_account = async () => {
			const existing = await query_account_by_username(query_deps, username);
			if (existing) {
				const actors = await query_actors_by_account(query_deps, existing.id);
				if (actors.length === 0) {
					log.error(`dev account '${input.username}' exists but has no actor`);
					throw new Error(`dev account '${input.username}' has no actor`);
				}
				// Dev seed is single-actor by construction; pick the first.
				return { account_id: existing.id, actor_id: actors[0]!.id, created: false };
			}
			const { account, actor } = await query_create_account_with_actor(query_deps, {
				username,
				password_hash: await deps.hash_password(input.password)
			});
			return { account_id: account.id, actor_id: actor.id, created: true };
		};
		const account = await resolve_account();

		for (const role of input.roles ?? []) {
			await query_create_role_grant(query_deps, {
				actor_id: account.actor_id,
				role,
				granted_by: null,
				expires_at: null
			});
		}

		// read in the transaction, after the grants, so it sees the state the seed commits
		const missing_roles: Array<string> = [];
		for (const role of BUILTIN_ROLES) {
			if ((await query_role_grant_find_account_id_for_role(query_deps, role)) === null) {
				missing_roles.push(role);
			}
		}
		return { ...account, missing_roles };
	});
	if (seeded.created) {
		log.ok(`Seeded dev account '${input.username}'`);
	} else {
		log.skip(`Dev account '${input.username}' already exists`);
	}
	if (missing_roles.length > 0) {
		log.warn(
			`bootstrap is closed and no live account holds the ${missing_roles.map((r) => `'${r}'`).join(' or ')} role — bootstrap refuses, so nothing will grant it; seed an account with roles: [${BUILTIN_ROLES.map((r) => `'${r}'`).join(', ')}] or reset the database`
		);
	}
	return seeded;
};
