/**
 * Every hand-written JSON table beside the cross-backend modules or under
 * `src/test/` is twinned with a Rust copy (`TWIN_TABLES`, compared byte for
 * byte by `conformance_table_copies.cross.test.ts` against the Rust checkout)
 * or names why it needs none — so a new table, a test-only one included,
 * can't go uncompared. Reads only this checkout, so it runs in the default
 * `gro test` rather than beside the byte compare.
 *
 * @module
 */

import { readdirSync } from 'node:fs';
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test, assert } from 'vitest';

import { TWIN_TABLES } from './conformance_twin_tables.ts';

/** The `src/` directory, which every path below is relative to. */
const SRC_DIR = fileURLToPath(new URL('../../', import.meta.url));

/** The directories scanned, each with its subdirectories. */
const SCANNED_DIRS: ReadonlyArray<string> = ['lib/testing/cross_backend', 'test'];

/**
 * The JSON files scanned with no Rust copy, each with the reason it needs
 * none. A key ending in `/` exempts a directory and everything under it.
 */
const UNTWINNED_JSON: ReadonlyMap<string, string> = new Map([
	[
		'lib/testing/cross_backend/origin_conformance.json',
		'the Rust spine is held to it over the wire (`describe_origin_conformance_cross_tests`), not by a copy'
	],
	[
		'lib/testing/cross_backend/expected_schema.json',
		'the stub reads this same file at runtime (`RUST_SPINE_STUB_EXPECTED_SCHEMA_PATH_ENV`), so there is no copy'
	],
	[
		'test/db/expected_auth_schema.json',
		"the column map of this checkout's own auth bootstrap (`schema_ready.db.test.ts`, regenerated with `UPDATE_SCHEMA_READY=1`), no table the Rust spine reads"
	],
	[
		'test/auth/cell_faults.expected.json',
		'the cell fault run records what kills each TS fault in this checkout (`npm run test:faults -- --cross --write`), no table the Rust spine reads'
	],
	[
		'test/fixtures/surface/',
		"surface entries captured from this checkout's own schemas, compared by the tests that read them, no table the Rust spine reads"
	]
]);

/** Every `.json` file under `dir` (relative to `src/`), as `src/`-relative paths. */
const list_json = (dir: string): Array<string> =>
	readdirSync(SRC_DIR + dir, { recursive: true, encoding: 'utf8' })
		.filter((f) => f.endsWith('.json'))
		.map((f) => `${dir}/${f}`);

const is_exempt = (file: string): boolean => {
	for (const key of UNTWINNED_JSON.keys()) {
		if (key.endsWith('/') ? file.startsWith(key) : file === key) return true;
	}
	return false;
};

describe('conformance table census', () => {
	test('every scanned JSON table is twinned or exempt', () => {
		const twinned = new Set(
			TWIN_TABLES.map(({ ts_url }) => relative(SRC_DIR, fileURLToPath(ts_url)))
		);
		const json_files = SCANNED_DIRS.flatMap(list_json);
		for (const dir of SCANNED_DIRS) {
			assert.ok(
				json_files.some((f) => f.startsWith(`${dir}/`)),
				`no JSON files found under src/${dir}`
			);
		}
		for (const file of json_files) {
			assert.ok(
				twinned.has(file) || is_exempt(file),
				`src/${file} is neither in TWIN_TABLES nor in UNTWINNED_JSON with a reason`
			);
		}
		for (const key of UNTWINNED_JSON.keys()) {
			assert.ok(
				json_files.some((f) => (key.endsWith('/') ? f.startsWith(key) : f === key)),
				`UNTWINNED_JSON names src/${key}, which no longer holds a JSON file`
			);
		}
		for (const file of twinned) {
			assert.ok(!is_exempt(file), `src/${file} is both twinned and exempt`);
		}
	});
});
