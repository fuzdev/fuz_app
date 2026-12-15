/**
 * An in-memory directory handle for tests, satisfying `DirRead`, `DirWrite`,
 * and `DirRemove` (`runtime/dir.ts`).
 *
 * `src/test/runtime/mock_dir.test.ts` runs the same cases over it and a real
 * gro handle, so the two keep answering alike. It models no symlinks.
 *
 * @module
 */

import { posix_normalize } from '@fuzdev/fuz_util/path.ts';

import type { DirRead, DirRemove, DirWrite } from './dir.ts';

/* eslint-disable @typescript-eslint/require-await */

/** Why a `MockDir` op failed, the names of gro's `FsErrorKind`. */
export type MockDirErrorKind =
	| 'not_found'
	| 'already_exists'
	| 'not_a_directory'
	| 'is_a_directory'
	| 'not_empty'
	| 'outside_root'
	| 'io_error';

/** What a `MockDir` op throws, its `message` `kind: path` as a gro `FsError`'s is. */
export class MockDirError extends Error {
	override name = 'MockDirError';
	readonly kind: MockDirErrorKind;

	constructor(kind: MockDirErrorKind, path: string) {
		super(`${kind}: ${path}`);
		this.kind = kind;
	}
}

/** An in-memory directory handle with observable state for assertions. */
export interface MockDir extends DirRead, DirWrite, DirRemove {
	/** File contents by path relative to the handle, with no leading `./`. */
	readonly mock_files: Map<string, string>;
	/**
	 * Permission bits by path, as requested: no umask applies, where a real
	 * handle's `write` and `mkdir` modes have the umask's bits cleared. A file
	 * or directory with no entry was given none.
	 */
	readonly mock_modes: Map<string, number>;
	/** Directories by path, the handle's own (`''`) always present. */
	readonly mock_dirs: Set<string>;
}

/**
 * Create an in-memory directory handle.
 *
 * @param files - contents by path relative to the handle, their parents created
 * @param path - the absolute path the handle reports
 */
export const create_mock_dir = (
	files: Readonly<Record<string, string>> = {},
	path = '/mock/dir'
): MockDir => {
	const mock_files: Map<string, string> = new Map();
	const mock_modes: Map<string, number> = new Map();
	const mock_dirs: Set<string> = new Set(['']);

	const to_key = (requested: string): string => {
		if (typeof requested !== 'string' || requested.includes('\0')) {
			throw new TypeError('paths are strings with no NUL byte');
		}
		const normalized = posix_normalize(requested);
		if (requested.startsWith('/') || normalized === '..' || normalized.startsWith('../')) {
			throw new MockDirError('outside_root', requested);
		}
		const trimmed = normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
		return trimmed === '.' ? '' : trimmed;
	};
	const parent_of = (key: string): string => key.slice(0, Math.max(0, key.lastIndexOf('/')));
	/** Whether the request ends in `/`, `/.`, or `/..`, naming a directory. */
	const names_dir = (requested: string): boolean =>
		requested !== '' && /(^|\/)(\.{1,2})?$/.test(requested);
	/** Throws as the real handle does for a path through a file. */
	const assert_walkable = (key: string, requested: string): void => {
		for (let at = parent_of(key); at !== ''; at = parent_of(at)) {
			if (mock_files.has(at)) throw new MockDirError('not_a_directory', requested);
		}
		if (names_dir(requested) && mock_files.has(key)) {
			throw new MockDirError('not_a_directory', requested);
		}
	};
	const assert_mode = (mode: number, max: number): void => {
		if (!Number.isInteger(mode) || mode < 0 || mode > max) {
			throw new TypeError(`modes are integers from 0 to 0o${max.toString(8)}`);
		}
	};
	/** Add `key` and its missing parents, returning the directories it made. */
	const add_dirs = (key: string): Array<string> => {
		const made: Array<string> = [];
		for (let at = key; at !== ''; at = parent_of(at)) {
			if (mock_files.has(at)) throw new MockDirError('not_a_directory', key);
			if (!mock_dirs.has(at)) made.push(at);
		}
		for (const at of made) mock_dirs.add(at);
		return made;
	};
	const assert_parent = (key: string): void => {
		const parent = parent_of(key);
		if (mock_files.has(parent)) throw new MockDirError('not_a_directory', key);
		if (!mock_dirs.has(parent)) throw new MockDirError('not_found', key);
	};
	const read_text_if_exists = async (requested: string): Promise<string | null> => {
		const key = to_key(requested);
		assert_walkable(key, requested);
		if (mock_dirs.has(key)) throw new MockDirError('is_a_directory', requested);
		return mock_files.get(key) ?? null;
	};

	for (const [name, content] of Object.entries(files)) {
		const key = to_key(name);
		if (mock_dirs.has(key)) throw new MockDirError('is_a_directory', name);
		add_dirs(parent_of(key));
		mock_files.set(key, content);
	}

	return {
		path,
		mock_files,
		mock_modes,
		mock_dirs,
		stat: async (requested) => {
			const key = to_key(requested);
			assert_walkable(key, requested);
			if (mock_files.has(key)) return { kind: 'file' };
			return mock_dirs.has(key) ? { kind: 'directory' } : null;
		},
		read_text: async (requested) => {
			const content = await read_text_if_exists(requested);
			if (content === null) throw new MockDirError('not_found', requested);
			return content;
		},
		read_text_if_exists,
		write: async (requested, data, options) => {
			const key = to_key(requested);
			if (options.mode !== undefined) assert_mode(options.mode, 0o7777);
			// a trailing `/` or `/.` names a directory, and a `..` is resolved first
			if (/(^|\/)\.?$/.test(requested)) throw new MockDirError('is_a_directory', requested);
			assert_walkable(key, requested);
			if (mock_files.has(key) || mock_dirs.has(key)) return 'exists';
			assert_parent(key);
			mock_files.set(key, data);
			if (options.mode !== undefined) mock_modes.set(key, options.mode & 0o777);
			return 'created';
		},
		mkdir: async (requested, options) => {
			const key = to_key(requested);
			const mode = options?.mode;
			if (mode !== undefined) assert_mode(mode, 0o7777);
			let made: Array<string>;
			if (options?.recursive) {
				if (mock_files.has(key)) throw new MockDirError('already_exists', requested);
				made = add_dirs(key);
			} else {
				if (mock_files.has(key) || mock_dirs.has(key)) {
					throw new MockDirError('already_exists', requested);
				}
				assert_walkable(key, requested);
				assert_parent(key);
				mock_dirs.add(key);
				made = [key];
			}
			if (mode !== undefined) for (const at of made) mock_modes.set(at, mode & 0o777);
		},
		set_mode: async (requested, mode) => {
			const key = to_key(requested);
			assert_mode(mode, 0o777);
			assert_walkable(key, requested);
			if (!mock_files.has(key) && !mock_dirs.has(key)) {
				throw new MockDirError('not_found', requested);
			}
			mock_modes.set(key, mode);
		},
		rename: async (from, to) => {
			const source = to_key(from);
			const target = to_key(to);
			if (source === '' || target === '') throw new MockDirError('io_error', to);
			assert_walkable(source, from);
			assert_walkable(target, to);
			assert_parent(target);
			if (source === target && (mock_files.has(source) || mock_dirs.has(source))) return;
			if (mock_files.has(source)) {
				if (names_dir(to)) throw new MockDirError('not_a_directory', to);
				if (mock_dirs.has(target)) throw new MockDirError('is_a_directory', to);
			} else if (mock_dirs.has(source)) {
				if (mock_files.has(target)) throw new MockDirError('not_a_directory', to);
				if (target === source || target.startsWith(`${source}/`)) {
					throw new MockDirError('io_error', to);
				}
				const beneath = (key: string): boolean => key.startsWith(`${target}/`);
				if ([...mock_files.keys(), ...mock_dirs].some(beneath)) {
					throw new MockDirError('not_empty', to);
				}
			} else {
				throw new MockDirError('not_found', from);
			}
			// every entry at or beneath `source` moves, its mode with it
			const move = (key: string): string | null =>
				key === source
					? target
					: key.startsWith(`${source}/`)
						? target + key.slice(source.length)
						: null;
			for (const [key, content] of [...mock_files]) {
				const moved = move(key);
				if (moved === null) continue;
				mock_files.delete(key);
				mock_files.set(moved, content);
			}
			for (const key of [...mock_dirs]) {
				const moved = move(key);
				if (moved === null) continue;
				mock_dirs.delete(key);
				mock_dirs.add(moved);
			}
			mock_modes.delete(target);
			for (const [key, mode] of [...mock_modes]) {
				const moved = move(key);
				if (moved === null) continue;
				mock_modes.delete(key);
				mock_modes.set(moved, mode);
			}
		},
		remove: async (requested, options) => {
			const key = to_key(requested);
			if (key === '') throw new MockDirError('io_error', requested);
			assert_walkable(key, requested);
			if (mock_files.delete(key)) {
				mock_modes.delete(key);
				return;
			}
			if (!mock_dirs.has(key)) {
				if (options?.missing_ok) return;
				throw new MockDirError('not_found', requested);
			}
			const beneath = [...mock_files.keys(), ...mock_dirs].filter((k) => k.startsWith(`${key}/`));
			if (beneath.length > 0 && !options?.recursive) throw new MockDirError('not_empty', requested);
			for (const k of [key, ...beneath]) {
				mock_files.delete(k);
				mock_dirs.delete(k);
				mock_modes.delete(k);
			}
		}
	};
};
