/**
 * Tests for scope_kind_schema.ts — open registry of scope-kind names.
 *
 * @module
 */

import { describe, assert, test } from 'vitest';
import { is } from '@fuzdev/fuz_schema/schema.ts';

import {
	create_scope_kind_registry,
	ScopeKindName,
	type ScopeKindMeta
} from '#lib/auth/scope_kind_schema.ts';
import { NAME_LENGTH_MAX } from '#lib/auth/name_schema.ts';
import { scope_exists_any, test_scope_kind } from './scope_kind_test_helpers.ts';

describe('ScopeKindName regex', () => {
	test('accepts valid lowercase names', () => {
		assert.ok(is(ScopeKindName, 'classroom'));
		assert.ok(is(ScopeKindName, 'a'));
		assert.ok(is(ScopeKindName, 'ab'));
		assert.ok(is(ScopeKindName, 'multi_word_kind'));
		assert.ok(is(ScopeKindName, 'a_b_c'));
	});

	test('rejects empty / leading / trailing / non-lowercase', () => {
		assert.ok(!is(ScopeKindName, ''));
		assert.ok(!is(ScopeKindName, 'Classroom'));
		assert.ok(!is(ScopeKindName, 'CLASSROOM'));
		assert.ok(!is(ScopeKindName, 'GLOBAL')); // index-side token
		assert.ok(!is(ScopeKindName, '_leading'));
		assert.ok(!is(ScopeKindName, 'trailing_'));
		assert.ok(!is(ScopeKindName, 'has-dash'));
		assert.ok(!is(ScopeKindName, 'has.dot'));
		assert.ok(!is(ScopeKindName, 'has space'));
		assert.ok(!is(ScopeKindName, '123digit'));
	});

	test('rejects runs of underscores', () => {
		assert.ok(!is(ScopeKindName, 'class__room'));
		assert.ok(!is(ScopeKindName, 'class___room'));
		assert.ok(!is(ScopeKindName, 'a_b__c'));
		assert.ok(!is(ScopeKindName, '__ab'));
		assert.ok(!is(ScopeKindName, 'ab__'));
		assert.ok(!is(ScopeKindName, '__'));
	});

	test('accepts a name at the length cap and rejects one past it', () => {
		assert.ok(is(ScopeKindName, 'a'.repeat(NAME_LENGTH_MAX)));
		assert.ok(!is(ScopeKindName, 'a'.repeat(NAME_LENGTH_MAX + 1)));
		// underscores count toward the length like any other character
		const with_underscores = `${'a_'.repeat(NAME_LENGTH_MAX / 2 - 1)}aa`;
		assert.strictEqual(with_underscores.length, NAME_LENGTH_MAX);
		assert.ok(is(ScopeKindName, with_underscores));
		assert.ok(!is(ScopeKindName, `${with_underscores}a`));
		// at the cap with a run of underscores is off the grammar
		const with_run = `a${'_'.repeat(NAME_LENGTH_MAX - 2)}a`;
		assert.strictEqual(with_run.length, NAME_LENGTH_MAX);
		assert.ok(!is(ScopeKindName, with_run));
	});
});

describe('create_scope_kind_registry', () => {
	test('builds the registry from consumer kinds', () => {
		const { scope_kinds } = create_scope_kind_registry({
			classroom: { description: 'A classroom.', exists: scope_exists_any },
			tenant: test_scope_kind
		});
		assert.ok(scope_kinds.has('classroom'));
		assert.ok(scope_kinds.has('tenant'));
		assert.ok(!scope_kinds.has('unknown'));
		assert.strictEqual(scope_kinds.size, 2);
		assert.strictEqual(scope_kinds.get('classroom')!.description, 'A classroom.');
		assert.strictEqual(scope_kinds.get('tenant')!.description, undefined);
	});

	test('a kind with no exists resolver throws at construction', () => {
		assert.throws(
			() => create_scope_kind_registry({ classroom: {} as ScopeKindMeta }),
			/no exists resolver/
		);
	});

	test('an empty registry holds no kind', () => {
		const { scope_kinds } = create_scope_kind_registry({});
		assert.strictEqual(scope_kinds.size, 0);
		assert.ok(!scope_kinds.has('classroom'));
		assert.ok(!scope_kinds.has(''));
	});

	test('rejects a scope-kind name past the length cap at construction', () => {
		assert.throws(
			() => create_scope_kind_registry({ ['a'.repeat(NAME_LENGTH_MAX + 1)]: test_scope_kind }),
			/at most/
		);
		create_scope_kind_registry({ ['a'.repeat(NAME_LENGTH_MAX)]: test_scope_kind });
	});

	test('rejects invalid scope-kind names at construction', () => {
		assert.throws(
			() => create_scope_kind_registry({ '': test_scope_kind }),
			/Invalid scope-kind name/
		);
		assert.throws(
			() => create_scope_kind_registry({ Classroom: test_scope_kind }),
			/Invalid scope-kind name/
		);
		assert.throws(
			() => create_scope_kind_registry({ GLOBAL: test_scope_kind }),
			/Invalid scope-kind name/
		);
		assert.throws(
			() => create_scope_kind_registry({ _leading: test_scope_kind }),
			/Invalid scope-kind name/
		);
		assert.throws(
			() => create_scope_kind_registry({ trailing_: test_scope_kind }),
			/Invalid scope-kind name/
		);
		assert.throws(
			() => create_scope_kind_registry({ 'has-dash': test_scope_kind }),
			/Invalid scope-kind name/
		);
		assert.throws(
			() => create_scope_kind_registry({ 'has.dot': test_scope_kind }),
			/Invalid scope-kind name/
		);
		assert.throws(
			() => create_scope_kind_registry({ class__room: test_scope_kind }),
			/Invalid scope-kind name/
		);
		assert.throws(
			() => create_scope_kind_registry({ class___room: test_scope_kind }),
			/Invalid scope-kind name/
		);
		// a run of underscores is off the grammar, not merely unusual: it throws at construction
		assert.throws(
			() => create_scope_kind_registry({ a__b: test_scope_kind }),
			'Invalid scope-kind name "a__b": Scope-kind names must be lowercase letters and underscores (a-z_), no leading, trailing or consecutive underscores'
		);
		assert.ok(create_scope_kind_registry({ a_b_c: test_scope_kind }));
	});
});
