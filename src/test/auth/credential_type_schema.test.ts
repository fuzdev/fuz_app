/**
 * Tests for `credential_type_schema.ts` — the closed set of credential types
 * and the name schema.
 *
 * @module
 */

import { describe, assert, test } from 'vitest';
import { is, parse } from '@fuzdev/fuz_schema/schema.ts';

import {
	BUILTIN_CREDENTIAL_TYPES,
	builtin_credential_type_meta,
	CREDENTIAL_TYPE_API_TOKEN,
	CREDENTIAL_TYPE_DAEMON_TOKEN,
	CREDENTIAL_TYPE_SESSION,
	CredentialTypeName
} from '#lib/auth/credential_type_schema.ts';
import { NAME_LENGTH_MAX } from '#lib/auth/name_schema.ts';

describe('credential types', () => {
	test('CredentialTypeName refuses runs of underscores', () => {
		for (const name of [
			'a',
			'sso_assertion',
			'a_b_c',
			`${'a_'.repeat(NAME_LENGTH_MAX / 2 - 1)}aa`
		]) {
			assert.ok(is(CredentialTypeName, name), name);
		}
		for (const name of ['a__b', 'a___b', 'a_b__c', '__ab', 'ab__', '__', '_', '']) {
			assert.ok(!is(CredentialTypeName, name), name);
		}
	});

	test('CredentialTypeName is capped at NAME_LENGTH_MAX characters', () => {
		const at_max = 'a'.repeat(NAME_LENGTH_MAX);
		const over_max = 'a'.repeat(NAME_LENGTH_MAX + 1);
		assert.ok(is(CredentialTypeName, at_max));
		const over = parse(CredentialTypeName, over_max);
		assert.ok(!over.ok);
		assert.strictEqual(
			over.issues[0]!.message,
			'Credential-type names must be at most 64 characters'
		);
	});

	test('builtins exported as a const tuple', () => {
		assert.deepStrictEqual(
			[...BUILTIN_CREDENTIAL_TYPES],
			[CREDENTIAL_TYPE_SESSION, CREDENTIAL_TYPE_API_TOKEN, CREDENTIAL_TYPE_DAEMON_TOKEN]
		);
	});

	test('builtin metadata describes each entry', () => {
		assert.strictEqual(builtin_credential_type_meta.size, 3);
		for (const name of BUILTIN_CREDENTIAL_TYPES) {
			assert.ok(builtin_credential_type_meta.get(name)?.description);
		}
	});
});
