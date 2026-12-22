/**
 * Every hand-written JSON table beside the cross-backend modules or under
 * `src/test/`, and every `.sql` file under `src/lib/` or `src/test/` (each migration's among
 * them), is twinned with a Rust copy (`TWIN_TABLES`, compared byte for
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

/** What is scanned: an extension under a directory and its subdirectories. */
const SCANS: ReadonlyArray<{ dir: string; extension: string }> = [
	{ dir: 'lib/testing/cross_backend', extension: '.json' },
	{ dir: 'test', extension: '.json' },
	{ dir: 'lib', extension: '.sql' },
	{ dir: 'test', extension: '.sql' }
];

/**
 * The files scanned with no Rust copy, each with the reason it needs
 * none. A key ending in `/` exempts a directory and everything under it.
 */
const UNTWINNED: ReadonlyMap<string, string> = new Map([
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

/** Every file with `extension` under `dir` (relative to `src/`), as `src/`-relative paths. */
const list_files = ({ dir, extension }: { dir: string; extension: string }): Array<string> =>
	readdirSync(SRC_DIR + dir, { recursive: true, encoding: 'utf8' })
		.filter((f) => f.endsWith(extension))
		.map((f) => `${dir}/${f}`);

const is_exempt = (file: string): boolean => {
	for (const key of UNTWINNED.keys()) {
		if (key.endsWith('/') ? file.startsWith(key) : file === key) return true;
	}
	return false;
};

describe('conformance table census', () => {
	test('every scanned file is twinned or exempt', () => {
		const twinned = new Set(
			TWIN_TABLES.map(({ ts_url }) => relative(SRC_DIR, fileURLToPath(ts_url)))
		);
		const files = SCANS.flatMap((scan) => {
			const found = list_files(scan);
			assert.isNotEmpty(found, `no ${scan.extension} files found under src/${scan.dir}`);
			return found;
		});
		for (const file of files) {
			assert.ok(
				twinned.has(file) || is_exempt(file),
				`src/${file} is neither in TWIN_TABLES nor in UNTWINNED with a reason`
			);
		}
		for (const key of UNTWINNED.keys()) {
			assert.ok(
				files.some((f) => (key.endsWith('/') ? f.startsWith(key) : f === key)),
				`UNTWINNED names src/${key}, which no longer holds a scanned file`
			);
		}
		for (const file of twinned) {
			assert.include(files, file, `src/${file} is in TWIN_TABLES but was not scanned`);
			assert.ok(!is_exempt(file), `src/${file} is both twinned and exempt`);
		}
	});
});
