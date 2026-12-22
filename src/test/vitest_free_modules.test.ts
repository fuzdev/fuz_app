/**
 * Import-graph gate: the modules a spawned process loads stay free of
 * `vitest`.
 *
 * The TS spine binary runs outside vitest, so a value import of `vitest`
 * anywhere in its static graph throws when it starts, and so does a consumer's
 * own test binary built on the same modules (fuz_forge's server build imports
 * `testing/app_server.ts`). Nothing in a vitest run notices, since vitest is
 * loaded there. `VITEST_FREE` names the roots that must stay free — the spine
 * binary's entries and the shared modules a test binary mounts — and this
 * walks each one's graph. Every entry must exist, so a renamed or deleted
 * module fails here rather than leaving a stale name that checks nothing.
 *
 * Same walk as `hono_free_modules.test.ts`, over `import_graph.ts`: a relative
 * or `#lib/` specifier that resolves to no file fails it.
 *
 * @module
 */

import { test, assert, describe } from 'vitest';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { LIB_DIR, walk_value_imports } from './import_graph.ts';

/** Absolute path to `src`. */
const SRC_DIR = dirname(LIB_DIR);

/** Modules whose static graph must not reach vitest, relative to `src`. */
const VITEST_FREE: ReadonlySet<string> = new Set([
	// the TS spine binary's entries
	'test/cross_backend/testing_spine_server_node.ts',
	'test/cross_backend/testing_spine_server_bun.ts',
	// the shared modules a test binary mounts
	'lib/testing/app_server.ts',
	'lib/testing/db.ts',
	'lib/testing/db_invariant_queries.ts',
	'lib/testing/cross_backend/testing_reset_actions.ts'
]);

const VITEST_SPECIFIER = /^(?:vitest(?:\/|$)|@vitest\/)/;

describe('the modules a spawned process loads reach no vitest value import', () => {
	for (const module of VITEST_FREE) {
		test(module, () => {
			const file = join(SRC_DIR, module);
			// a stale entry would check nothing
			assert.ok(existsSync(file), `${module} is listed but missing`);
			const { chains, unresolved } = walk_value_imports(file, VITEST_SPECIFIER, SRC_DIR);
			assert.deepStrictEqual(unresolved, [], 'unresolved in-repo imports');
			assert.deepStrictEqual(chains, []);
		});
	}
});
