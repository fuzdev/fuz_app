/**
 * Tests for `account_action_specs.ts` — the length cap on
 * `account_token_create`'s `name`, and `account_token_revoke`'s
 * `@fuzdev/fuz_schema` schemas.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';
import { is, is_schema, parse } from '@fuzdev/fuz_schema/schema.ts';

import {
	API_TOKEN_NAME_LENGTH_MAX,
	AccountTokenCreateInput,
	AccountTokenRevokeInput,
	AccountTokenRevokeOutput,
	account_token_revoke_action_spec
} from '#lib/auth/account_action_specs.ts';
import { action_manifest_entry } from '#lib/testing/cross_backend/action_manifest.ts';

const base = { scope: { kind: 'full' }, lifetime: { kind: 'eternal' } } as const;

describe('AccountTokenCreateInput name', () => {
	test('defaults when omitted', () => {
		const parsed = parse(AccountTokenCreateInput, base);
		assert.ok(parsed.ok);
		assert.strictEqual(parsed.value.name, 'CLI token');
	});

	test('admits a name at the cap and refuses one past it', () => {
		const at_cap = parse(AccountTokenCreateInput, {
			...base,
			name: 'a'.repeat(API_TOKEN_NAME_LENGTH_MAX)
		});
		assert.ok(at_cap.ok);
		assert.strictEqual(at_cap.value.name.length, API_TOKEN_NAME_LENGTH_MAX);
		assert.ok(
			!is(AccountTokenCreateInput, { ...base, name: 'a'.repeat(API_TOKEN_NAME_LENGTH_MAX + 1) })
		);
	});

	test('counts UTF-16 code units, so an astral character costs two', () => {
		const astral = '\u{1F600}';
		// the cap is odd: the largest whole number of astral characters, plus one unit
		const at_cap = astral.repeat((API_TOKEN_NAME_LENGTH_MAX - 1) / 2) + 'a';
		assert.strictEqual(at_cap.length, API_TOKEN_NAME_LENGTH_MAX);
		assert.ok(is(AccountTokenCreateInput, { ...base, name: at_cap }));
		assert.ok(!is(AccountTokenCreateInput, { ...base, name: at_cap + 'a' }));
		assert.ok(
			!is(AccountTokenCreateInput, {
				...base,
				name: astral.repeat((API_TOKEN_NAME_LENGTH_MAX + 1) / 2)
			})
		);
	});
});

describe('account_token_revoke schemas', () => {
	test('are fuz_schema schemas', () => {
		assert.ok(is_schema(AccountTokenRevokeInput));
		assert.ok(is_schema(AccountTokenRevokeOutput));
	});

	test('the action manifest entry reads an object input', () => {
		assert.deepStrictEqual(action_manifest_entry(account_token_revoke_action_spec), {
			method: 'account_token_revoke',
			input: 'object',
			side_effects: true,
			account: 'required',
			actor: 'none',
			roles: [],
			credential_types: ['session'],
			rate_limit: 'account',
			id_access: { token_id: 'own:account' }
		});
	});

	test('a token id off the pattern fails with a regex issue on `token_id`', () => {
		for (const token_id of ['tok_short', 'xyz_xxxxxxxxxxxx', 'tok_xxxxxxxxxxx!', '']) {
			const result = parse(AccountTokenRevokeInput, { token_id });
			assert.ok(!result.ok, token_id);
			assert.strictEqual(result.issues.length, 1);
			assert.strictEqual(result.issues[0]!.kind, 'regex');
			assert.deepStrictEqual(result.issues[0]!.path, ['token_id']);
		}
		const valid = parse(AccountTokenRevokeInput, { token_id: 'tok_aZ09_-aZ09_-' });
		assert.ok(valid.ok);
	});

	test('the input refuses an unknown key, the output a missing or wrong field', () => {
		const extra = parse(AccountTokenRevokeInput, { token_id: 'tok_xxxxxxxxxxxx', extra: 1 });
		assert.ok(!extra.ok);
		assert.strictEqual(extra.issues[0]!.kind, 'unknown_key');
		assert.ok(parse(AccountTokenRevokeOutput, { ok: true, revoked: false }).ok);
		assert.ok(!parse(AccountTokenRevokeOutput, { ok: false, revoked: false }).ok);
		assert.ok(!parse(AccountTokenRevokeOutput, { ok: true }).ok);
		assert.ok(!parse(AccountTokenRevokeOutput, { ok: true, revoked: true, extra: 1 }).ok);
	});
});
