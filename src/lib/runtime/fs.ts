import process from 'node:process';

import type { FsRemoveDeps, FsWriteDeps } from './deps.ts';

export interface WriteFileAtomicOptions {
	/**
	 * POSIX mode of the written file (e.g. `0o600` for secrets), less the umask. It
	 * applies as the temp file is created, so the published file never exists with
	 * a laxer one. Without it the file gets the umask's default, not the mode of
	 * the file it replaces.
	 */
	mode?: number;
}

/** Per-process counter for unique temp names (concurrent same-path writes). */
let temp_file_counter = 0;

/**
 * Write a file atomically: a temp file beside it, then a rename over it, so a
 * reader sees the old contents or the new ones whole, never a partial write.
 * Nothing is fsynced, so a host crash can still lose or tear the file. A symlink
 * at `path` is replaced, its target left alone.
 *
 * The temp file is `.{name}.tmp.{pid}.{counter}`, created exclusively, so
 * one left by a crash is never reused with its old mode
 * (`WriteFileOptions.exclusive`). The naming is that of the Rust `write_secure_file`
 * (`fuz_sys/src/secure_file.rs`), which also fsyncs and refuses a symlink.
 *
 * @param deps - write capabilities, with `remove` to clean up the temp file when a step fails
 * @throws Error when the write or the rename fails
 */
export const write_file_atomic = async (
	deps: Pick<FsWriteDeps, 'write_text_file' | 'rename'> & Partial<FsRemoveDeps>,
	path: string,
	content: string,
	options?: WriteFileAtomicOptions
): Promise<void> => {
	const slash = path.lastIndexOf('/');
	const dir = slash === -1 ? '' : path.slice(0, slash + 1);
	const name = slash === -1 ? path : path.slice(slash + 1);
	const temp_path = `${dir}.${name}.tmp.${process.pid}.${temp_file_counter++}`;
	try {
		await deps.write_text_file(temp_path, content, {
			mode: options?.mode,
			exclusive: true
		});
		await deps.rename(temp_path, path);
	} catch (err) {
		// best-effort cleanup so a failed write doesn't strand the temp
		try {
			await deps.remove?.(temp_path);
		} catch {
			// already gone or not removable — the original error wins
		}
		throw err;
	}
};
