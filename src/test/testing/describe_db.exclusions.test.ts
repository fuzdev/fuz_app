/**
 * What a `describe_db` makes of a suite's `include_db_invariants` as it registers.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';

import type { DbFactory } from '#lib/testing/db.ts';
import { create_describe_db, type DescribeDbOptions } from '#lib/testing/describe_db.ts';
import { probe_registration } from './collection_test_helpers.ts';

const factory: DbFactory = {
	name: 'never opened',
	create: () => Promise.reject(new Error('the factory is skipped')),
	close: async () => {},
	skip: true
};
const describe_db = create_describe_db(factory, ['account']);

const probe = (label: string, include: ReadonlyArray<string>) =>
	probe_registration(label, () =>
		describe_db(label, () => test('never runs', () => {}), {
			include_db_invariants: include as DescribeDbOptions['include_db_invariants']
		})
	);

const once = probe('named once', ['account_without_bootstrap']);
const twice = probe('named twice', ['account_without_bootstrap', 'account_without_bootstrap']);
const inherited = probe('an inherited name', ['toString']);

describe('describe_db include_db_invariants', () => {
	test('a default exclusion registers, named once or twice', () => {
		assert.isNull(once.error);
		assert.isNull(twice.error);
	});

	test('a name every object inherits is not excluded by default', () => {
		assert.strictEqual(
			inherited.error,
			"describe_db an inherited name: include_db_invariants 'toString' is not excluded by default"
		);
	});
});
