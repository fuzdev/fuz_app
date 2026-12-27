import { createWriteStream } from 'node:fs';
import { stat, mkdir, readFile, readdir, writeFile, rename, rm, open } from 'node:fs/promises';
import process from 'node:process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';

import type { RuntimeDeps, StatResult } from './deps.ts';
import { burn_secure_file_node, load_secure_file_node } from './secure_file.ts';
import { assert_process_id } from './process_id.ts';

/** Create a `RuntimeDeps` backed by Node.js APIs. It also runs on Bun. */
export const create_node_runtime = (): RuntimeDeps => ({
	// === Environment ===
	env_get: (name) => process.env[name],
	env_set: (name, value) => {
		process.env[name] = value;
	},

	// === Process ===
	exit: (code) => process.exit(code),
	probe_process: (pid) => {
		assert_process_id(pid);
		try {
			process.kill(pid, 0);
			return 'running';
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === 'ESRCH') return 'not_found';
			if (code === 'EPERM') return 'not_permitted';
			throw error;
		}
	},

	// === Local File System ===
	stat: async (path): Promise<StatResult | null> => {
		try {
			const s = await stat(path);
			return {
				is_file: s.isFile(),
				is_directory: s.isDirectory(),
				size: s.size,
				mtime_ms: s.mtimeMs
			};
		} catch {
			return null;
		}
	},
	mkdir: async (path, options) => {
		await mkdir(path, options);
	},
	read_text_file: (path) => readFile(path, 'utf-8'),
	read_file: (path) => readFile(path).then((buf) => new Uint8Array(buf)),
	read_secure_file: load_secure_file_node,
	burn_secure_file: burn_secure_file_node,
	write_file_stream: async (path, data) => {
		// The cast crosses Node's `stream/web` `ReadableStream` and the global DOM one
		// (structurally identical here).
		await pipeline(
			Readable.fromWeb(data as unknown as NodeWebReadableStream<Uint8Array>),
			createWriteStream(path)
		);
	},
	readdir: (path) => readdir(path),
	write_text_file: (path, content, options) =>
		writeFile(path, content, {
			encoding: 'utf-8',
			mode: options?.mode,
			flag: options?.exclusive ? 'wx' : 'w'
		}),
	write_file: (path, data) => writeFile(path, data),
	rename: (old_path, new_path) => rename(old_path, new_path),
	fsync: async (path) => {
		// On POSIX, fsync flushes the inode's dirty pages regardless of the fd's
		// open mode, so a read handle is enough (and needs no write permission).
		const handle = await open(path, 'r');
		try {
			await handle.sync();
		} finally {
			await handle.close();
		}
	},
	remove: (path, options) => rm(path, options),

	// === Logging ===
	warn: (...args) => console.warn(...args)
});
