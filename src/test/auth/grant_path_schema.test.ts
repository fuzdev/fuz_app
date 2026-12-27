/**
 * Tests for `grant_path_schema.ts` — the closed set of grant paths and the
 * name schema.
 *
 * @module
 */

import { describe, assert, test } from 'vitest';
import { is, parse } from '@fuzdev/fuz_schema/schema.ts';

import {
	BUILTIN_GRANT_PATHS,
	builtin_grant_path_meta,
	GRANT_PATH_ADMIN,
	GRANT_PATH_BOOTSTRAP,
	GRANT_PATH_SELF_SERVICE,
	GRANT_PATH_SYSTEM,
	GrantPathName
} from '#lib/auth/grant_path_schema.ts';
import { NAME_LENGTH_MAX } from '#lib/auth/name_schema.ts';

describe('grant paths', () => {
	test('GrantPathName refuses runs of underscores', () => {
		for (const name of ['a', 'invite_only', 'a_b_c', `${'a_'.repeat(NAME_LENGTH_MAX / 2 - 1)}aa`]) {
			assert.ok(is(GrantPathName, name), name);
		}
		for (const name of ['a__b', 'a___b', 'a_b__c', '__ab', 'ab__', '__', '_', '']) {
			assert.ok(!is(GrantPathName, name), name);
		}
	});

	test('GrantPathName is capped at NAME_LENGTH_MAX characters', () => {
		const at_max = 'a'.repeat(NAME_LENGTH_MAX);
		const over_max = 'a'.repeat(NAME_LENGTH_MAX + 1);
		assert.ok(is(GrantPathName, at_max));
		const over = parse(GrantPathName, over_max);
		assert.ok(!over.ok);
		assert.strictEqual(over.issues[0]!.message, 'Grant-path names must be at most 64 characters');
	});

	test('builtins exported as a const tuple', () => {
		assert.deepStrictEqual(
			[...BUILTIN_GRANT_PATHS],
			[GRANT_PATH_ADMIN, GRANT_PATH_SELF_SERVICE, GRANT_PATH_SYSTEM, GRANT_PATH_BOOTSTRAP]
		);
	});

	test('builtin metadata describes each entry', () => {
		assert.strictEqual(builtin_grant_path_meta.size, 4);
		for (const name of BUILTIN_GRANT_PATHS) {
			assert.ok(builtin_grant_path_meta.get(name)?.description);
		}
	});
});
