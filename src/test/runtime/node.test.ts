/**
 * Tests for runtime/node.ts - the Node.js `RuntimeDeps`, focused on the file
 * I/O that touches a real disk (`write_file_stream` + `stat().size`), and
 * `probe_process`, against real processes. The cast in `write_file_stream`
 * crosses Node's `stream/web` and the global DOM stream types, so only a real
 * write shows that it holds.
 *
 * @module
 */

import { describe, assert, test, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { create_node_runtime } from '#lib/runtime/node.ts';

import { stream_of } from './byte_stream.ts';

const rt = create_node_runtime();

let dir: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), 'fuz_app_node_runtime_'));
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe('create_node_runtime streaming + size', () => {
	test('stat reports the byte size of a file', async () => {
		const path = join(dir, 'sized.txt');
		await rt.write_file(path, new TextEncoder().encode('héllo')); // 6 bytes UTF-8

		const result = await rt.stat(path);

		assert.ok(result);
		assert.strictEqual(result.is_file, true);
		assert.strictEqual(result.size, 6);
	});

	test('stat reports a directory as a directory (size is OS-defined, not asserted)', async () => {
		const result = await rt.stat(dir);

		assert.ok(result);
		assert.strictEqual(result.is_directory, true);
		assert.strictEqual(result.is_file, false);
		// `size` for a directory is the OS-reported entry size (filesystem-dependent),
		// not necessarily 0 — see `StatResult.size`. Only assert it is a number.
		assert.strictEqual(typeof result.size, 'number');
	});

	test('write_file_stream writes a multi-chunk stream', async () => {
		const path = join(dir, 'rt.bin');
		const chunks = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5]), new Uint8Array([6])];

		await rt.write_file_stream(path, stream_of(chunks));
		const result = await rt.read_file(path);

		assert.deepStrictEqual(result, new Uint8Array([1, 2, 3, 4, 5, 6]));
		assert.strictEqual((await rt.stat(path))?.size, 6);
	});
});

describe('create_node_runtime probe_process', () => {
	test('this process is running', () => {
		assert.strictEqual(rt.probe_process(process.pid), 'running');
	});

	test('an exited child is not found', () => {
		const child = spawnSync(process.execPath, ['-e', '']);
		assert.strictEqual(child.status, 0);
		assert.strictEqual(rt.probe_process(child.pid), 'not_found');
	});

	test.skipIf(process.getuid?.() === 0)("another user's process is not permitted", () => {
		// pid 1 is init, owned by root
		assert.strictEqual(rt.probe_process(1), 'not_permitted');
	});

	test('a pid naming no single process throws before signaling anything', () => {
		for (const pid of [0, -1, -process.pid, 1.5, NaN, Infinity, 2 ** 31]) {
			assert.throws(() => rt.probe_process(pid), RangeError, undefined, String(pid));
		}
	});
});
