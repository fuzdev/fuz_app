/**
 * Tests for runtime/mock.ts - MockRuntime smoke tests.
 *
 * Verifies the mock runtime behaves correctly for tests that depend on it.
 *
 * @module
 */

import { describe, assert, test } from 'vitest';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';

import {
	create_mock_program,
	create_mock_runtime,
	mock_program_exit,
	reset_mock_runtime,
	MockExitError
} from '#lib/runtime/mock.ts';

import { collect_stream, stream_of } from './byte_stream.ts';

describe('create_mock_runtime', () => {
	test('creates a runtime with default empty state', () => {
		const rt = create_mock_runtime();

		assert.strictEqual(rt.args.length, 0);
		assert.strictEqual(rt.mock_env.size, 0);
		assert.strictEqual(rt.mock_fs.size, 0);
		assert.strictEqual(rt.mock_dirs.size, 0);
		assert.strictEqual(rt.exit_calls.length, 0);
		assert.strictEqual(rt.mock_processes.size, 0);
	});

	test('accepts CLI args', () => {
		const rt = create_mock_runtime(['apply', 'config.ts']);

		assert.strictEqual(rt.args.length, 2);
		assert.strictEqual(rt.args[0], 'apply');
		assert.strictEqual(rt.args[1], 'config.ts');
	});
});

describe('environment', () => {
	test('env_get/env_set round-trips', () => {
		const rt = create_mock_runtime();

		rt.env_set('HOME', '/home/test');

		assert.strictEqual(rt.env_get('HOME'), '/home/test');
		assert.strictEqual(rt.env_get('MISSING'), undefined);
	});

	test('env_all returns all variables', () => {
		const rt = create_mock_runtime();
		rt.env_set('A', '1');
		rt.env_set('B', '2');

		const all = rt.env_all();

		assert.strictEqual(all.A, '1');
		assert.strictEqual(all.B, '2');
	});
});

describe('file system', () => {
	test('write_text_file and read_text_file round-trip', async () => {
		const rt = create_mock_runtime();

		await rt.write_text_file('/tmp/test.txt', 'hello');
		const content = await rt.read_text_file('/tmp/test.txt');

		assert.strictEqual(content, 'hello');
	});

	test('read_text_file throws ENOENT for missing files', async () => {
		const rt = create_mock_runtime();

		const err = await assert_rejects(() => rt.read_text_file('/nonexistent'));
		assert.strictEqual((err as NodeJS.ErrnoException).code, 'ENOENT');
	});

	test('stat returns file info for files', async () => {
		const rt = create_mock_runtime();
		rt.mock_fs.set('/file.txt', 'content');

		const result = await rt.stat('/file.txt');

		assert.ok(result);
		assert.strictEqual(result.is_file, true);
		assert.strictEqual(result.is_directory, false);
	});

	test('stat reports byte size for text and binary files', async () => {
		const rt = create_mock_runtime();
		// 'héllo' is 6 bytes UTF-8 (the 'é' is two bytes), not 5 chars.
		rt.mock_fs.set('/text.txt', 'héllo');
		rt.mock_fs_bytes.set('/bin.dat', new Uint8Array([1, 2, 3, 4]));

		assert.strictEqual((await rt.stat('/text.txt'))?.size, 6);
		assert.strictEqual((await rt.stat('/bin.dat'))?.size, 4);
	});

	test('stat returns dir info for directories', async () => {
		const rt = create_mock_runtime();
		rt.mock_dirs.add('/mydir');

		const result = await rt.stat('/mydir');

		assert.ok(result);
		assert.strictEqual(result.is_file, false);
		assert.strictEqual(result.is_directory, true);
		assert.strictEqual(result.size, 0);
	});

	test('stat returns null for nonexistent paths', async () => {
		const rt = create_mock_runtime();

		const result = await rt.stat('/nope');

		assert.strictEqual(result, null);
	});

	test('rename moves files', async () => {
		const rt = create_mock_runtime();
		rt.mock_fs.set('/old.txt', 'data');

		await rt.rename('/old.txt', '/new.txt');

		assert.strictEqual(rt.mock_fs.has('/old.txt'), false);
		assert.strictEqual(rt.mock_fs.get('/new.txt'), 'data');
	});

	test("rename carries the owner and replaces the target's", async () => {
		const rt = create_mock_runtime();
		rt.mock_fs.set('/a', 'a');
		rt.mock_fs_owners.set('/a', 0);
		rt.mock_fs.set('/b', 'b');
		rt.mock_fs_owners.set('/b', 1001);

		await rt.rename('/a', '/c');
		await rt.rename('/c', '/b');

		assert.deepStrictEqual([...rt.mock_fs_owners], [['/b', 0]]);
	});

	test('a write or a rename replaces a file stored as the other of text and bytes', async () => {
		const rt = create_mock_runtime();
		const bytes = new TextEncoder().encode('new');
		const replacements: Record<string, () => Promise<void>> = {
			'/write_text_file': async () => {
				await rt.write_file('/write_text_file', new Uint8Array([1]));
				await rt.write_text_file('/write_text_file', 'new');
			},
			'/write_file': async () => {
				await rt.write_text_file('/write_file', 'old');
				await rt.write_file('/write_file', bytes);
			},
			'/write_file_stream': async () => {
				await rt.write_text_file('/write_file_stream', 'old');
				await rt.write_file_stream('/write_file_stream', stream_of([bytes]));
			},
			'/rename_bytes': async () => {
				await rt.write_text_file('/rename_bytes', 'old');
				await rt.write_file('/from', bytes);
				await rt.rename('/from', '/rename_bytes');
			},
			'/rename_text': async () => {
				await rt.write_file('/rename_text', new Uint8Array([1]));
				await rt.write_text_file('/from', 'new');
				await rt.rename('/from', '/rename_text');
			}
		};
		for (const [path, replace] of Object.entries(replacements)) {
			await replace();
			assert.strictEqual(await rt.read_text_file(path), 'new', path);
			assert.deepStrictEqual(await rt.read_file(path), bytes, path);
		}
	});

	test('rename onto itself keeps the file and its mode', async () => {
		const rt = create_mock_runtime();
		await rt.write_text_file('/a', 'data', { mode: 0o600 });

		await rt.rename('/a', '/a');

		assert.strictEqual(rt.mock_fs.get('/a'), 'data');
		assert.strictEqual(rt.mock_fs_modes.get('/a'), 0o600);
	});

	test('renaming a missing path leaves the target as it was', async () => {
		const rt = create_mock_runtime();
		await rt.write_text_file('/a', 'data', { mode: 0o600 });
		rt.mock_fs_links.set('/a', 2);
		rt.mock_fs_owners.set('/a', 0);

		await rt.rename('/missing', '/a');

		assert.strictEqual(rt.mock_fs.get('/a'), 'data');
		assert.strictEqual(rt.mock_fs_modes.get('/a'), 0o600);
		assert.strictEqual(rt.mock_fs_links.get('/a'), 2);
		assert.strictEqual(rt.mock_fs_owners.get('/a'), 0);
	});

	test('mode applies only to a file the write creates', async () => {
		const rt = create_mock_runtime();
		await rt.write_text_file('/secret', 'old');
		await rt.write_text_file('/secret', 'new', { mode: 0o600 });
		await assert_rejects(() => rt.read_secure_file('/secret'), /insecure permissions/);

		await rt.write_text_file('/fresh', 'a', { mode: 0o600 });
		await rt.write_text_file('/fresh', 'b', { mode: 0o644 });
		assert.strictEqual(rt.mock_fs_modes.get('/fresh'), 0o600);
	});

	test('an exclusive write refuses a path a directory holds', async () => {
		const rt = create_mock_runtime();
		await rt.mkdir('/dir');

		const err = await assert_rejects(() => rt.write_text_file('/dir', 'x', { exclusive: true }));
		assert.strictEqual((err as NodeJS.ErrnoException).code, 'EEXIST');
	});

	test('a file never takes the place of a directory, as on node', async () => {
		const rt = create_mock_runtime();
		await rt.mkdir('/dir');
		await rt.write_text_file('/file', 'text');
		await rt.write_file('/bytes', new Uint8Array([1]));
		const ops: Record<string, () => Promise<void>> = {
			write_text_file: () => rt.write_text_file('/dir', 'x'),
			write_file: () => rt.write_file('/dir', new Uint8Array([1])),
			write_file_stream: () => rt.write_file_stream('/dir', stream_of([new Uint8Array([1])])),
			'rename of text': () => rt.rename('/file', '/dir'),
			'rename of bytes': () => rt.rename('/bytes', '/dir')
		};
		for (const [name, op] of Object.entries(ops)) {
			const err = await assert_rejects(op);
			assert.strictEqual((err as NodeJS.ErrnoException).code, 'EISDIR', name);
			assert.isTrue((await rt.stat('/dir'))?.is_directory, name);
		}
		// a directory that holds the file has its own code
		await rt.write_text_file('/dir/a', 'text');
		const err = await assert_rejects(() => rt.rename('/dir/a', '/dir'));
		assert.strictEqual((err as NodeJS.ErrnoException).code, 'ENOTEMPTY');
		assert.strictEqual(await rt.read_text_file('/file'), 'text');
		assert.deepStrictEqual(await rt.read_file('/bytes'), new Uint8Array([1]));
	});

	test('mkdir refuses a path a file holds, or one through a file', async () => {
		const rt = create_mock_runtime();
		await rt.write_text_file('/file', 'text');
		await rt.write_file('/bytes', new Uint8Array([1]));
		const cases: Array<[path: string, recursive: boolean, code: string]> = [
			['/file', false, 'EEXIST'],
			['/file', true, 'EEXIST'],
			['/bytes', false, 'EEXIST'],
			['/bytes', true, 'EEXIST'],
			['/file/a/b', true, 'ENOTDIR']
		];
		for (const [path, recursive, code] of cases) {
			const label = `${path} recursive=${recursive}`;
			const err = await assert_rejects(() => rt.mkdir(path, { recursive }));
			assert.strictEqual((err as NodeJS.ErrnoException).code, code, label);
		}
		assert.strictEqual(rt.mock_dirs.size, 0);
	});

	test('mkdir recursive keeps a relative path relative', async () => {
		const rt = create_mock_runtime();

		await rt.mkdir('a/b', { recursive: true });

		assert.deepStrictEqual([...rt.mock_dirs], ['a', 'a/b']);
		assert.isTrue((await rt.stat('a/b'))?.is_directory);
	});

	test('a text read keeps a BOM, as on node', async () => {
		const rt = create_mock_runtime();
		await rt.write_file('/bom', new Uint8Array([0xef, 0xbb, 0xbf, 0x41]));

		assert.strictEqual(await rt.read_text_file('/bom'), '\uFEFFA');
		assert.strictEqual((await rt.read_text_from_offset('/bom', 0)).content, '\uFEFFA');
	});

	test('changing the bytes written or read leaves the file as it was', async () => {
		const rt = create_mock_runtime();
		const original = new Uint8Array([1, 2]);
		// a `Buffer`, whose own `slice` shares its memory
		const written = Buffer.from(original);
		await rt.write_file('/a', written);
		rt.mock_fs_modes.set('/a', 0o600);
		written[0] = 9;
		assert.deepStrictEqual(await rt.read_file('/a'), original);

		const reads: Record<string, () => Promise<Uint8Array>> = {
			read_file: () => rt.read_file('/a'),
			read_secure_file: () => rt.read_secure_file('/a'),
			read_file_stream: async () => {
				const { value } = await (await rt.read_file_stream('/a')).getReader().read();
				assert.ok(value);
				return value;
			}
		};
		for (const [name, read] of Object.entries(reads)) {
			(await read())[0] = 9;
			assert.deepStrictEqual(await rt.read_file('/a'), original, name);
		}
	});

	test('mkdir recursive creates intermediate dirs', async () => {
		const rt = create_mock_runtime();

		await rt.mkdir('/a/b/c', { recursive: true });

		assert.ok(rt.mock_dirs.has('/a'));
		assert.ok(rt.mock_dirs.has('/a/b'));
		assert.ok(rt.mock_dirs.has('/a/b/c'));
	});

	test('remove deletes files and dirs', async () => {
		const rt = create_mock_runtime();
		rt.mock_fs.set('/file', 'x');
		rt.mock_dirs.add('/dir');

		await rt.remove('/file');
		await rt.remove('/dir');

		assert.strictEqual(rt.mock_fs.has('/file'), false);
		assert.strictEqual(rt.mock_dirs.has('/dir'), false);
	});

	test('a recursive remove clears every entry under the path, leaving siblings', async () => {
		const rt = create_mock_runtime();
		rt.mock_dirs.add('/d');
		rt.mock_dirs.add('/d/sub');
		rt.mock_fs.set('/d/sub/text', 'x');
		rt.mock_fs_bytes.set('/d/bytes', new Uint8Array([1]));
		rt.mock_fs_modes.set('/d/sub/text', 0o600);
		rt.mock_fs_links.set('/d/sub/text', 2);
		rt.mock_fs_owners.set('/d/sub/text', 0);
		// a sibling whose name only shares the prefix string survives
		rt.mock_fs.set('/dd', 'y');
		rt.mock_fs_modes.set('/dd', 0o600);
		rt.mock_fs_links.set('/dd', 2);
		rt.mock_fs_owners.set('/dd', 0);

		await rt.remove('/d', { recursive: true });

		assert.deepStrictEqual([...rt.mock_dirs], []);
		assert.deepStrictEqual([...rt.mock_fs.keys()], ['/dd']);
		assert.deepStrictEqual([...rt.mock_fs_bytes.keys()], []);
		assert.deepStrictEqual([...rt.mock_fs_modes.keys()], ['/dd']);
		assert.deepStrictEqual([...rt.mock_fs_links.keys()], ['/dd']);
		assert.deepStrictEqual([...rt.mock_fs_owners.keys()], ['/dd']);
	});
});

describe('burn_secure_file', () => {
	test('removes the file and its mode, then reads as already gone', async () => {
		const rt = create_mock_runtime();
		await rt.write_text_file('/token', 'secret', { mode: 0o600 });

		assert.strictEqual(await rt.burn_secure_file('/token'), 'burned');
		assert.strictEqual(rt.mock_fs.has('/token'), false);
		assert.strictEqual(rt.mock_fs_modes.has('/token'), false);
		assert.strictEqual(await rt.burn_secure_file('/token'), 'already_gone');
	});

	test('refuses a directory', async () => {
		const rt = create_mock_runtime();
		await rt.mkdir('/dir');
		await assert_rejects(() => rt.burn_secure_file('/dir'), /EISDIR/);
		assert.isTrue(rt.mock_dirs.has('/dir'));
	});
});

describe('streaming file system', () => {
	test('read_file_stream yields the stored bytes', async () => {
		const rt = create_mock_runtime();
		const bytes = new Uint8Array([10, 20, 30]);
		rt.mock_fs_bytes.set('/data.bin', bytes);

		const result = await collect_stream(await rt.read_file_stream('/data.bin'));

		assert.deepStrictEqual(result, bytes);
	});

	test('read_file_stream reads text-stored files as UTF-8 bytes', async () => {
		const rt = create_mock_runtime();
		rt.mock_fs.set('/note.txt', 'hi');

		const result = await collect_stream(await rt.read_file_stream('/note.txt'));

		assert.deepStrictEqual(result, new TextEncoder().encode('hi'));
	});

	test('read_file_stream throws ENOENT for missing files', async () => {
		const rt = create_mock_runtime();

		const err = await assert_rejects(() => rt.read_file_stream('/missing'));
		assert.strictEqual((err as NodeJS.ErrnoException).code, 'ENOENT');
	});

	test('write_file_stream drains a multi-chunk stream into one file', async () => {
		const rt = create_mock_runtime();

		await rt.write_file_stream(
			'/out.bin',
			stream_of([new Uint8Array([1, 2]), new Uint8Array([3]), new Uint8Array([4, 5])])
		);

		assert.deepStrictEqual(rt.mock_fs_bytes.get('/out.bin'), new Uint8Array([1, 2, 3, 4, 5]));
	});

	test('write then read round-trips byte-for-byte', async () => {
		const rt = create_mock_runtime();
		const bytes = new Uint8Array([255, 0, 128, 64]);

		await rt.write_file_stream('/rt.bin', stream_of([bytes]));
		const result = await collect_stream(await rt.read_file_stream('/rt.bin'));

		assert.deepStrictEqual(result, bytes);
	});

	test('atomic recipe: write to temp then rename is readable at the final path', async () => {
		const rt = create_mock_runtime();
		const bytes = new Uint8Array([7, 7, 7]);

		await rt.write_file_stream('/final.bin.tmp', stream_of([bytes]));
		await rt.rename('/final.bin.tmp', '/final.bin');

		assert.strictEqual(rt.mock_fs_bytes.has('/final.bin.tmp'), false);
		const result = await collect_stream(await rt.read_file_stream('/final.bin'));
		assert.deepStrictEqual(result, bytes);
	});
});

describe('process', () => {
	test('exit throws MockExitError and records code', () => {
		const rt = create_mock_runtime();

		try {
			rt.exit(1);
		} catch (err) {
			assert.ok(err instanceof MockExitError);
			assert.strictEqual(err.code, 1);
			assert.strictEqual(rt.exit_calls.length, 1);
			assert.strictEqual(rt.exit_calls[0], 1);
			return;
		}
		assert.fail('should have thrown');
	});

	test('cwd returns mock path', () => {
		const rt = create_mock_runtime();

		assert.strictEqual(rt.cwd(), '/mock/cwd');
	});
});

describe('probe_process', () => {
	test('a pid with no mock process is not found', () => {
		const rt = create_mock_runtime();
		assert.strictEqual(rt.probe_process(4242), 'not_found');
	});

	test('answers from mock_processes', () => {
		const rt = create_mock_runtime();
		rt.mock_processes.set(4242, 'running');
		rt.mock_processes.set(1, 'not_permitted');
		assert.strictEqual(rt.probe_process(4242), 'running');
		assert.strictEqual(rt.probe_process(1), 'not_permitted');
	});

	test('a pid naming no single process throws, as the real runtime does', () => {
		const rt = create_mock_runtime();
		rt.mock_processes.set(0, 'running');
		for (const pid of [0, -1, 1.5, NaN, 2 ** 31]) {
			assert.throws(() => rt.probe_process(pid), RangeError, undefined, String(pid));
		}
	});
});

describe('create_mock_program', () => {
	test('records each call and exits 0 by default', async () => {
		const program = create_mock_program();
		const output = await program.out(['--version']);
		assert.deepStrictEqual(output, mock_program_exit(0));
		assert.deepStrictEqual(program.calls, [['--version']]);
	});

	test('answers from respond, and records a copy of the args', async () => {
		const program = create_mock_program((args) =>
			args[0] === 'fail' ? mock_program_exit(2, 'boom') : mock_program_exit(0, '', 'ok')
		);
		const args = ['fail'];
		assert.deepStrictEqual(await program.out(args), {
			kind: 'exited',
			code: 2,
			stdout: '',
			stderr: 'boom'
		});
		args.push('mutated');
		assert.deepStrictEqual(await program.out(['x']), {
			kind: 'exited',
			code: 0,
			stdout: 'ok',
			stderr: ''
		});
		assert.deepStrictEqual(program.calls, [['fail'], ['x']]);
	});

	test('a respond that throws rejects the call, as a program that cannot start', async () => {
		const program = create_mock_program(() => {
			throw new Error('launch failed');
		});
		await assert_rejects(() => program.out([]), /launch failed/);
		assert.strictEqual(program.calls.length, 1);
	});
});

describe('reset_mock_runtime', () => {
	test('clears all state', () => {
		const rt = create_mock_runtime(['arg']);
		rt.mock_env.set('X', '1');
		rt.mock_fs.set('/f', 'c');
		rt.mock_dirs.add('/d');
		rt.mock_fs_modes.set('/f', 0o600);
		rt.mock_processes.set(4242, 'running');
		try {
			rt.exit(0);
		} catch {
			// expected
		}

		reset_mock_runtime(rt);

		assert.strictEqual(rt.mock_env.size, 0);
		assert.strictEqual(rt.mock_fs.size, 0);
		assert.strictEqual(rt.mock_dirs.size, 0);
		assert.strictEqual(rt.exit_calls.length, 0);
		assert.strictEqual(rt.mock_fs_modes.size, 0);
		assert.strictEqual(rt.mock_processes.size, 0);
	});
});

describe('MockExitError', () => {
	test('has correct name and code', () => {
		const err = new MockExitError(42);

		assert.strictEqual(err.name, 'MockExitError');
		assert.strictEqual(err.code, 42);
		assert.strictEqual(err.message, 'exit(42)');
		assert.ok(err instanceof Error);
	});
});
