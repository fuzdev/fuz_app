import './assert_dev_env.ts';

/**
 * The test helper behind a consumer's committed `expected_schema.json`, the column map
 * its `/ready` route checks the live database against (`create_ready_route_spec`). A
 * test on it fails when the file no longer matches what the migrations produce.
 *
 * @module
 */

import { readFileSync, writeFileSync } from 'node:fs';

import type { Db } from '../db/db.ts';
import { query_public_columns, type ExpectedSchema } from '../db/schema_ready.ts';

export interface SyncExpectedSchemaFixtureOptions {
	/** A database the consumer's full migration chain has run on. */
	db: Db;
	/** The committed file, as a `file:` URL or a path. */
	fixture_url: URL | string;
	/**
	 * Whether to overwrite the file with the live column map before reading it. Set it
	 * from an env flag. The two maps then always match, so that run checks nothing.
	 * @default false
	 */
	update?: boolean;
}

export interface SyncExpectedSchemaFixtureResult {
	/** The columns of `db`, the `schema_version` table's included (`query_public_columns`). */
	live: Record<string, Array<string>>;
	/** The file's contents, read after any update. */
	committed: ExpectedSchema;
}

/**
 * Read a migrated database's columns and the committed fixture, for the caller to
 * assert equal:
 *
 * ```ts
 * const {live, committed} = await sync_expected_schema_fixture({
 *   db,
 *   fixture_url: new URL('../../lib/server/expected_schema.json', import.meta.url),
 *   update: process.env.UPDATE_SCHEMA_READY === '1',
 * });
 * assert.deepEqual(live, committed);
 * ```
 *
 * @throws Error when the file doesn't exist and `update` isn't set
 */
export const sync_expected_schema_fixture = async (
	options: SyncExpectedSchemaFixtureOptions
): Promise<SyncExpectedSchemaFixtureResult> => {
	const { db, fixture_url, update } = options;
	const live = await query_public_columns(db);
	if (update) {
		writeFileSync(fixture_url, JSON.stringify(live, null, '\t') + '\n');
	}
	const committed = JSON.parse(readFileSync(fixture_url, 'utf8')) as ExpectedSchema;
	return { live, committed };
};
