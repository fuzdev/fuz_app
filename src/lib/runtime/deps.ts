/**
 * Runtime capabilities as small interfaces, so a function takes only the ones it
 * uses. `RuntimeDeps` bundles them, and `create_node_runtime` (Node and Bun) and
 * `create_mock_runtime` make one.
 *
 * Running a program is not a `RuntimeDeps` member. A helper takes each program it
 * runs as its own `Program` handle, or a `ProgramFactory` that makes one, from the
 * composition root, so it resolves no command name against the ambient `PATH` and
 * environment. The cross-backend test harness is the exception: it spawns directly.
 *
 * @module
 */

import type { BurnOutcome, SecureReadOptions } from './secure_file.ts';

export interface StatResult {
	is_file: boolean;
	is_directory: boolean;
	/**
	 * Byte length of a regular file. A directory's is whatever the runtime reports.
	 * `create_node_runtime` and `create_mock_runtime` always set it. It is optional
	 * so that a test stub can leave it out.
	 */
	size?: number;
	/**
	 * Last-modification time in epoch milliseconds, which can be fractional.
	 * `create_node_runtime` always sets it and `create_mock_runtime` never does, so
	 * code that ages files out has to decide what a missing one means.
	 */
	mtime_ms?: number;
}

export interface EnvDeps {
	env_get: (name: string) => string | undefined;
	env_set: (name: string, value: string) => void;
}

export interface ReadTextFromOffsetResult {
	/** The bytes from the offset to the end of the file, decoded as UTF-8. */
	content: string;
	bytes_read: number;
	/** Size of the whole file in bytes, taken just before the read. */
	file_size: number;
}

export interface WriteFileOptions {
	/**
	 * POSIX mode of a file the write creates (e.g. `0o600`), less the umask. An
	 * existing file keeps its mode, so pair this with `exclusive` when the mode
	 * must hold.
	 */
	mode?: number;
	/**
	 * Fail with `EEXIST` if anything is already at the path (`O_EXCL`). A secret
	 * file needs it: without it, a file left there by a crash is written in place
	 * and keeps its old, possibly permissive, mode.
	 */
	exclusive?: boolean;
}

export interface FsSecureReadDeps {
	/**
	 * Read a small secret file, such as a bootstrap token or a key, or throw. A
	 * missing file throws, and so does one that fails a check: a symlink at
	 * `path`, a file owned by neither this user nor root, any group or other
	 * permission, more than 4 KiB.
	 * `load_secure_file_node` has the whole list, and `options` adds to it. An
	 * empty file passes, as no bytes.
	 *
	 * The mock runs the owner, mode, link-count, and size checks. It has no
	 * symlinks or special files to refuse.
	 */
	read_secure_file: (path: string, options?: SecureReadOptions) => Promise<Uint8Array>;
}

export interface FsSecureBurnDeps {
	/**
	 * Unlink the one-shot secret at `path`, then fsync its parent directory so the
	 * removal survives a host crash (Windows skips the fsync). A symlink is removed
	 * itself, never its target. A missing entry resolves `'already_gone'`. Any other
	 * failure throws, the fsync's and a directory at `path` included: a burn that
	 * can't be confirmed is a failed burn.
	 */
	burn_secure_file: (path: string) => Promise<BurnOutcome>;
}

export interface FsReadDeps {
	/**
	 * Stats of the entry at `path`, a symlink followed. `null` when nothing is
	 * there, and on node for any other failure too, such as a parent directory it
	 * can't search.
	 */
	stat: (path: string) => Promise<StatResult | null>;
	/** Read a file as text. Throws if the file does not exist. */
	read_text_file: (path: string) => Promise<string>;
	/** Read a file as bytes. Throws if the file does not exist. */
	read_file: (path: string) => Promise<Uint8Array>;
	/**
	 * Read a file as text from a byte offset to its end. Throws if the file does
	 * not exist. An offset at or past the end reads nothing.
	 *
	 * To tail a file, continue from `offset + bytes_read`. A `file_size` below
	 * `offset` means the file was truncated. When a read ends partway through a
	 * character, that part decodes to U+FFFD and its bytes are counted, so
	 * continuing from there loses the character.
	 */
	read_text_from_offset: (path: string, offset: number) => Promise<ReadTextFromOffsetResult>;
	/**
	 * The names, not full paths, of a directory's entries, in no promised order.
	 * Throws if the directory does not exist.
	 */
	readdir: (path: string) => Promise<Array<string>>;
}

/**
 * File system writes. A write needs the parent directory to exist. It creates the
 * file or replaces its contents in place, so one that fails partway can leave it
 * short (`write_file_atomic` avoids that).
 */
export interface FsWriteDeps {
	/**
	 * Create a directory. With `recursive` its missing parents are created too, and
	 * one already there is no error. `mode` applies to each directory the call
	 * creates, less the umask.
	 */
	mkdir: (path: string, options?: { recursive?: boolean; mode?: number }) => Promise<void>;
	write_text_file: (path: string, content: string, options?: WriteFileOptions) => Promise<void>;
	write_file: (path: string, data: Uint8Array) => Promise<void>;
	/** Rename (move) a file, replacing one at `new_path`. */
	rename: (old_path: string, new_path: string) => Promise<void>;
	/**
	 * Flush a file's data to stable storage. Call it on a temp file before renaming
	 * it into place when the renamed file is later served without being verified
	 * again. Otherwise a host crash after the rename can leave a torn or empty file
	 * that passes for the real content. The rename itself is not made durable.
	 *
	 * `create_mock_runtime` does nothing here.
	 */
	fsync: (path: string) => Promise<void>;
}

/** Streaming file I/O, for files too large to hold in memory. */
export interface FsStreamDeps {
	/**
	 * Open a file as a stream of its bytes, read as it is consumed. Throws if the
	 * file does not exist. A later failure errors the stream.
	 *
	 * Cancel a stream you don't read to its end: on node its file stays open until
	 * then.
	 */
	read_file_stream: (path: string) => Promise<ReadableStream<Uint8Array>>;
	/**
	 * Write a stream of bytes to a file, consuming it with backpressure. Creates or
	 * truncates `path`. Throws on any I/O error, and a partially written file may
	 * remain: for atomicity, write to a temp path, then `rename`.
	 */
	write_file_stream: (path: string, data: ReadableStream<Uint8Array>) => Promise<void>;
}

export interface FsRemoveDeps {
	/**
	 * Remove a file, or with `recursive` a directory and its contents. On node a
	 * missing path throws, and so does any directory, even an empty one, without
	 * `recursive`.
	 */
	remove: (path: string, options?: { recursive?: boolean }) => Promise<void>;
}

/**
 * How a program run ended: exited with a code, ended by a signal, or stopped
 * after a timeout or an abort (with the code or signal it then ended by, the
 * other `null`).
 *
 * A subset of `SpawnResult` in `@fuzdev/gro/spawn.ts` (which also carries
 * `signal_number`), declared here so a gro program handle satisfies `Program`
 * without fuz_app depending on gro.
 */
export type ProgramResult =
	| { readonly kind: 'exited'; readonly code: number }
	| { readonly kind: 'signaled'; readonly signal: string }
	| {
			readonly kind: 'timed_out' | 'aborted';
			readonly code: number | null;
			readonly signal: string | null;
	  };

/** A program run's result with its captured output, as UTF-8 text. */
export type ProgramOutput = ProgramResult & {
	readonly stdout: string;
	readonly stderr: string;
};

/**
 * The capability to run one program, resolved and given its environment by
 * whoever made it: the helper that holds it can run that program with
 * arguments it chooses, and nothing else.
 *
 * A gro `SpawnProgram` (`spawn.program(name, options)` or `spawn.find`, from
 * `@fuzdev/gro/spawn.ts`) satisfies it. A program is missing when `spawn.find`
 * returns `null`, so a helper takes `Program | null`, or a `ProgramFactory`, where
 * a missing tool is something to report rather than a bug.
 */
export interface Program {
	/**
	 * Run the program with `args` (argv only, never a shell string) and an
	 * empty stdin, and capture its output. A non-zero exit is a result, not a throw;
	 * a program that can't start throws.
	 */
	out: (args: ReadonlyArray<string>) => Promise<ProgramOutput>;
}

/**
 * Make a `Program` whose environment gains `env`, or `null` when the program
 * isn't installed — for a helper that learns at run time what the program's
 * environment must carry (a password read from a URL), where a gro handle's
 * environment is fixed when it's made. At a gro task root:
 * `(env) => spawn.find('createdb', {pass_env: ['PG*'], env})`, where `env`'s
 * values win over the ones `pass_env` forwards.
 */
export type ProgramFactory = (env: Readonly<Record<string, string>>) => Program | null;

export interface FetchDeps {
	fetch: typeof globalThis.fetch;
}

export interface LogDeps {
	warn: (...args: Array<unknown>) => void;
}

export interface ProcessDeps {
	exit: (code: number) => never;
}

/**
 * Whether a process exists, as signal 0 reports it: `'running'`, `'not_permitted'`
 * (it exists, but this process may not signal it — another user's, `EPERM`),
 * or `'not_found'` (`ESRCH`).
 */
export type ProcessProbe = 'running' | 'not_permitted' | 'not_found';

export interface ProcessProbeDeps {
	/**
	 * Probe a process by sending it signal 0, which delivers nothing.
	 *
	 * @throws RangeError when `pid` can't name one process (`is_process_id`)
	 */
	probe_process: (pid: number) => ProcessProbe;
}

/**
 * The full runtime, for the wiring layer that creates it and passes it on. A
 * function takes the narrow `*Deps` it uses instead.
 */
export interface RuntimeDeps
	extends
		EnvDeps,
		FsReadDeps,
		FsSecureReadDeps,
		FsSecureBurnDeps,
		FsWriteDeps,
		FsStreamDeps,
		FsRemoveDeps,
		FetchDeps,
		ProcessDeps,
		ProcessProbeDeps,
		LogDeps {
	env_all: () => Record<string, string>;
	/** CLI arguments passed to the program. */
	readonly args: ReadonlyArray<string>;
	cwd: () => string;
}
