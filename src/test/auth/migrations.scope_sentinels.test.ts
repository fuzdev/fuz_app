/**
 * The global-scope sentinels are written twice: as constants, which the
 * `ON CONFLICT` targets of the grant and offer queries interpolate, and as
 * literals in the frozen text of the partial unique indexes those targets must
 * match. This holds the two equal.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';

import { AUTH_MIGRATION_NS } from '#lib/auth/migrations.ts';
import {
	ROLE_GRANT_OFFER_SCOPE_KIND_GLOBAL_TOKEN,
	ROLE_GRANT_OFFER_SCOPE_SENTINEL_UUID
} from '#lib/auth/role_grant_offer_sql.ts';
import { split_sql_statements } from '#lib/db/sql_statements.ts';

const statements = AUTH_MIGRATION_NS.migrations.flatMap((m) => split_sql_statements(m.sql));

describe('the scope sentinels', () => {
	test.each(['role_grant_offer_pending_unique', 'role_grant_actor_role_scope_active_unique'])(
		'%s indexes a null scope as the constants the queries name',
		(index) => {
			const created = statements.filter((s) =>
				s.includes(`CREATE UNIQUE INDEX IF NOT EXISTS ${index}\n`)
			);
			assert.strictEqual(created.length, 1);
			assert.deepStrictEqual(
				[...created[0]!.matchAll(/COALESCE\((\w+), '([^']*)'/g)].map((m) => [m[1], m[2]]),
				[
					['scope_kind', ROLE_GRANT_OFFER_SCOPE_KIND_GLOBAL_TOKEN],
					['scope_id', ROLE_GRANT_OFFER_SCOPE_SENTINEL_UUID]
				]
			);
		}
	);

	test('no other statement indexes a null scope as a value', () => {
		assert.strictEqual(statements.filter((s) => s.includes('COALESCE(scope_')).length, 2);
	});
});
