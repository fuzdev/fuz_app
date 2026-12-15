/**
 * Tests for `update_env_variable` over a real gro directory handle: the mode it
 * publishes and the paths the handle refuses, which the mock doesn't model.
 *
 * @module
 */

import { assert, test } from 'vitest';
import { mkdir, readFile, readdir, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';
import { fs } from '@fuzdev/gro/fs.ts';

import { update_env_variable } from '#lib/env/update_env_variable.ts';

test('replaces a permissive file with one at 0600, leaving no temp file', async () => {
	await using dir = await fs.temp_dir('fuz_update_env_');
	const env_path = join(dir.path, '.env');
	await writeFile(env_path, 'A=1\n', { mode: 0o644 });
	await update_env_variable(dir, '.env', 'B', '2');
	assert.strictEqual(await readFile(env_path, 'utf-8'), 'A=1\nB="2"\n');
	assert.strictEqual((await stat(env_path)).mode & 0o777, 0o600);
	assert.deepStrictEqual(await readdir(dir.path), ['.env']);
});

test('refuses an env file that links out of the directory, its target untouched', async () => {
	await using dir = await fs.temp_dir('fuz_update_env_');
	const outside = join(dir.path, 'outside');
	await writeFile(outside, 'A=1\n');
	await mkdir(join(dir.path, 'project'));
	await symlink(outside, join(dir.path, 'project/.env'));
	await assert_rejects(
		() => update_env_variable(dir.dir('project'), '.env', 'A', '2'),
		/outside_root/
	);
	assert.strictEqual(await readFile(outside, 'utf-8'), 'A=1\n');
});
