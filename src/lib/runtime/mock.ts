import type {
	ProcessProbe,
	Program,
	ProgramFactory,
	ProgramOutput,
	RuntimeDeps,
	StatResult
} from './deps.ts';
import {
	assert_secure_link_count,
	assert_secure_mode,
	assert_secure_owner,
	assert_secure_size
} from './secure_file.ts';
import { assert_process_id } from './process_id.ts';

/* eslint-disable @typescript-eslint/require-await */

/** The effective uid the mock reads as, and the owner of a file with no `mock_fs_owners` entry. */
export const MOCK_READER_UID = 1000;

/** Mock `RuntimeDeps` with observable state for assertions. */
export interface MockRuntime extends RuntimeDeps {
	mock_env: Map<string, string>;
	/**
	 * Text files, content by path. A test that seeds a file sets it here or in
	 * `mock_fs_bytes`, not in both.
	 */
	mock_fs: Map<string, string>;
	/** Binary files, bytes by path. */
	mock_fs_bytes: Map<string, Uint8Array>;
	/**
	 * POSIX modes by path. `write_text_file`'s `mode` option records one when the
	 * write creates the file, and a test can set one. A file with no entry reads
	 * as `0o644`, which `read_secure_file` refuses.
	 */
	mock_fs_modes: Map<string, number>;
	/**
	 * Link counts by path, which `read_secure_file` checks with
	 * `require_single_link`. A file with no entry has one link.
	 */
	mock_fs_links: Map<string, number>;
	/**
	 * Owner uids by path, which `read_secure_file` checks. A file with no entry is
	 * the reader's, `MOCK_READER_UID`.
	 */
	mock_fs_owners: Map<string, number>;
	/**
	 * Directories by path. Only `mkdir` or a test adds one, so the parent of a
	 * written file has no entry and `stat` answers `null` for it.
	 */
	mock_dirs: Set<string>;
	/** Exit calls recorded (exit codes). */
	exit_calls: Array<number>;
	/**
	 * Processes `probe_process` finds (pid -> probe). A pid with no entry is
	 * `'not_found'`.
	 */
	mock_processes: Map<number, Exclude<ProcessProbe, 'not_found'>>;
	fetch_calls: Array<{ input: string | URL | Request; init?: RequestInit }>;
	/**
	 * Fetch responses by a substring of the URL. The first match in insertion order
	 * answers, with a clone.
	 */
	mock_fetch_responses: Map<string, Response>;
}

/**
 * Delete every key of `entries` that starts with `prefix` — the children a
 * recursive remove takes with it, in each map the mock keeps by path.
 *
 * @mutates entries - deletes the matching keys
 */
const delete_under_prefix = (
	entries: { keys: () => Iterable<string>; delete: (key: string) => boolean },
	prefix: string
): void => {
	for (const key of entries.keys()) {
		if (key.startsWith(prefix)) entries.delete(key);
	}
};

/**
 * Create a mock `RuntimeDeps` for testing.
 *
 * The mock `exit` records the code on `exit_calls` and throws `MockExitError`
 * (so the never-returning contract holds in tests). `fetch` throws `TypeError`
 * when no `mock_fetch_responses` pattern matches the request URL. `warn` discards
 * its arguments.
 *
 * The file system is looser than a disk, so a test can pass where a real runtime
 * throws. A write needs no parent directory, `mkdir` accepts a directory that
 * exists, and `remove` and `rename` accept a missing path. `remove` takes a
 * directory without `recursive` and leaves what is beneath it. Renaming a
 * directory does nothing.
 *
 * @example
 * ```ts
 * const runtime = create_mock_runtime(['apply', 'zap.ts']);
 * runtime.mock_env.set('HOME', '/home/test');
 * runtime.mock_fs.set('/home/test/.app/config.json', '{}');
 *
 * // `some_function` ends with `runtime.exit(0)`
 * await assert_rejects(() => some_function(runtime), /exit\(0\)/);
 *
 * assert.deepStrictEqual(runtime.exit_calls, [0]);
 * ```
 */
export const create_mock_runtime = (args: Array<string> = []): MockRuntime => {
	const mock_env: Map<string, string> = new Map();
	const mock_fs: Map<string, string> = new Map();
	const mock_fs_bytes: Map<string, Uint8Array> = new Map();
	const mock_fs_modes: Map<string, number> = new Map();
	const mock_fs_links: Map<string, number> = new Map();
	const mock_fs_owners: Map<string, number> = new Map();
	const mock_dirs: Set<string> = new Set();
	const exit_calls: Array<number> = [];
	const mock_processes: Map<number, Exclude<ProcessProbe, 'not_found'>> = new Map();
	const fetch_calls: Array<{ input: string | URL | Request; init?: RequestInit }> = [];
	const mock_fetch_responses: Map<string, Response> = new Map();

	const is_file = (path: string): boolean => mock_fs.has(path) || mock_fs_bytes.has(path);

	/** Throws node's `EISDIR` when `path` is a directory. */
	const assert_not_directory = (path: string): void => {
		if (!mock_dirs.has(path)) return;
		const error: NodeJS.ErrnoException = new Error(
			`EISDIR: illegal operation on a directory: ${path}`
		);
		error.code = 'EISDIR';
		throw error;
	};

	const runtime: MockRuntime = {
		args,
		mock_env,
		mock_fs,
		mock_fs_bytes,
		mock_fs_modes,
		mock_fs_links,
		mock_fs_owners,
		mock_dirs,
		exit_calls,
		mock_processes,
		fetch_calls,
		mock_fetch_responses,

		// === Environment ===
		env_get: (name) => mock_env.get(name),
		env_set: (name, value) => {
			mock_env.set(name, value);
		},
		env_all: () => Object.fromEntries(mock_env),

		// === Process ===
		cwd: () => '/mock/cwd',
		exit: (code) => {
			exit_calls.push(code);
			throw new MockExitError(code);
		},
		probe_process: (pid) => {
			assert_process_id(pid);
			return mock_processes.get(pid) ?? 'not_found';
		},

		// === Local File System ===
		stat: async (path): Promise<StatResult | null> => {
			const bytes = mock_fs_bytes.get(path);
			if (bytes !== undefined) {
				return { is_file: true, is_directory: false, size: bytes.length };
			}
			const text = mock_fs.get(path);
			if (text !== undefined) {
				return { is_file: true, is_directory: false, size: new TextEncoder().encode(text).length };
			}
			if (mock_dirs.has(path)) {
				return { is_file: false, is_directory: true, size: 0 };
			}
			return null;
		},
		mkdir: async (path, options) => {
			// the directory and its parents, topmost first
			const parts = path.split('/').filter(Boolean);
			const root = path.startsWith('/') ? '/' : '';
			const dirs = parts.map((_, i) => root + parts.slice(0, i + 1).join('/'));
			const file = dirs.find(is_file);
			if (file !== undefined) {
				const exists = file === dirs.at(-1);
				const error: NodeJS.ErrnoException = new Error(
					exists ? `EEXIST: file already exists: ${path}` : `ENOTDIR: not a directory: ${path}`
				);
				error.code = exists ? 'EEXIST' : 'ENOTDIR';
				throw error;
			}
			if (options?.recursive) {
				for (const dir of dirs) mock_dirs.add(dir);
			} else {
				mock_dirs.add(path);
			}
		},
		read_text_file: async (path) => {
			const content = mock_fs.get(path);
			if (content !== undefined) return content;
			const bytes = mock_fs_bytes.get(path);
			if (bytes !== undefined) return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
			const error: NodeJS.ErrnoException = new Error(`ENOENT: no such file or directory: ${path}`);
			error.code = 'ENOENT';
			throw error;
		},
		read_file: async (path) => {
			const bytes = mock_fs_bytes.get(path);
			// a copy here and at each op that takes or gives bytes, as on a disk
			if (bytes !== undefined) return new Uint8Array(bytes);
			const content = mock_fs.get(path);
			if (content !== undefined) return new TextEncoder().encode(content);
			const error: NodeJS.ErrnoException = new Error(`ENOENT: no such file or directory: ${path}`);
			error.code = 'ENOENT';
			throw error;
		},
		read_secure_file: async (path, options) => {
			let bytes = mock_fs_bytes.get(path);
			if (bytes === undefined) {
				const content = mock_fs.get(path);
				if (content !== undefined) bytes = new TextEncoder().encode(content);
			}
			if (bytes === undefined) {
				const error: NodeJS.ErrnoException = new Error(
					`ENOENT: no such file or directory: ${path}`
				);
				error.code = 'ENOENT';
				throw error;
			}
			// the modes are simulated, so there is no platform gate
			assert_secure_owner(path, mock_fs_owners.get(path) ?? MOCK_READER_UID, MOCK_READER_UID);
			assert_secure_mode(path, mock_fs_modes.get(path) ?? 0o644);
			if (options?.require_single_link) {
				assert_secure_link_count(path, mock_fs_links.get(path) ?? 1);
			}
			assert_secure_size(path, bytes.length);
			return new Uint8Array(bytes);
		},
		burn_secure_file: async (path) => {
			// a directory is refused, never recursed into, as `unlink` refuses it
			assert_not_directory(path);
			const present = is_file(path);
			mock_fs.delete(path);
			mock_fs_bytes.delete(path);
			mock_fs_modes.delete(path);
			mock_fs_links.delete(path);
			mock_fs_owners.delete(path);
			return present ? 'burned' : 'already_gone';
		},
		read_file_stream: async (path) => {
			let bytes = mock_fs_bytes.get(path);
			if (bytes === undefined) {
				const content = mock_fs.get(path);
				if (content !== undefined) bytes = new TextEncoder().encode(content);
			}
			if (bytes === undefined) {
				const error: NodeJS.ErrnoException = new Error(
					`ENOENT: no such file or directory: ${path}`
				);
				error.code = 'ENOENT';
				throw error;
			}
			const data = new Uint8Array(bytes);
			return new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(data);
					controller.close();
				}
			});
		},
		read_text_from_offset: async (path, offset) => {
			let bytes: Uint8Array;
			const stored_bytes = mock_fs_bytes.get(path);
			if (stored_bytes !== undefined) {
				bytes = stored_bytes;
			} else {
				const content = mock_fs.get(path);
				if (content === undefined) {
					const error: NodeJS.ErrnoException = new Error(
						`ENOENT: no such file or directory: ${path}`
					);
					error.code = 'ENOENT';
					throw error;
				}
				bytes = new TextEncoder().encode(content);
			}
			const file_size = bytes.length;
			const bytes_to_read = Math.max(0, file_size - offset);
			if (bytes_to_read === 0) return { content: '', bytes_read: 0, file_size };
			const slice = bytes.subarray(offset, offset + bytes_to_read);
			return {
				content: new TextDecoder('utf-8', { ignoreBOM: true }).decode(slice),
				bytes_read: slice.length,
				file_size
			};
		},
		readdir: async (path) => {
			const prefix = path.endsWith('/') ? path : path + '/';
			const seen: Set<string> = new Set();
			const collect = (key: string): void => {
				if (!key.startsWith(prefix)) return;
				const rest = key.slice(prefix.length);
				const slash = rest.indexOf('/');
				seen.add(slash === -1 ? rest : rest.slice(0, slash));
			};
			for (const key of mock_fs.keys()) collect(key);
			for (const key of mock_fs_bytes.keys()) collect(key);
			for (const key of mock_dirs) collect(key);
			if (seen.size === 0 && !mock_dirs.has(path)) {
				const error: NodeJS.ErrnoException = new Error(
					`ENOENT: no such file or directory: ${path}`
				);
				error.code = 'ENOENT';
				throw error;
			}
			return Array.from(seen).sort();
		},
		write_text_file: async (path, content, options) => {
			const exists = is_file(path);
			if (options?.exclusive && (exists || mock_dirs.has(path))) {
				const error: NodeJS.ErrnoException = new Error(`EEXIST: file already exists: ${path}`);
				error.code = 'EEXIST';
				throw error;
			}
			assert_not_directory(path);
			mock_fs.set(path, content);
			mock_fs_bytes.delete(path);
			// an existing file keeps its mode, as `O_CREAT` leaves it
			if (!exists && options?.mode !== undefined) mock_fs_modes.set(path, options.mode);
		},
		write_file: async (path, data) => {
			assert_not_directory(path);
			mock_fs_bytes.set(path, new Uint8Array(data));
			mock_fs.delete(path);
		},
		write_file_stream: async (path, data) => {
			assert_not_directory(path);
			// drain the stream into one buffer
			const chunks: Array<Uint8Array> = [];
			let total = 0;
			const reader = data.getReader();
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if (value) {
					chunks.push(value);
					total += value.length;
				}
			}
			const merged = new Uint8Array(total);
			let offset = 0;
			for (const chunk of chunks) {
				merged.set(chunk, offset);
				offset += chunk.length;
			}
			mock_fs_bytes.set(path, merged);
			mock_fs.delete(path);
		},
		fsync: async () => {},
		rename: async (old_path, new_path) => {
			if (old_path === new_path) return;
			const content = mock_fs.get(old_path);
			const bytes = mock_fs_bytes.get(old_path);
			// no file to move, so the target keeps its content, mode, links, and owner
			if (content === undefined && bytes === undefined) return;
			if (mock_dirs.has(new_path) && old_path.startsWith(`${new_path}/`)) {
				// the kernel tells a directory that holds `old_path` apart
				const error: NodeJS.ErrnoException = new Error(
					`ENOTEMPTY: directory not empty: ${new_path}`
				);
				error.code = 'ENOTEMPTY';
				throw error;
			}
			assert_not_directory(new_path);
			// the target is replaced, in whichever map holds it
			mock_fs.delete(new_path);
			mock_fs_bytes.delete(new_path);
			if (content !== undefined) {
				mock_fs.set(new_path, content);
				mock_fs.delete(old_path);
			}
			if (bytes !== undefined) {
				mock_fs_bytes.set(new_path, bytes);
				mock_fs_bytes.delete(old_path);
			}
			// the inode's mode travels with the rename (POSIX semantics)
			const mode = mock_fs_modes.get(old_path);
			if (mode !== undefined) {
				mock_fs_modes.set(new_path, mode);
				mock_fs_modes.delete(old_path);
			} else {
				mock_fs_modes.delete(new_path);
			}
			// so does its link count
			const links = mock_fs_links.get(old_path);
			if (links !== undefined) {
				mock_fs_links.set(new_path, links);
				mock_fs_links.delete(old_path);
			} else {
				mock_fs_links.delete(new_path);
			}
			// and its owner
			const owner = mock_fs_owners.get(old_path);
			if (owner !== undefined) {
				mock_fs_owners.set(new_path, owner);
				mock_fs_owners.delete(old_path);
			} else {
				mock_fs_owners.delete(new_path);
			}
		},
		remove: async (path, options) => {
			mock_fs.delete(path);
			mock_fs_bytes.delete(path);
			mock_fs_modes.delete(path);
			mock_fs_links.delete(path);
			mock_fs_owners.delete(path);
			mock_dirs.delete(path);
			if (options?.recursive) {
				const prefix = path.endsWith('/') ? path : path + '/';
				for (const entries of [
					mock_fs,
					mock_fs_bytes,
					mock_fs_modes,
					mock_fs_links,
					mock_fs_owners,
					mock_dirs
				]) {
					delete_under_prefix(entries, prefix);
				}
			}
		},

		// === HTTP ===
		fetch: async (input, init) => {
			fetch_calls.push({ input, init });
			const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
			for (const [pattern, response] of mock_fetch_responses) {
				if (url.includes(pattern)) return response.clone();
			}
			throw new TypeError(`fetch failed (no mock for ${url})`);
		},

		// === Logging ===
		warn: (..._args: Array<unknown>) => {}
	};

	return runtime;
};

/** Clear every map and recorded call of a mock runtime. `args` is kept. */
export const reset_mock_runtime = (runtime: MockRuntime): void => {
	runtime.mock_env.clear();
	runtime.mock_fs.clear();
	runtime.mock_fs_bytes.clear();
	runtime.mock_dirs.clear();
	runtime.exit_calls.length = 0;
	runtime.mock_fs_modes.clear();
	runtime.mock_fs_links.clear();
	runtime.mock_fs_owners.clear();
	runtime.mock_processes.clear();
	runtime.fetch_calls.length = 0;
	runtime.mock_fetch_responses.clear();
};

/** A `Program` fake with its calls recorded for assertions. */
export interface MockProgram extends Program {
	/** The arguments of each call, in order. */
	readonly calls: Array<ReadonlyArray<string>>;
}

/**
 * Create a fake `Program` for testing a helper that runs one.
 *
 * Each call is recorded on `calls`, then answered by `respond`; with no
 * `respond`, every call exits 0 with empty output. `respond` may throw, as a
 * program that can't start does.
 *
 * @example
 * ```ts
 * const git = create_mock_program((args) =>
 * 	args[0] === 'status' ? mock_program_exit(0, '', 'clean') : mock_program_exit(1, 'unknown')
 * );
 * assert.strictEqual((await git.out(['status'])).stdout, 'clean');
 * assert.deepStrictEqual(git.calls, [['status']]);
 * ```
 */
export const create_mock_program = (
	respond: (args: ReadonlyArray<string>) => ProgramOutput | Promise<ProgramOutput> = () =>
		mock_program_exit(0)
): MockProgram => {
	const calls: Array<ReadonlyArray<string>> = [];
	return {
		calls,
		out: async (args) => {
			calls.push([...args]);
			return respond(args);
		}
	};
};

/** A `ProgramFactory` fake that hands out one program and records each environment asked for. */
export interface MockProgramFactory extends ProgramFactory {
	/** The `env` of each call, in order. */
	readonly envs: Array<Readonly<Record<string, string>>>;
	/** The program every call returns — `null` for one that isn't installed. */
	readonly program: MockProgram | null;
}

/**
 * Create a fake `ProgramFactory` for testing a helper that makes its program
 * with extra environment: every call records its `env` and returns `program`.
 *
 * @param program - `null` for one that isn't installed
 *
 * @example
 * ```ts
 * const createdb = create_mock_program_factory();
 * await create_database({createdb}, 'postgres://app:pw@localhost/app');
 * assert.deepStrictEqual(createdb.envs, [{PGPASSWORD: 'pw'}]);
 * assert.strictEqual(createdb.program?.calls.length, 1);
 * ```
 */
export const create_mock_program_factory = (
	program: MockProgram | null = create_mock_program()
): MockProgramFactory => {
	const envs: Array<Readonly<Record<string, string>>> = [];
	const factory = (env: Readonly<Record<string, string>>): Program | null => {
		envs.push({ ...env });
		return program;
	};
	return Object.assign(factory, { envs, program });
};

/** A program output that exited with `code`. */
export const mock_program_exit = (code: number, stderr = '', stdout = ''): ProgramOutput => ({
	kind: 'exited',
	code,
	stdout,
	stderr
});

/** What the mock runtime's `exit` throws, carrying the exit code. */
export class MockExitError extends Error {
	readonly code: number;

	constructor(code: number) {
		super(`exit(${code})`);
		this.name = 'MockExitError';
		this.code = code;
	}
}
