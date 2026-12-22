/**
 * Import-graph gate: every `src/lib` module stays free of the optional `hono`
 * peer unless it's listed in `HONO_SIDE`.
 *
 * `hono` and the `@hono/*` adapters are optional peers. A consumer whose
 * backend is a spawned Rust binary installs neither: it imports fuz_app's
 * client, specs, and UI, and runs the cross-process suites against that binary
 * over HTTP. One value import of `hono` anywhere in those modules' static graph
 * makes the consumer's suites or build fail to load
 * (`Could not resolve "hono/utils/ipaddr"`), and nothing in fuz_app's own run
 * notices, since fuz_app installs hono. This walks the graph instead.
 *
 * Every `.ts` and `.svelte` module under `src/lib` is covered by default.
 * `HONO_SIDE` lists the modules that build or drive a Hono app on purpose
 * (the TS server, its route and middleware factories, and the in-process test
 * harnesses), and is itself checked for staleness: each entry must exist and
 * still reach hono.
 *
 * `import_graph.ts` says which imports the walk follows. A relative or `#lib/`
 * specifier that doesn't resolve to a file fails the walk, so a missed module
 * can't silently shrink the graph.
 *
 * @module
 */

import { test, assert, describe } from 'vitest';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { LIB_DIR, MODULE_EXTENSION, walk_value_imports } from './import_graph.ts';

/** `src/lib` modules that reach hono by design, relative to `src/lib`. */
const HONO_SIDE: ReadonlySet<string> = new Set([
	'http/body_limit.ts',
	'http/dev_route_error_check.ts',
	'http/proxy.ts',
	'realtime/sse.ts',
	'server/app_server.ts',
	'testing/adversarial_404.ts',
	'testing/adversarial_headers.ts',
	'testing/adversarial_input.ts',
	'testing/attack_surface.ts',
	'testing/auth_apps.ts',
	'testing/cross_backend/in_process_setup.ts',
	'testing/cross_backend/testing_server_bun.ts',
	'testing/cross_backend/testing_server_node.ts',
	'testing/middleware.ts',
	'testing/rate_limiting.ts',
	'testing/rpc_attack_surface.ts',
	'testing/sse_round_trip.ts',
	'testing/test_app.ts',
	'testing/ws_round_trip.ts'
]);

const HONO_SPECIFIER = /^(?:hono|@hono\/)/;

const walk_hono = (entry: string) => walk_value_imports(entry, HONO_SPECIFIER, LIB_DIR);

const lib_modules = (): Array<string> =>
	readdirSync(LIB_DIR, { recursive: true, encoding: 'utf8' })
		.filter((name) => MODULE_EXTENSION.test(name))
		.sort();

describe('src/lib modules reach no hono value import unless listed in HONO_SIDE', () => {
	for (const module of lib_modules()) {
		if (HONO_SIDE.has(module)) continue;
		test(module, () => {
			const { chains, unresolved } = walk_hono(join(LIB_DIR, module));
			assert.deepStrictEqual(unresolved, [], 'unresolved in-repo imports');
			assert.deepStrictEqual(chains, []);
		});
	}

	test('every HONO_SIDE entry exists and does reach hono', () => {
		// a stale entry would silently exempt a module that could stay hono-free
		for (const module of HONO_SIDE) {
			const file = join(LIB_DIR, module);
			assert.ok(existsSync(file), `${module} is listed but missing`);
			assert.ok(walk_hono(file).chains.length > 0, `${module} no longer needs hono — drop it`);
		}
	});
});
