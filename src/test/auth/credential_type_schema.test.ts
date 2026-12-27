/**
 * Tests for `credential_type_schema.ts` — the closed set of credential types.
 *
 * @module
 */

import { describe, assert, test } from 'vitest';

import {
	BUILTIN_CREDENTIAL_TYPES,
	CREDENTIAL_TYPE_API_TOKEN,
	CREDENTIAL_TYPE_DAEMON_TOKEN,
	CREDENTIAL_TYPE_SESSION
} from '#lib/auth/credential_type_schema.ts';

describe('credential types', () => {
	test('builtins exported as a const tuple', () => {
		assert.deepStrictEqual(
			[...BUILTIN_CREDENTIAL_TYPES],
			[CREDENTIAL_TYPE_SESSION, CREDENTIAL_TYPE_API_TOKEN, CREDENTIAL_TYPE_DAEMON_TOKEN]
		);
	});
});
