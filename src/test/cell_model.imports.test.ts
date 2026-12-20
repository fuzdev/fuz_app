/**
 * Import-graph gate: the cell rules' expectation side imports nothing from
 * `src/lib/`.
 *
 * The model (`cell_model.ts`), the pair domain (`cell_pairs.ts`) and the
 * stated role-scope cases (`cell_role_scope_cases.ts`) are what the shipped
 * forms are held to, so they must share no code with them: an expectation
 * computed by the code under test agrees with it by construction. This walks
 * each module's imports, type imports included, through the in-repo modules
 * it reaches, and fails on a `#lib/` specifier, a relative one resolving under
 * `src/lib/`, or the package's own name. Every root must exist, so a renamed
 * module fails here rather than leaving a name that checks nothing.
 *
 * @module
 */

import { test, assert } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, resolve } from 'node:path';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = join(TEST_DIR, '..');
const LIB_DIR = join(SRC_DIR, 'lib');

/** The modules the forms are held to, relative to `src/test/`. */
const EXPECTATION_ROOTS: ReadonlyArray<string> = [
	'cell_model.ts',
	'cell_pairs.ts',
	'cell_role_scope_cases.ts'
];

/**
 * An `import` / `export … from` statement, `import type` included; group 1 is
 * the specifier. Static imports only: a dynamic `import()` isn't caught.
 */
const IMPORT = /^\s*(?:import|export)\s+(?:type\s+)?(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]/gm;

const OWN_PACKAGE = /^@fuzdev\/fuz_app(?:\/|$)/;

/** Every path from `root` to a `src/lib/` import, as `a.ts → b.ts → specifier`. */
const walk_lib_imports = (root: string): Array<string> => {
	const found: Array<string> = [];
	const seen: Set<string> = new Set();
	const visit = (file: string, chain: ReadonlyArray<string>): void => {
		if (seen.has(file)) return;
		seen.add(file);
		const here = [...chain, relative(SRC_DIR, file)];
		for (const match of readFileSync(file, 'utf8').matchAll(IMPORT)) {
			const specifier = match[1]!;
			const local = specifier.startsWith('.') ? resolve(dirname(file), specifier) : null;
			const into_lib =
				specifier.startsWith('#lib/') ||
				OWN_PACKAGE.test(specifier) ||
				(local !== null && !relative(LIB_DIR, local).startsWith('..'));
			if (into_lib) {
				found.push([...here, specifier].join(' → '));
			} else if (local !== null && local.endsWith('.ts')) {
				assert.ok(existsSync(local), `${relative(SRC_DIR, file)} imports a missing ${specifier}`);
				visit(local, here);
			}
		}
	};
	visit(join(TEST_DIR, root), []);
	return found;
};

test('the model, the pair domain and the stated cases import nothing from src/lib/', () => {
	for (const root of EXPECTATION_ROOTS) {
		assert.ok(existsSync(join(TEST_DIR, root)), `no module ${root}`);
		assert.deepEqual(walk_lib_imports(root), [], `${root} reaches src/lib/`);
	}
});
