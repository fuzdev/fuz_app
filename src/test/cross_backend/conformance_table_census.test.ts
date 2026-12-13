/**
 * Every JSON table beside the cross-backend modules is twinned with a Rust
 * copy (`TWIN_TABLES`, compared byte for byte by
 * `conformance_table_copies.cross.test.ts` against the Rust checkout) or names
 * why it needs none — so a new table can't go uncompared. Reads only this
 * checkout, so it runs in the default `gro test` rather than beside the byte
 * compare.
 *
 * @module
 */

import { readdirSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test, assert } from 'vitest';

import { TWIN_TABLES } from './conformance_twin_tables.ts';

/** Where the cross-backend modules and their JSON tables live. */
const CROSS_BACKEND_LIB_URL = new URL('../../lib/testing/cross_backend/', import.meta.url);

/**
 * The JSON files beside the cross-backend modules with no Rust copy, each
 * with the reason it needs none.
 */
const UNTWINNED_JSON: ReadonlyMap<string, string> = new Map([
	[
		'origin_conformance.json',
		'the Rust spine is held to it over the wire (`describe_origin_conformance_cross_tests`), not by a copy'
	],
	[
		'expected_schema.json',
		'the stub reads this same file at runtime (`RUST_SPINE_STUB_EXPECTED_SCHEMA_PATH_ENV`), so there is no copy'
	]
]);

describe('conformance table census', () => {
	test('every JSON table beside the cross-backend modules is twinned or exempt', () => {
		const twinned = new Set(TWIN_TABLES.map(({ ts_url }) => basename(fileURLToPath(ts_url))));
		const json_files = readdirSync(CROSS_BACKEND_LIB_URL).filter((f) => f.endsWith('.json'));
		assert.ok(json_files.length > 0, 'no JSON files found beside the cross-backend modules');
		for (const file of json_files) {
			assert.ok(
				twinned.has(file) || UNTWINNED_JSON.has(file),
				`${file} is neither in TWIN_TABLES nor in UNTWINNED_JSON with a reason`
			);
		}
		for (const file of UNTWINNED_JSON.keys()) {
			assert.ok(json_files.includes(file), `UNTWINNED_JSON names ${file}, which no longer exists`);
			assert.ok(!twinned.has(file), `${file} is both twinned and exempt`);
		}
	});
});
