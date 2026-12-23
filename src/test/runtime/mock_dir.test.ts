/**
 * Tests for runtime/mock_dir.ts — the same cases over the mock and a real gro
 * handle, so the mock can't come to answer differently.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';
import { fs } from '@fuzdev/gro/fs.ts';

import type { DirRead, DirRemove, DirWrite } from '#lib/runtime/dir.ts';
import { create_mock_dir } from '#lib/runtime/mock_dir.ts';

type Dir = DirRead & DirWrite & DirRemove;

/** The `kind` an op rejected with, or `null` when it resolved. */
const kind_of = async (op: Promise<unknown>): Promise<unknown> => {
	try {
		await op;
		return null;
	} catch (error) {
		return (error as { kind?: unknown }).kind;
	}
};

const CREATE = { create_new: true } as const;

const cases: Record<string, (dir: Dir) => Promise<void>> = {
	'write creates once, in a directory that exists': async (dir) => {
		assert.strictEqual(await dir.write('a', 'one', CREATE), 'created');
		assert.strictEqual(await dir.write('./a', 'two', CREATE), 'exists');
		assert.strictEqual(await dir.read_text('a'), 'one');
		assert.strictEqual(await kind_of(dir.write('missing/a', '', CREATE)), 'not_found');
	},
	'reads and stats answer for a file, a directory, and nothing': async (dir) => {
		await dir.mkdir('d');
		await dir.write('d/a', 'text', CREATE);
		assert.strictEqual((await dir.stat(''))?.kind, 'directory');
		assert.strictEqual((await dir.stat('d'))?.kind, 'directory');
		assert.strictEqual((await dir.stat('d/a'))?.kind, 'file');
		assert.strictEqual(await dir.stat('b'), null);
		assert.strictEqual(await dir.read_text_if_exists('d/a'), 'text');
		assert.strictEqual(await dir.read_text_if_exists('b'), null);
		assert.strictEqual(await kind_of(dir.read_text('b')), 'not_found');
		assert.strictEqual(await kind_of(dir.read_text_if_exists('d')), 'is_a_directory');
	},
	mkdir: async (dir) => {
		assert.strictEqual(await kind_of(dir.mkdir('x/y')), 'not_found');
		await dir.mkdir('x/y', { recursive: true });
		await dir.mkdir('x/y', { recursive: true });
		assert.strictEqual((await dir.stat('x/y'))?.kind, 'directory');
		assert.strictEqual(await kind_of(dir.mkdir('x')), 'already_exists');
		assert.strictEqual(await kind_of(dir.set_mode('nope', 0o700)), 'not_found');
	},
	'rename replaces a file': async (dir) => {
		await dir.write('a', 'new', CREATE);
		await dir.write('b', 'old', CREATE);
		await dir.rename('a', 'b');
		assert.strictEqual(await dir.read_text('b'), 'new');
		assert.strictEqual(await dir.stat('a'), null);
		assert.strictEqual(await kind_of(dir.rename('a', 'b')), 'not_found');
	},
	'rename moves a directory with its contents': async (dir) => {
		await dir.mkdir('d/e', { recursive: true });
		await dir.write('d/e/a', 'text', CREATE);
		await dir.mkdir('empty');
		await dir.rename('d', 'empty');
		assert.strictEqual(await dir.read_text('empty/e/a'), 'text');
		assert.strictEqual(await dir.stat('d'), null);
		await dir.mkdir('full/x', { recursive: true });
		await dir.write('f', '', CREATE);
		assert.strictEqual(await kind_of(dir.rename('empty', 'full')), 'not_empty');
		assert.strictEqual(await kind_of(dir.rename('empty', 'f')), 'not_a_directory');
		assert.strictEqual(await kind_of(dir.rename('f', 'full')), 'is_a_directory');
		assert.strictEqual(await kind_of(dir.rename('empty', 'empty/e/z')), 'io_error');
	},
	'a path that names a directory': async (dir) => {
		await dir.mkdir('e');
		await dir.write('g', '', CREATE);
		assert.strictEqual(await dir.write('e/..', '', CREATE), 'exists');
		assert.strictEqual(await kind_of(dir.write('e/', '', CREATE)), 'is_a_directory');
		assert.strictEqual(await kind_of(dir.write('e/.', '', CREATE)), 'is_a_directory');
		assert.strictEqual(await kind_of(dir.write('g/', '', CREATE)), 'is_a_directory');
		assert.strictEqual(await kind_of(dir.rename('g', 'new/')), 'not_a_directory');
		assert.strictEqual(await kind_of(dir.rename('g/', 'new')), 'not_a_directory');
		assert.strictEqual(await dir.stat('new'), null);
	},
	'write names the handle itself, or a directory with no parent': async (dir) => {
		await dir.write('f', '', CREATE);
		assert.strictEqual(await dir.write('', 'x', CREATE), 'exists');
		assert.strictEqual(await dir.write('.', 'x', CREATE), 'exists');
		assert.strictEqual(await dir.write('./', 'x', CREATE), 'exists');
		assert.strictEqual(await kind_of(dir.write('new/x/..', '', CREATE)), 'is_a_directory');
		assert.strictEqual(await kind_of(dir.write('no/x/', '', CREATE)), 'not_found');
		assert.strictEqual(await kind_of(dir.write('f/x/', '', CREATE)), 'not_a_directory');
	},
	'a rename takes the way to both ends before a trailing slash': async (dir) => {
		await dir.write('f', '', CREATE);
		assert.strictEqual(await kind_of(dir.rename('f/', 'd/e/f')), 'not_found');
		assert.strictEqual(await kind_of(dir.rename('no/x', 'f/y')), 'not_found');
		assert.strictEqual(await kind_of(dir.rename('f/', 'new')), 'not_a_directory');
	},
	'a rename onto the directory that holds the file': async (dir) => {
		await dir.mkdir('d');
		await dir.write('d/a', '', CREATE);
		assert.strictEqual(await kind_of(dir.rename('d/a', 'd')), 'not_empty');
	},
	'rename onto itself changes nothing': async (dir) => {
		await dir.write('f', 'text', { create_new: true, mode: 0o600 });
		await dir.mkdir('d');
		await dir.rename('f', 'f');
		await dir.rename('d', 'd');
		await dir.rename('d', './d/');
		assert.strictEqual(await dir.read_text('f'), 'text');
		assert.strictEqual((await dir.stat('d'))?.kind, 'directory');
	},
	'a path through a file, for mkdir and a rename target': async (dir) => {
		await dir.write('f', '', CREATE);
		await dir.write('g', '', CREATE);
		assert.strictEqual(await kind_of(dir.mkdir('f/x/y')), 'not_a_directory');
		assert.strictEqual(await kind_of(dir.mkdir('f/x')), 'not_a_directory');
		assert.strictEqual(await kind_of(dir.rename('g', 'f/x/y')), 'not_a_directory');
		assert.strictEqual(await kind_of(dir.rename('g', 'f/x')), 'not_a_directory');
	},
	remove: async (dir) => {
		await dir.mkdir('d/e', { recursive: true });
		await dir.write('d/a', '', CREATE);
		assert.strictEqual(await kind_of(dir.remove('d')), 'not_empty');
		await dir.remove('d', { recursive: true });
		assert.strictEqual(await dir.stat('d'), null);
		assert.strictEqual(await kind_of(dir.remove('d')), 'not_found');
		await dir.remove('d', { missing_ok: true });
		assert.strictEqual(await kind_of(dir.remove('', { recursive: true })), 'io_error');
	},
	'a path through a file, or a file named as a directory': async (dir) => {
		await dir.write('f', '', CREATE);
		const ops = [
			() => dir.stat('f/x'),
			() => dir.read_text_if_exists('f/x'),
			() => dir.remove('f/x', { missing_ok: true }),
			() => dir.stat('f/'),
			() => dir.read_text_if_exists('f/'),
			() => dir.remove('f/')
		];
		for (const op of ops) assert.strictEqual(await kind_of(op()), 'not_a_directory');
		assert.strictEqual(await kind_of(dir.write('d/', '', CREATE)), 'is_a_directory');
		assert.strictEqual(await kind_of(dir.mkdir('f', { recursive: true })), 'already_exists');
		assert.strictEqual(await kind_of(dir.rename('f', '')), 'io_error');
	},
	'a bad mode or a NUL byte is a TypeError': async (dir) => {
		await dir.write('f', '', CREATE);
		const ops = [
			() => dir.set_mode('f', 0o4755),
			() => dir.set_mode('f', '600' as unknown as number),
			() => dir.write('g', '', { create_new: true, mode: 0o10000 }),
			() => dir.mkdir('h', { mode: 0o10000 }),
			() => dir.stat('f\0')
		];
		for (const op of ops) {
			let thrown: unknown = null;
			try {
				await op();
			} catch (error) {
				thrown = error;
			}
			assert.instanceOf(thrown, TypeError);
		}
	},
	'a path that leaves the handle is refused': async (dir) => {
		for (const path of ['../a', '/a', 'd/../../a']) {
			assert.strictEqual(await kind_of(dir.stat(path)), 'outside_root', path);
			assert.strictEqual(await kind_of(dir.write(path, '', CREATE)), 'outside_root', path);
			assert.strictEqual(await kind_of(dir.remove(path)), 'outside_root', path);
		}
	}
};

describe.each(Object.entries(cases))('%s', (_name, run) => {
	test('the mock', () => run(create_mock_dir()));
	test('a gro handle', async () => {
		await using dir = await fs.temp_dir('fuz_mock_dir_');
		await run(dir);
	});
});

test('seeded files get their parents, and modes are recorded', async () => {
	const dir = create_mock_dir({ 'x/y/a': '1' }, '/r');
	assert.strictEqual(dir.path, '/r');
	assert.deepStrictEqual([...dir.mock_dirs].sort(), ['', 'x', 'x/y']);
	await dir.write('b', '', { create_new: true, mode: 0o600 });
	await dir.rename('b', 'c');
	assert.deepStrictEqual([...dir.mock_modes], [['c', 0o600]]);
});

test("mkdir records the mode of each directory it makes, not one that's there", async () => {
	const dir = create_mock_dir({ 'a/f': '' });
	await dir.mkdir('a/b/c', { recursive: true, mode: 0o700 });
	await dir.mkdir('d', { mode: 0o4755 });
	assert.deepStrictEqual(
		[...dir.mock_modes].sort(([a], [b]) => a.localeCompare(b)),
		[
			['a/b', 0o700],
			['a/b/c', 0o700],
			['d', 0o755]
		]
	);
	await using real = await fs.temp_dir('fuz_mock_dir_');
	await real.mkdir('a');
	await real.set_mode('a', 0o750);
	await real.mkdir('a/b/c', { recursive: true, mode: 0o700 });
	assert.strictEqual((await real.stat('a'))?.mode, 0o750);
	assert.strictEqual((await real.stat('a/b'))?.mode, 0o700);
	assert.strictEqual((await real.stat('a/b/c'))?.mode, 0o700);
});

test('a seeded path is a file or a directory, never both', () => {
	assert.throws(() => create_mock_dir({ 'x/a': '', x: '' }), /is_a_directory/);
	assert.throws(() => create_mock_dir({ x: '', 'x/a': '' }), /not_a_directory/);
});
