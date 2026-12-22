/**
 * Tests for dev/setup.ts — the read helpers, `setup_env_file`, the bootstrap
 * token, and the database helpers over fake `createdb` / `dropdb` program factories.
 *
 * @module
 */

import { test, describe, assert, vi, afterEach } from 'vitest';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';
import { mkdir, readdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fs, type FsDir } from '@fuzdev/gro/fs.ts';
import { spawn } from '@fuzdev/gro/spawn.ts';

import {
	create_database,
	find_postgres_programs,
	generate_cookie_key,
	read_env_vars,
	reset_database,
	reset_bootstrap_token,
	setup_bootstrap_token,
	setup_env_file,
	type SetupLogger
} from '#lib/dev/setup.ts';
import { create_keyring } from '#lib/auth/keyring.ts';
import { parse_dotenv } from '#lib/env/dotenv.ts';
import type { DirPath, DirRead, DirRemove, DirWrite } from '#lib/runtime/dir.ts';
import {
	create_mock_program,
	create_mock_program_factory,
	mock_program_exit,
	type MockProgramFactory
} from '#lib/runtime/mock.ts';
import { create_mock_dir } from '#lib/runtime/mock_dir.ts';
import type { ProgramOutput } from '#lib/runtime/deps.ts';

const silent_log: SetupLogger = { ok: () => {}, skip: () => {}, warn: () => {}, error: () => {} };

/** A logger recording each line as `[level] msg`. */
const create_recording_log = (): SetupLogger & { lines: Array<string> } => {
	const lines: Array<string> = [];
	return {
		lines,
		ok: (msg) => lines.push(`[ok] ${msg}`),
		skip: (msg) => lines.push(`[skip] ${msg}`),
		warn: (msg) => lines.push(`[warn] ${msg}`),
		error: (msg) => lines.push(`[error] ${msg}`)
	};
};

/** Run `fn` with a gro handle on a fresh temp dir, removed afterwards. */
const with_temp_dir = async (fn: (dir: FsDir) => Promise<void>): Promise<void> => {
	await using dir = await fs.temp_dir('fuz_setup_');
	await fn(dir);
};

/** A value `String.replace` would splice and an unquoted write would truncate. */
const TRICKY_DATABASE_URL = `postgres://app:p$'a$&s$\`s "q" #x@localhost:5432/app db`;

describe('setup_env_file', () => {
	test('creates from the example: generates the cookie key, writes replacements verbatim', async () => {
		await with_temp_dir(async (dir) => {
			const example = join(dir.path, '.env.example');
			const env_path = join(dir.path, '.env');
			await writeFile(
				example,
				'# app env\nNODE_ENV=development\nSECRET_FUZ_COOKIE_KEYS=\nDATABASE_URL=\nUNSET_KEY=\n'
			);
			const result = await setup_env_file(dir, '.env', '.env.example', {
				replacements: { DATABASE_URL: async () => TRICKY_DATABASE_URL },
				log: silent_log
			});
			assert.deepStrictEqual(result, { created: true, updated: true, path: '.env' });

			const content = await readFile(env_path, 'utf-8');
			const env = parse_dotenv(content);
			assert.strictEqual(env.DATABASE_URL, TRICKY_DATABASE_URL);
			assert.strictEqual(env.NODE_ENV, 'development');
			assert.strictEqual(env.UNSET_KEY, '', 'a key with no generator is left empty');
			assert.match(env.SECRET_FUZ_COOKIE_KEYS!, /^[0-9a-f]{64}$/);
			assert.ok(
				create_keyring(env.SECRET_FUZ_COOKIE_KEYS).ok,
				'the generated key is a valid keyring'
			);
			assert.ok(content.startsWith('# app env\nNODE_ENV=development\n'));
			assert.strictEqual((await stat(env_path)).mode & 0o777, 0o600);
		});
	});

	test('backfills only empty values in an existing file, then is a no-op', async () => {
		await with_temp_dir(async (dir) => {
			const env_path = join(dir.path, '.env');
			await writeFile(
				env_path,
				'SECRET_FUZ_COOKIE_KEYS=existing_key_that_is_at_least_32_chars\nDATABASE_URL= # fill me\n'
			);
			const options = {
				replacements: {
					DATABASE_URL: async () => TRICKY_DATABASE_URL,
					NOT_IN_FILE: async () => 'never written'
				},
				log: silent_log
			};
			const first = await setup_env_file(dir, '.env', 'unused', options);
			assert.deepStrictEqual(first, { created: false, updated: true, path: '.env' });
			const content = await readFile(env_path, 'utf-8');
			assert.deepStrictEqual(parse_dotenv(content), {
				SECRET_FUZ_COOKIE_KEYS: 'existing_key_that_is_at_least_32_chars',
				DATABASE_URL: TRICKY_DATABASE_URL
			});
			assert.ok(content.includes(' # fill me'), 'the inline comment is kept');

			const second = await setup_env_file(dir, '.env', 'unused', options);
			assert.deepStrictEqual(second, { created: false, updated: false, path: '.env' });
			assert.strictEqual(await readFile(env_path, 'utf-8'), content);
		});
	});
});

describe('setup_env_file - the files it refuses', () => {
	test('an env file that links out of the directory, its target untouched', async () => {
		await with_temp_dir(async (dir) => {
			const outside = join(dir.path, 'outside');
			await writeFile(outside, 'SECRET_FUZ_COOKIE_KEYS=\n');
			await mkdir(join(dir.path, 'project'));
			await symlink(outside, join(dir.path, 'project/.env'));
			await assert_rejects(
				() => setup_env_file(dir.dir('project'), '.env', 'unused', { log: silent_log }),
				/outside_root/
			);
			assert.strictEqual(await readFile(outside, 'utf-8'), 'SECRET_FUZ_COOKIE_KEYS=\n');
		});
	});

	test('neither the env file nor its example exists', async () => {
		const dir = create_mock_dir();
		await assert_rejects(
			() => setup_env_file(dir, '.env', '.env.example', { log: silent_log }),
			/not_found/
		);
		assert.strictEqual(dir.mock_files.size, 0);
	});
});

describe('generate_cookie_key', () => {
	test('is 32 random bytes in hex, never containing the `__` key separator', () => {
		const key = generate_cookie_key();
		assert.match(key, /^[0-9a-f]{64}$/);
		assert.notStrictEqual(generate_cookie_key(), key);
	});
});

describe('setup_bootstrap_token', () => {
	test('writes 32 random bytes as 64 lowercase hex + LF at mode 0600 in a new 0700 directory', async () => {
		await with_temp_dir(async (dir) => {
			const result = await setup_bootstrap_token({ dir, path: 'home/.app' }, { log: silent_log });
			const state_dir = join(dir.path, 'home/.app');
			const token_path = join(state_dir, 'secret_bootstrap_token');
			assert.deepStrictEqual(result, { created: true, token_path });
			assert.match(await readFile(token_path, 'utf-8'), /^[0-9a-f]{64}\n$/);
			assert.strictEqual((await stat(token_path)).mode & 0o777, 0o600);
			assert.strictEqual((await stat(state_dir)).mode & 0o777, 0o700);
			// the atomic write leaves no temp file beside the token
			assert.deepStrictEqual(await readdir(state_dir), ['secret_bootstrap_token']);
		});
	});

	test('every directory it creates is 0700 from the start', async () => {
		await with_temp_dir(async (dir) => {
			await setup_bootstrap_token({ dir, path: 'a/b/' }, { log: silent_log });
			for (const path of ['a', 'a/b']) {
				assert.strictEqual((await stat(join(dir.path, path))).mode & 0o777, 0o700, path);
			}
			assert.deepStrictEqual(await readdir(dir.path), ['a']);
		});
		// one mkdir makes them all with the mode, never a looser one then a set_mode
		const dir = create_mock_dir();
		const calls: Array<unknown> = [];
		const { mkdir, set_mode } = dir;
		dir.mkdir = (path, options) => {
			calls.push([path, options]);
			return mkdir(path, options);
		};
		dir.set_mode = (path, mode) => {
			calls.push(['set_mode', path]);
			return set_mode(path, mode);
		};
		await setup_bootstrap_token({ dir, path: 'a/b' }, { log: silent_log });
		assert.deepStrictEqual(calls, [['a/b', { recursive: true, mode: 0o700 }]]);
		assert.deepStrictEqual(
			[...dir.mock_modes].sort(([a], [b]) => a.localeCompare(b)),
			[
				['a', 0o700],
				['a/b', 0o700],
				['a/b/secret_bootstrap_token', 0o600]
			]
		);
	});

	test("the handle's own directory works, and an existing one keeps its mode", async () => {
		await with_temp_dir(async (dir) => {
			await dir.mkdir('state');
			await dir.set_mode('state', 0o750);
			const state_dir = { dir: dir.dir('state'), path: '' };
			const result = await setup_bootstrap_token(state_dir, { log: silent_log });
			assert.deepStrictEqual(result, {
				created: true,
				token_path: join(dir.path, 'state/secret_bootstrap_token')
			});
			assert.strictEqual((await stat(join(dir.path, 'state'))).mode & 0o777, 0o750);
		});
	});

	test('keeps an existing token; reset mints a fresh one; the log names the real path', async () => {
		await with_temp_dir(async (dir) => {
			const log = create_recording_log();
			const state_dir = { dir, path: '.app' };
			const token_path = join(dir.path, '.app/secret_bootstrap_token');
			await setup_bootstrap_token(state_dir, { log });
			const first = await readFile(token_path, 'utf-8');

			const kept = await setup_bootstrap_token(state_dir, { log });
			assert.deepStrictEqual(kept, { created: false, token_path });
			assert.strictEqual(await readFile(token_path, 'utf-8'), first);

			const reset = await reset_bootstrap_token(state_dir, { log });
			assert.deepStrictEqual(reset, { created: true, token_path });
			const second = await readFile(token_path, 'utf-8');
			assert.match(second, /^[0-9a-f]{64}\n$/);
			assert.notStrictEqual(second, first);
			assert.deepStrictEqual(await readdir(join(dir.path, '.app')), ['secret_bootstrap_token']);
			assert.deepStrictEqual(log.lines, [
				`[ok] Created ${token_path} (one-shot, deleted after first use)`,
				`[skip] ${token_path} already exists`,
				`[ok] Removed existing ${token_path}`,
				`[ok] Created ${token_path} (one-shot, deleted after first use)`
			]);
		});
	});

	test('renames the token into place', async () => {
		const dir = create_mock_dir();
		const renamed: Array<string> = [];
		const { rename } = dir;
		const state_dir: DirPath<DirRead & DirWrite & DirRemove> = {
			dir: {
				...dir,
				rename: async (from, to) => {
					renamed.push(to);
					await rename(from, to);
				}
			},
			path: '.app'
		};
		await setup_bootstrap_token(state_dir, { log: silent_log });
		// the state directory is made at its own name, so only the token renames
		assert.deepStrictEqual(renamed, ['.app/secret_bootstrap_token']);
	});
});

describe('read_env_vars', () => {
	const read = (content: string, names: Array<string>) =>
		read_env_vars(create_mock_dir({ '.env': content }), '.env', names);

	test('returns only the names asked for, from one read', async () => {
		const dir = create_mock_dir({
			'.env': 'FOO=bar\nSECRET=s\nDATABASE_URL=postgres://host:5432/db'
		});
		let reads = 0;
		const { read_text_if_exists } = dir;
		dir.read_text_if_exists = (path) => {
			reads++;
			return read_text_if_exists(path);
		};
		assert.deepStrictEqual(await read_env_vars(dir, '.env', ['DATABASE_URL', 'FOO', 'NOPE']), {
			DATABASE_URL: 'postgres://host:5432/db',
			FOO: 'bar'
		});
		assert.strictEqual(reads, 1);
	});

	test('tokenizes like the shared parser: quotes, `export `, inline comments', async () => {
		assert.deepStrictEqual(
			await read('FOO="quoted value"\nexport DB=postgres://host/db # primary', ['FOO', 'DB']),
			{ FOO: 'quoted value', DB: 'postgres://host/db' }
		);
	});

	test('an explicitly empty value is an empty string, not absent', async () => {
		assert.deepStrictEqual(await read('FOO=', ['FOO']), { FOO: '' });
	});

	test('a name only on the prototype is never read', async () => {
		assert.deepStrictEqual(await read('FOO=bar', ['constructor', 'toString']), {});
	});

	test('an absent file reads as no values', async () => {
		assert.deepStrictEqual(await read_env_vars(create_mock_dir(), '.env', ['FOO']), {});
	});

	test('propagates a read error other than the file not existing', async () => {
		const dir = {
			read_text_if_exists: (): Promise<string | null> =>
				Promise.reject(new Error('permission denied'))
		};
		await assert_rejects(() => read_env_vars(dir, '.env', ['FOO']), /permission denied/);
	});
});

/** A clean exit, an already-exists refusal, and the non-exit endings. */
const CREATEDB_EXISTS = mock_program_exit(
	1,
	'createdb: error: database creation failed: ERROR:  database "app" already exists'
);
const TIMED_OUT: ProgramOutput = {
	kind: 'timed_out',
	code: null,
	signal: 'SIGTERM',
	stdout: '',
	stderr: ''
};
const SIGNALED: ProgramOutput = { kind: 'signaled', signal: 'SIGKILL', stdout: '', stderr: '' };
const NO_PASSWORD_SUPPLIED = mock_program_exit(
	2,
	'createdb: error: connection to server at "localhost" (127.0.0.1), port 5432 failed: fe_sendauth: no password supplied'
);

/** A factory over a fake program answering `respond`. */
const factory_of = (respond?: Parameters<typeof create_mock_program>[0]) =>
	create_mock_program_factory(create_mock_program(respond));

/** The calls the program a factory hands out has seen. */
const calls_of = (factory: MockProgramFactory) => factory.program?.calls ?? [];

describe('find_postgres_programs', () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	test('looks up each program when its factory is called, null when missing', () => {
		const found: Array<string> = [];
		const programs = find_postgres_programs({
			find: (name) => {
				found.push(name);
				return null;
			}
		});
		assert.deepStrictEqual(found, []);
		assert.isNull(programs.createdb({}));
		assert.isNull(programs.dropdb({}));
		assert.deepStrictEqual(found, ['createdb', 'dropdb']);
	});

	test("takes gro's spawn", () => {
		const programs = find_postgres_programs(spawn);
		// whether or not PostgreSQL is installed here
		const createdb = programs.createdb({});
		assert.ok(createdb === null || typeof createdb.out === 'function');
	});

	test("the host's PG* reach the program, and the helper's env wins over them", async () => {
		vi.stubEnv('PGHOST', 'host_from_env');
		vi.stubEnv('PGPASSWORD', 'password_from_env');
		vi.stubEnv('UNRELATED_SECRET', 'not forwarded');
		// gro's own `find` and environment rules, over a program that prints what it sees
		const programs = find_postgres_programs({
			find: (_name, options) => spawn.find('env', options)
		});
		for (const make of [programs.createdb, programs.dropdb]) {
			for (const [env, password] of [
				[{ PGPASSWORD: 'password_from_url' }, 'password_from_url'],
				[{}, 'password_from_env']
			] as const) {
				const program = make(env);
				assert.ok(program);
				const { stdout } = await program.out([]);
				const lines = stdout.split('\n');
				assert.include(lines, 'PGHOST=host_from_env');
				assert.include(lines, `PGPASSWORD=${password}`);
				assert.notInclude(stdout, 'UNRELATED_SECRET');
			}
		}
	});
});

describe('create_database', () => {
	test('creates the database on the server the URL names, its password in the environment', async () => {
		const createdb = factory_of();
		const log = create_recording_log();
		const result = await create_database(
			{ createdb },
			'postgresql://role:s%40cret@db.local:5433/app?sslmode=require',
			{ log }
		);
		assert.deepStrictEqual(result, { kind: 'created', database: 'app' });
		assert.deepStrictEqual(createdb.envs, [{ PGPASSWORD: 's@cret' }]);
		assert.deepStrictEqual(calls_of(createdb), [
			[
				'--no-password',
				'--maintenance-db=postgresql://role@db.local:5433/postgres?sslmode=require',
				'--',
				'app'
			]
		]);
		assert.deepStrictEqual(log.lines, ['[ok] Created app database']);
	});

	test('a URL with no password makes the program with no extra environment', async () => {
		const createdb = factory_of();
		await create_database({ createdb }, 'postgres://localhost/app', { log: silent_log });
		assert.deepStrictEqual(createdb.envs, [{}]);
	});

	test('the password never reaches argv, the log, or the result, on any path', async () => {
		const password = 'Hunter2-unique-p4ss';
		const encoded = encodeURIComponent(password);
		for (const [output, url] of [
			[mock_program_exit(0), `postgres://u:${encoded}@h/app`],
			[CREATEDB_EXISTS, `postgres://u:${encoded}@h/app`],
			[
				mock_program_exit(1, 'password authentication failed for user "u"'),
				`postgres://h/app?password=${encoded}`
			],
			[TIMED_OUT, `postgres://u:x@h/app?sslmode=disable&password=${encoded}`]
		] as const) {
			const createdb = factory_of(() => output);
			const log = create_recording_log();
			const result = await create_database({ createdb }, url, { log });
			const seen = JSON.stringify([calls_of(createdb), log.lines, result]);
			assert.notInclude(seen, password, url);
			assert.notInclude(seen, encoded, url);
			assert.deepStrictEqual(createdb.envs, [{ PGPASSWORD: password }], url);
		}
	});

	test('query parameters reach createdb with their encoding intact', async () => {
		// libpq decodes only percent-escapes, so a space re-encoded as `+` would arrive as a plus
		const createdb = factory_of();
		await create_database(
			{ createdb },
			'postgres://h/app?options=-c%20search_path%3Dapp&host=/run/a%20b&password=pw',
			{ log: silent_log }
		);
		assert.strictEqual(
			calls_of(createdb)[0]![1],
			'--maintenance-db=postgres://h/postgres?options=-c%20search_path%3Dapp&host=/run/a%20b'
		);
		assert.deepStrictEqual(createdb.envs, [{ PGPASSWORD: 'pw' }]);
	});

	test('a database named postgres is created through template1', async () => {
		const createdb = factory_of();
		await create_database({ createdb }, 'postgres://h/postgres', { log: silent_log });
		assert.strictEqual(calls_of(createdb)[0]![1], '--maintenance-db=postgres://h/template1');
	});

	test('a database name that looks like a flag stays an operand', async () => {
		const createdb = factory_of();
		await create_database({ createdb }, 'postgres://localhost/-x', { log: silent_log });
		assert.deepStrictEqual(calls_of(createdb)[0]!.slice(-2), ['--', '-x']);
	});

	test('an existing database is the quiet success case', async () => {
		const createdb = factory_of(() => CREATEDB_EXISTS);
		const log = create_recording_log();
		const result = await create_database({ createdb }, 'postgres://localhost/app', { log });
		assert.deepStrictEqual(result, { kind: 'exists', database: 'app' });
		assert.deepStrictEqual(log.lines, ['[skip] app database already exists']);
	});

	test('any other failure is reported with its stderr, not as already existing', async () => {
		const createdb = factory_of(() =>
			mock_program_exit(1, 'createdb: error: permission denied to create database\n')
		);
		const log = create_recording_log();
		const result = await create_database({ createdb }, 'postgres://localhost/app', { log });
		assert.strictEqual(result.kind, 'failed');
		assert.deepStrictEqual(log.lines, [
			'[error] Failed to create database app: createdb: error: permission denied to create database'
		]);
	});

	test('a server wanting a password the URL lacks gets the hint', async () => {
		const result = await create_database(
			{ createdb: factory_of(() => NO_PASSWORD_SUPPLIED) },
			'postgres://localhost/app',
			{ log: silent_log }
		);
		assert.ok(result.kind === 'failed');
		assert.include(result.message, 'DATABASE_URL has no password');
	});

	test('no hint when the URL carried the password, or the failure is not about one', async () => {
		for (const [output, url] of [
			[
				mock_program_exit(1, 'password authentication failed for user "u"'),
				'postgres://u:pw@h/app'
			],
			[mock_program_exit(1, 'permission denied to create database'), 'postgres://h/app']
		] as const) {
			const result = await create_database({ createdb: factory_of(() => output) }, url, {
				log: silent_log
			});
			assert.ok(result.kind === 'failed');
			assert.notInclude(result.message, 'DATABASE_URL has no password', url);
		}
	});

	test('a password with a malformed percent-escape fails before anything runs', async () => {
		const createdb = factory_of();
		const result = await create_database({ createdb }, 'postgres://u:p%ZZ@h/app', {
			log: silent_log
		});
		assert.deepStrictEqual(result, {
			kind: 'failed',
			message: "DATABASE_URL's password has a malformed percent-escape"
		});
		assert.deepStrictEqual(createdb.envs, []);
	});

	test('a timeout or a signal is a failure that says how it ended', async () => {
		for (const [output, expected] of [
			[TIMED_OUT, 'timed out'],
			[SIGNALED, 'ended by SIGKILL'],
			[mock_program_exit(3), 'exited with code 3']
		] as const) {
			const result = await create_database(
				{ createdb: factory_of(() => output) },
				'postgres://localhost/app',
				{ log: silent_log }
			);
			assert.deepStrictEqual(result, {
				kind: 'failed',
				message: `Failed to create database app: ${expected}`
			});
		}
	});

	test('no createdb installed is skipped with the install hint', async () => {
		const log = create_recording_log();
		const result = await create_database(
			{ createdb: create_mock_program_factory(null) },
			'postgres://localhost/app',
			{ log }
		);
		assert.strictEqual(result.kind, 'skipped');
		assert.strictEqual(log.lines.length, 1);
		assert.match(log.lines[0]!, /^\[skip\] createdb not found — install PostgreSQL/);
	});

	test('a URL that is not Postgres makes and runs nothing', async () => {
		for (const [url, db_type] of [
			['file:///tmp/pglite', 'pglite'],
			['memory://', 'memory'],
			['', 'none'],
			['mysql://localhost/app', 'none']
		] as const) {
			const createdb = factory_of();
			const result = await create_database({ createdb }, url, { log: silent_log });
			assert.strictEqual(result.kind, 'skipped', url);
			assert.ok(result.kind === 'skipped' && result.db_type === db_type, url);
			assert.deepStrictEqual(createdb.envs, [], url);
		}
	});

	test('a Postgres URL naming no database runs nothing', async () => {
		const createdb = factory_of();
		const result = await create_database({ createdb }, 'postgres://localhost', {
			log: silent_log
		});
		assert.strictEqual(result.kind, 'failed');
		assert.deepStrictEqual(createdb.envs, []);
	});

	test('a createdb that cannot start throws', async () => {
		const createdb = factory_of(() => {
			throw new Error('launch_failed');
		});
		await assert_rejects(
			() => create_database({ createdb }, 'postgres://localhost/app', { log: silent_log }),
			/launch_failed/
		);
	});
});

describe('reset_database', () => {
	/** A PGlite remover no reset of another kind of database may call. */
	const unused = {
		remove_pglite_data_dir: () => Promise.reject(new Error('remove must not be called'))
	};

	test('drops and recreates on the server the URL names, its password in the environment', async () => {
		const createdb = factory_of();
		const dropdb = factory_of();
		const log = create_recording_log();
		const result = await reset_database(
			{ ...unused, createdb, dropdb },
			'postgres://role:secret@db.local:5433/app',
			{ log }
		);
		assert.deepStrictEqual(result, { reset: true, skipped: false, db_type: 'postgres' });
		const maintenance_db = '--maintenance-db=postgres://role@db.local:5433/postgres';
		assert.deepStrictEqual(calls_of(dropdb), [
			['--if-exists', '--no-password', maintenance_db, '--', 'app']
		]);
		assert.deepStrictEqual(calls_of(createdb), [['--no-password', maintenance_db, '--', 'app']]);
		assert.deepStrictEqual(dropdb.envs, [{ PGPASSWORD: 'secret' }]);
		assert.deepStrictEqual(createdb.envs, [{ PGPASSWORD: 'secret' }]);
		assert.notInclude(JSON.stringify([calls_of(dropdb), calls_of(createdb), log.lines]), 'secret');
		assert.deepStrictEqual(log.lines, ['[ok] Dropped database: app', '[ok] Created database: app']);
	});

	test('a database named postgres is dropped and created through template1', async () => {
		const createdb = factory_of();
		const dropdb = factory_of();
		await reset_database({ ...unused, createdb, dropdb }, 'postgres://h/postgres', {
			log: silent_log
		});
		assert.strictEqual(calls_of(dropdb)[0]![2], '--maintenance-db=postgres://h/template1');
		assert.strictEqual(calls_of(createdb)[0]![1], '--maintenance-db=postgres://h/template1');
	});

	test('a failed drop stops before createdb', async () => {
		const createdb = factory_of();
		const dropdb = factory_of(() =>
			mock_program_exit(1, 'dropdb: error: database "app" is being accessed by other users')
		);
		const log = create_recording_log();
		const result = await reset_database(
			{ ...unused, createdb, dropdb },
			'postgres://localhost/app',
			{ log }
		);
		assert.deepStrictEqual(result, { reset: false, skipped: false, db_type: 'postgres' });
		assert.deepStrictEqual(calls_of(createdb), []);
		assert.deepStrictEqual(log.lines, [
			'[error] Failed to drop database: dropdb: error: database "app" is being accessed by other users'
		]);
	});

	test('a failed or timed-out create is not a reset', async () => {
		for (const output of [mock_program_exit(1, 'boom'), TIMED_OUT, SIGNALED]) {
			const result = await reset_database(
				{ ...unused, createdb: factory_of(() => output), dropdb: factory_of() },
				'postgres://localhost/app',
				{ log: silent_log }
			);
			assert.deepStrictEqual(result, { reset: false, skipped: false, db_type: 'postgres' });
		}
	});

	test('a missing program fails before anything runs', async () => {
		for (const [has_createdb, has_dropdb, missing] of [
			[true, false, 'dropdb'],
			[false, true, 'createdb'],
			[false, false, 'dropdb and createdb']
		] as const) {
			const program = create_mock_program();
			const log = create_recording_log();
			const result = await reset_database(
				{
					...unused,
					createdb: create_mock_program_factory(has_createdb ? program : null),
					dropdb: create_mock_program_factory(has_dropdb ? program : null)
				},
				'postgres://localhost/app',
				{ log }
			);
			assert.deepStrictEqual(result, { reset: false, skipped: false, db_type: 'postgres' });
			assert.deepStrictEqual(program.calls, []);
			assert.deepStrictEqual(log.lines, [
				`[error] ${missing} not found — install PostgreSQL to reset a Postgres database`
			]);
		}
	});

	test('a file:// URL runs only the PGlite remover the root gave', async () => {
		const programs = { createdb: factory_of(), dropdb: factory_of() };
		const log = create_recording_log();
		let removals = 0;
		const remove_pglite_data_dir = async () => {
			removals++;
		};
		const result = await reset_database(
			{ ...programs, remove_pglite_data_dir },
			'file:///data/pglite',
			{
				log
			}
		);
		assert.deepStrictEqual(result, { reset: true, skipped: false, db_type: 'pglite' });
		assert.strictEqual(removals, 1);
		assert.deepStrictEqual([...programs.createdb.envs, ...programs.dropdb.envs], []);
		assert.deepStrictEqual(log.lines, ['[ok] Removed the PGlite data directory']);

		// an app that names none
		assert.deepStrictEqual(
			await reset_database({ ...programs, remove_pglite_data_dir: null }, 'file:///data/pglite', {
				log: silent_log
			}),
			{ reset: false, skipped: true, db_type: 'pglite' }
		);
	});

	test('a remover that refuses, as gro refuses the project, fails the reset', async () => {
		const programs = { createdb: factory_of(), dropdb: factory_of() };
		const remove_pglite_data_dir = () => Promise.reject(new Error('io_error: /project'));
		await assert_rejects(
			() =>
				reset_database({ ...programs, remove_pglite_data_dir }, 'file:///project', {
					log: silent_log
				}),
			/io_error/
		);
	});

	test('memory, empty, and unsupported URLs make and run nothing', async () => {
		for (const [url, expected] of [
			['memory://', { reset: false, skipped: true, db_type: 'memory' }],
			['', { reset: false, skipped: true, db_type: 'none' }],
			['pglite', { reset: false, skipped: false, db_type: 'none' }],
			['mysql://localhost/app', { reset: false, skipped: false, db_type: 'none' }]
		] as const) {
			const programs = { createdb: factory_of(), dropdb: factory_of() };
			const result = await reset_database({ ...unused, ...programs }, url, {
				log: silent_log
			});
			assert.deepStrictEqual(result, expected, url);
			assert.deepStrictEqual([...programs.createdb.envs, ...programs.dropdb.envs], [], url);
		}
	});

	test('a Postgres URL naming no database runs nothing', async () => {
		const programs = { createdb: factory_of(), dropdb: factory_of() };
		const result = await reset_database({ ...unused, ...programs }, 'postgres://localhost', {
			log: silent_log
		});
		assert.deepStrictEqual(result, { reset: false, skipped: false, db_type: 'postgres' });
		assert.deepStrictEqual([...programs.createdb.envs, ...programs.dropdb.envs], []);
	});
});
