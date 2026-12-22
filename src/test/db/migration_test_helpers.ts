/**
 * Migrations and `schema_version` rows for the migration runner and status tests.
 *
 * @module
 */

import type { Db } from '#lib/db/db.ts';
import type { Migration } from '#lib/db/migrate.ts';

/** A migration of `name`, a no-op unless given `sql`. */
export const named = (name: string, sql = 'SELECT 1'): Migration => ({ name, sql });

/** Record a migration as applied, without running it. */
export const seed_applied_row = async (
	db: Db,
	namespace: string,
	name: string,
	sequence: number
): Promise<void> => {
	await db.query(`INSERT INTO schema_version (namespace, name, sequence) VALUES ($1, $2, $3)`, [
		namespace,
		name,
		sequence
	]);
};
