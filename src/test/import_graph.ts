/**
 * The static value-import walk behind the import-graph gates.
 *
 * A whole-statement `import type` / `export type` is erased and skipped; any
 * other static import or re-export is followed, `import { type X }` included
 * (its statement survives emit). Dynamic `import()` is lazy and not followed.
 *
 * @module
 */

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, resolve } from 'node:path';

/** Absolute path to `src/lib`, the target of `#lib/` specifiers. */
export const LIB_DIR = join(dirname(fileURLToPath(import.meta.url)), '../lib');

/** A static `import` / `export … from` statement; group 1 is `type `, group 2 the specifier. */
const STATIC_IMPORT = /^\s*(?:import|export)\s+(type\s+)?(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]/gm;

/** Module extensions the walk follows; other in-repo targets (JSON, CSS) are leaves. */
export const MODULE_EXTENSION = /\.(?:ts|svelte)$/;

/** The static, value-carrying imports of `file`. */
const value_imports = (file: string): Array<string> => {
	const specifiers: Array<string> = [];
	for (const match of readFileSync(file, 'utf8').matchAll(STATIC_IMPORT)) {
		if (!match[1]) specifiers.push(match[2]!);
	}
	return specifiers;
};

/** Resolve an in-repo specifier to an absolute path, `null` for a package import. */
const resolve_local = (from: string, specifier: string): string | null => {
	if (specifier.startsWith('.')) return resolve(dirname(from), specifier);
	if (specifier.startsWith('#lib/')) return join(LIB_DIR, specifier.slice('#lib/'.length));
	return null;
};

export interface ImportWalk {
	/** Every matching value import reachable, each as its chain (`a.ts → b.ts → hono/cookie`). */
	chains: Array<string>;
	/** In-repo specifiers that resolve to no file, as `module → specifier`. */
	unresolved: Array<string>;
}

/**
 * Walk the static value-import graph from `entry`, collecting the package
 * imports that match `specifier_pattern`.
 *
 * @param entry - absolute path of the module to start from
 * @param base_dir - what the reported paths are relative to
 */
export const walk_value_imports = (
	entry: string,
	specifier_pattern: RegExp,
	base_dir: string
): ImportWalk => {
	const parent: Map<string, string | null> = new Map([[entry, null]]);
	const chains: Array<string> = [];
	const unresolved: Array<string> = [];
	const chain_to = (file: string): Array<string> => {
		const path: Array<string> = [];
		for (let f: string | null = file; f !== null; f = parent.get(f) ?? null) {
			path.unshift(relative(base_dir, f));
		}
		return path;
	};
	const queue = [entry];
	while (queue.length > 0) {
		const file = queue.shift()!;
		for (const specifier of value_imports(file)) {
			if (specifier_pattern.test(specifier)) {
				chains.push([...chain_to(file), specifier].join(' → '));
				continue;
			}
			const target = resolve_local(file, specifier);
			if (target === null) continue;
			if (!existsSync(target)) {
				unresolved.push(`${relative(base_dir, file)} → ${specifier}`);
				continue;
			}
			if (MODULE_EXTENSION.test(target) && !parent.has(target)) {
				parent.set(target, file);
				queue.push(target);
			}
		}
	}
	return { chains, unresolved };
};
