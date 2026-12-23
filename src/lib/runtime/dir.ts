/**
 * Directory capabilities: what a helper may do beneath one directory, held as a
 * handle its composition root opened.
 *
 * Every path an op takes is relative to the handle, which refuses one that
 * leaves it.
 *
 * Gro's `FsDir` (`@fuzdev/gro/fs.ts`) satisfies all three interfaces, and the
 * `FsOpenedPath` that `fs_paths.open_path` returns satisfies `DirPath`. They're
 * declared here so fuz_app doesn't depend on gro.
 *
 * @module
 */

import { generate_random_base64url } from '../crypto.ts';

/** What `DirRead.stat` reports about an entry. */
export interface DirEntryInfo {
	/** The entry's kind. A final symlink is followed, so `'symlink'` is never reported. */
	readonly kind: 'file' | 'directory' | 'symlink' | 'other';
}

/** Reads beneath one directory. */
export interface DirRead {
	/** The directory's absolute path, for display. It carries no authority. */
	readonly path: string;
	/** The entry's info, or `null` when nothing is at `path` or a symlink there dangles. */
	stat(path: string): Promise<DirEntryInfo | null>;
	/** Read a file as UTF-8. Throws when it's missing. */
	read_text(path: string): Promise<string>;
	/** Read a file as UTF-8, or `null` when nothing is at `path`. */
	read_text_if_exists(path: string): Promise<string | null>;
}

/** Writes beneath one directory. */
export interface DirWrite {
	/**
	 * Create a file, whose parent directory must exist. `mode` is the file's
	 * permission bits from the start, less the umask.
	 *
	 * @returns `'exists'`, having written nothing, when an entry is already there
	 */
	write(
		path: string,
		data: string,
		options: { create_new: true; mode?: number }
	): Promise<'created' | 'exists'>;
	/**
	 * Create a directory. With `recursive` its missing parents are created too, and
	 * one already there is no error and keeps its mode. `mode` applies to each
	 * directory the call creates, less the umask.
	 */
	mkdir(path: string, options?: { recursive?: boolean; mode?: number }): Promise<void>;
	/** Set an entry's permission bits. */
	set_mode(path: string, mode: number): Promise<void>;
	/** Rename an entry, replacing a file at `to`. */
	rename(from: string, to: string): Promise<void>;
}

/** Removals beneath one directory, never the directory itself. */
export interface DirRemove {
	/**
	 * Remove an entry: a symlink itself, never its target, and a directory that
	 * isn't empty only with `recursive`. With `missing_ok`, nothing at `path` is
	 * not an error.
	 */
	remove(path: string, options?: { recursive?: boolean; missing_ok?: boolean }): Promise<void>;
}

/**
 * A place beneath a directory handle, which need not exist yet. `TDir` is the
 * capabilities its holder needs there.
 */
export interface DirPath<TDir> {
	readonly dir: TDir;
	/** Relative to `dir`, `''` for `dir` itself. */
	readonly path: string;
}

/**
 * The absolute path `at` names, or that of the entry `name` beneath it, for
 * display and messages. It carries no authority: an op takes `at.dir` and a
 * relative path.
 */
export const to_dir_display_path = (at: DirPath<Pick<DirRead, 'path'>>, name?: string): string => {
	const root = at.dir.path === '/' ? '' : at.dir.path;
	const path = name === undefined ? at.path : join_dir_path(at.path, name);
	return path === '' ? at.dir.path : `${root}/${path}`;
};

/**
 * The path of `name` beneath the directory `path`, relative to the same handle as
 * `path`. A `path` of `''` is the handle's own directory, and one trailing `/` on
 * `path` is dropped.
 */
export const join_dir_path = (path: string, name: string): string =>
	path === '' ? name : `${path.endsWith('/') ? path.slice(0, -1) : path}/${name}`;

/**
 * Write a file atomically beneath a directory handle: a fresh temp file beside
 * it, then a rename over it, so a reader sees the old contents or the new ones
 * whole, never a partial write. Nothing is fsynced, so a host crash can still
 * lose or tear the file.
 *
 * The temp file is created exclusively under a random name, so `mode` holds
 * from its first byte and the published file never exists with a laxer one.
 * When a step fails, the temp file is removed if it can be.
 *
 * A symlink at `path` is replaced, its target left alone.
 *
 * @param path - the file, whose parent must exist
 * @param options - `mode`, the permission bits, less the umask. Without it the
 * file gets the umask's default, not the mode of the file it replaces
 * @throws Error when `path` names a directory, or when the write or the rename fails
 */
export const write_dir_file_atomic = async (
	dir: Pick<DirWrite, 'write' | 'rename'> & DirRemove,
	path: string,
	data: string,
	options?: { mode?: number }
): Promise<void> => {
	const slash = path.lastIndexOf('/') + 1;
	const name = path.slice(slash);
	if (name === '' || name === '.' || name === '..') {
		throw new Error(`write_dir_file_atomic writes a file, and \`${path}\` names a directory`);
	}
	const temp = `${path.slice(0, slash)}.${name}.tmp.${generate_random_base64url(16)}`;
	let exists = false;
	try {
		exists = (await dir.write(temp, data, { create_new: true, mode: options?.mode })) === 'exists';
		if (exists) throw new Error(`the temp file ${temp} already exists`);
		await dir.rename(temp, path);
	} catch (error) {
		// a write that fails partway leaves a file too; one that was already there isn't ours
		if (!exists) {
			try {
				await dir.remove(temp, { missing_ok: true });
			} catch {
				// the first error is the one to report
			}
		}
		throw error;
	}
};
