/**
 * Tests for `grant_path_schema.ts` — the closed set of grant paths.
 *
 * @module
 */

import { describe, assert, test } from 'vitest';

import {
	BUILTIN_GRANT_PATHS,
	GRANT_PATH_ADMIN,
	GRANT_PATH_BOOTSTRAP,
	GRANT_PATH_SELF_SERVICE,
	GRANT_PATH_SYSTEM
} from '#lib/auth/grant_path_schema.ts';

describe('grant paths', () => {
	test('builtins exported as a const tuple', () => {
		assert.deepStrictEqual(
			[...BUILTIN_GRANT_PATHS],
			[GRANT_PATH_ADMIN, GRANT_PATH_SELF_SERVICE, GRANT_PATH_SYSTEM, GRANT_PATH_BOOTSTRAP]
		);
	});
});
