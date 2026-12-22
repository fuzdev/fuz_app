/**
 * Source census: every REST route in `src/lib` that mints a credential or
 * isn't a `GET` declares a `rate_limit`, or is exempted here with its reason.
 * The RPC methods have a census of their own
 * (`testing/cross_backend/rate_limit_census.ts`), and
 * `assert_sensitive_routes_rate_limited` holds a consumer's routes by path.
 *
 * It reads the declaration, not whether the handler enforces it, which each
 * route's own tests show, and a parenthesis in a string cuts its reading of a
 * route short. A `GET` that takes anonymous callers is out of scope.
 *
 * @module
 */

import { test, assert } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const LIB_DIR = fileURLToPath(new URL('../../lib', import.meta.url));

/** Routes with no rate class, by `METHOD path` as declared, each with why. */
const EXEMPTIONS: Record<string, string> = {
	"POST '/logout'": 'takes a live session and ends it, so each call needs a new login',
	"DELETE '/tables/:name/rows/:id'": "the keeper's, by the daemon token alone",
	'POST endpoint_path': 'the RPC endpoint, whose dispatcher charges each method its own class'
};

interface DeclaredRoute {
	key: string;
	needs_class: boolean;
	has_class: boolean;
}

/** The argument text of the call whose opening parenthesis is at `open`. */
const call_argument = (source: string, open: number): string => {
	let depth = 0;
	for (let i = open; i < source.length; i++) {
		if (source[i] === '(') depth++;
		else if (source[i] === ')' && --depth === 0) return source.slice(open + 1, i);
	}
	throw new Error('unbalanced call');
};

const declared_routes = (source_text: string): Array<DeclaredRoute> => {
	// comments hold unbalanced parentheses and examples
	const source = source_text.replace(/\/\*[\s\S]*?\*\/|(?<![:'"`])\/\/.*$/gm, '');
	const routes = Array.from(source.matchAll(/\bdefine_route(?:_shape)?\(/g), (match) => {
		const text = call_argument(source, match.index + match[0].length - 1);
		const method = /\bmethod: '([A-Z]+)'/.exec(text)?.[1];
		const path = /\bpath: ([^,}\s]+)/.exec(text)?.[1];
		assert.ok(method && path, `a route whose method or path this can't read:\n${text}`);
		return {
			key: `${method} ${path}`,
			needs_class: method !== 'GET' || /\bmints_credential: true/.test(text),
			has_class: /\brate_limit: (?!null)/.test(text)
		};
	});
	// a spec written as a bare object would pass unseen
	const written = source.match(/\bmethod: '[A-Z]+',\s*path: /g)?.length ?? 0;
	assert.strictEqual(written, routes.length, 'every route is declared through define_route');
	return routes;
};

const lib_routes = (): Array<DeclaredRoute> =>
	readdirSync(LIB_DIR, { recursive: true, encoding: 'utf-8' })
		.filter((path) => path.endsWith('.ts') && !path.startsWith('testing/'))
		.sort()
		.map((path) => ({ path, source: readFileSync(join(LIB_DIR, path), 'utf-8') }))
		// where the helpers themselves are defined
		.filter(({ path }) => path !== 'http/route_spec.ts')
		.flatMap(({ source }) => declared_routes(source));

const unclassed = (routes: Array<DeclaredRoute>): Array<string> =>
	routes.filter((r) => r.needs_class && !r.has_class).map((r) => r.key);

test('every route that mints a credential or writes declares a rate class, or says why not', () => {
	const routes = lib_routes();
	// the walk sees the routes the rule is about
	for (const key of ["POST '/login'", "POST '/password'", "POST '/signup'"]) {
		assert.ok(
			routes.some((r) => r.key === key && r.needs_class && r.has_class),
			key
		);
	}
	// both ways: an exemption nothing needs is stale
	assert.deepStrictEqual(unclassed(routes).sort(), Object.keys(EXEMPTIONS).sort());
});

test('the census sees what it is for', () => {
	const route = (fields: string): Array<string> =>
		unclassed(declared_routes(`define_route({ method: 'POST', path: '/x', ${fields} })`));
	assert.deepStrictEqual(route('mints_credential: true'), ["POST '/x'"]);
	assert.deepStrictEqual(route('rate_limit: null'), ["POST '/x'"]);
	assert.deepStrictEqual(route("rate_limit: 'ip'"), []);
	assert.deepStrictEqual(route("handler: () => f(g()), rate_limit: 'ip'"), []);
	assert.deepStrictEqual(
		unclassed(
			declared_routes("define_route({ method: 'GET', path: '/x', mints_credential: true })")
		),
		["GET '/x'"]
	);
	assert.deepStrictEqual(
		unclassed(declared_routes("define_route({ method: 'GET', path: '/x' })")),
		[]
	);
	assert.throws(() => declared_routes("const spec = { method: 'POST', path: '/x' };"));
});
