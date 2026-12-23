/**
 * `assert_columns_match_live` names a table the database lacks.
 *
 * @module
 */

import { test } from 'vitest';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';

import { assert_columns_match_live } from '#lib/testing/describe_db.ts';

import { describe_db } from '../db_fixture.ts';

describe_db('assert_columns_match_live', (get_db) => {
	// `constructor` is also a key every plain object inherits
	for (const table of ['no_such_table', 'constructor']) {
		test(`an absent table is named: ${table}`, async () => {
			await assert_rejects(
				() => assert_columns_match_live(get_db(), table, ['id']),
				new RegExp(`table "${table}" is not in the live public schema`)
			);
		});
	}
});
