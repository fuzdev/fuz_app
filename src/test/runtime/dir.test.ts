/**
 * Tests for runtime/dir.ts — that gro's directory handles satisfy fuz_app's
 * interfaces, so a gro task root can hand them straight to its helpers, and
 * the atomic write and path helpers over them.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';
import type { FsDir, FsReadDir } from '@fuzdev/gro/fs.ts';
import type { FsOpenedPath } from '@fuzdev/gro/fs_paths.ts';

import {
	join_dir_path,
	to_dir_display_path,
	write_dir_file_atomic,
	type DirPath,
	type DirRead,
	type DirRemove,
	type DirWrite
} from '#lib/runtime/dir.ts';
import { create_mock_dir } from '#lib/runtime/mock_dir.ts';

// Type-level assertions — compile error if gro's shapes stop satisfying fuz_app's.

test('a gro FsReadDir satisfies DirRead', () => {
	const _check: DirRead = {} as FsReadDir;
	_check;
});

test('a gro FsDir satisfies DirRead, DirWrite, and DirRemove', () => {
	const _check: DirRead & DirWrite & DirRemove = {} as FsDir;
	_check;
});

test('a gro FsOpenedPath satisfies DirPath', () => {
	const _check: DirPath<DirRead & DirWrite & DirRemove> = {} as FsOpenedPath;
	_check;
});

test('join_dir_path and to_dir_display_path', () => {
	assert.strictEqual(join_dir_path('', 'a'), 'a');
	assert.strictEqual(join_dir_path('d', 'a'), 'd/a');
	assert.strictEqual(join_dir_path('d/', 'a'), 'd/a');
	assert.strictEqual(to_dir_display_path({ dir: { path: '/r' }, path: '' }), '/r');
	assert.strictEqual(to_dir_display_path({ dir: { path: '/r' }, path: '' }, 'a'), '/r/a');
	assert.strictEqual(to_dir_display_path({ dir: { path: '/r' }, path: 'd' }, 'a'), '/r/d/a');
	assert.strictEqual(to_dir_display_path({ dir: { path: '/' }, path: 'd' }), '/d');
});

describe('write_dir_file_atomic', () => {
	test('creates a temp file beside the target with its mode, then renames it over', async () => {
		const dir = create_mock_dir({ 'd/file': 'old' });
		dir.mock_modes.set('d/file', 0o644);
		const writes: Array<[path: string, mode: number | undefined]> = [];
		const { write } = dir;
		dir.write = (path, data, options) => {
			writes.push([path, options.mode]);
			return write(path, data, options);
		};
		await write_dir_file_atomic(dir, 'd/file', 'one', { mode: 0o600 });
		assert.strictEqual(dir.mock_modes.get('d/file'), 0o600);
		await write_dir_file_atomic(dir, 'd/file', 'two', { mode: 0o600 });

		assert.deepStrictEqual([...dir.mock_files], [['d/file', 'two']]);
		for (const [path, mode] of writes) {
			assert.match(path, /^d\/\.file\.tmp\.[\w-]{22}$/);
			assert.strictEqual(mode, 0o600);
		}
		assert.notStrictEqual(writes[0]![0], writes[1]![0]);
	});

	test('a write that fails partway leaves the target alone and no temp file', async () => {
		const dir = create_mock_dir({ file: 'old' });
		const { write } = dir;
		dir.write = async (path, _data, options) => {
			await write(path, 'hal', options);
			throw new Error('disk full');
		};
		await assert_rejects(() => write_dir_file_atomic(dir, 'file', 'half'), /disk full/);
		assert.deepStrictEqual([...dir.mock_files], [['file', 'old']]);
	});

	test('a failed rename removes the temp file, and its error outlives a failed removal', async () => {
		for (const removable of [true, false]) {
			const dir = create_mock_dir({ file: 'old' });
			dir.rename = () => Promise.reject(new Error('rename failed'));
			if (!removable) dir.remove = () => Promise.reject(new Error('remove failed'));
			await assert_rejects(() => write_dir_file_atomic(dir, 'file', 'new'), /rename failed/);
			assert.strictEqual(dir.mock_files.get('file'), 'old');
			assert.strictEqual(dir.mock_files.size, removable ? 1 : 2);
		}
	});

	test('a temp name already taken is refused and left alone', async () => {
		const dir = create_mock_dir({ file: 'old' });
		dir.write = async () => 'exists';
		dir.remove = () => Promise.reject(new Error('remove must not be called'));
		await assert_rejects(() => write_dir_file_atomic(dir, 'file', 'new'), /already exists/);
		assert.deepStrictEqual([...dir.mock_files], [['file', 'old']]);
	});

	test('a path that names a directory is refused before anything is written', async () => {
		const dir = create_mock_dir({ 'x/a': '' });
		for (const path of ['x/', 'x/.', 'x/..', '', '.']) {
			await assert_rejects(() => write_dir_file_atomic(dir, path, 'new'), /names a directory/);
		}
		assert.deepStrictEqual([...dir.mock_files], [['x/a', '']]);
	});
});
