/**
 * Text gate: what depends on PostgreSQL under `src/test/` carries the
 * `postgres-only` tag, and what skips itself on pglet the `pglet-gap` tag
 * (`db_tags.ts`).
 *
 * `npm run test:cross`'s `db_postgres` step runs the `db` project with
 * `--tags-filter 'driver:pg || postgres-only'`, so a PostgreSQL-dependent suite
 * left untagged would be skipped there and never run on PostgreSQL at all.
 * A test that skips itself at runtime on pglet runs on fewer legs than its
 * siblings, so a run comparing legs (pglet's exit-proof bench) drops it by its
 * `pglet-gap` tag. Four rules, each over code with comments stripped:
 *
 * - **Files.** A `*.db.test.ts` file depends on PostgreSQL when it names the pg
 *   factory or pool builders or the test-database helpers, imports `pg`, or
 *   reads `FUZ_TEST_POSTGRES_URL`. It carries the tag when it builds its suites
 *   with `describe_pg` or `create_describe_postgres_only`, passes `POSTGRES_ONLY_TAG` as a test
 *   or suite option, or declares the tag for the whole module with vitest's
 *   module-tag comment (a line comment or a doc-comment line).
 * - **Call sites.** In such a file without the module tag, every `skipIf` /
 *   `runIf` whose condition names a postgres or url identifier passes
 *   `tags: [POSTGRES_ONLY_TAG]` in the same call, so a gated test beside a
 *   tagged one is not left out.
 * - **Helpers.** A module under `src/test/` that is not a test file may reach
 *   PostgreSQL only from `HELPER_ALLOWLIST`: a new helper that does would hand
 *   untagged tests a database the tag filter can't see.
 * - **Runtime pglet skips.** In a `*.db.test.ts` file, a runtime skip
 *   (`ctx.skip(…)`, any context name) whose test reads a pglet check before it
 *   — the test containing the skip (`test(` / `it(`, modifiers included), from
 *   past its name up to the skip, names `pglet` — passes
 *   `tags: [PGLET_GAP_TAG]` in that test's options. A runtime skip no test
 *   contains (a hook, a module helper) in a file with a pglet check is refused
 *   too, since no test's options can carry the tag for it.
 *
 * The four-driver fixture's own `pg` leg is tagged `driver:pg` by
 * `create_db_fixture.ts`, not here.
 *
 * @module
 */

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assert, test } from 'vitest';

import { PGLET_GAP_TAG, POSTGRES_ONLY_TAG } from './db_tags.ts';

/** Absolute path to `src/test`. */
const TEST_DIR = dirname(fileURLToPath(import.meta.url));

/** What makes code depend on PostgreSQL, read with comments stripped. */
const POSTGRES_DEPENDENCE =
	/\b(?:pg_factory|create_pg_factory|create_pg_pool|create_pg_db|create_test_postgres_database|drop_test_postgres_database|FUZ_TEST_POSTGRES_URL\w*)\b|\bfrom\s+['"]pg['"]/;

/**
 * The name of vitest's module-tag comment, joined from parts so this file's own
 * text never declares a tag — vitest reads the comment anywhere in a test file.
 */
const MODULE_TAG_NAME = ['@module', 'tag'].join('-');

/**
 * vitest's module-tag comment for `postgres-only`, in either form vitest reads
 * (`//` or a doc-comment `*` line).
 */
const MODULE_TAG = new RegExp(
	`(?://|\\*)\\s*${MODULE_TAG_NAME}\\s+${POSTGRES_ONLY_TAG}(?![\\w\\-/])`
);

/** The in-code markers: the fixture's suite or its builder called, or the tag constant as an option. */
const TAG_IN_CODE =
	/\b(?:describe_pg|create_describe_postgres_only)\s*\(|\btags:\s*\[[^\]]*\bPOSTGRES_ONLY_TAG\b/;

/** The tag constant as a call's option. */
const TAG_OPTION = /\btags:\s*\[[^\]]*\bPOSTGRES_ONLY_TAG\b/;

/** A `skipIf(` / `runIf(` call. */
const CONDITIONAL_CALL = /\b(?:skipIf|runIf)\s*\(/g;

/** A condition naming PostgreSQL or a url. */
const POSTGRES_CONDITION = /postgres|url/i;

/**
 * The non-test modules under `src/test/` that may reach PostgreSQL, relative
 * to it: the fixture, its pglet-server leg (node-postgres over a pglet server),
 * the tag names, the cross-backend harness (whose projects pick their own
 * databases) and the cell fault run (which clears the driver variables). Each
 * entry must still reach PostgreSQL, so a stale one fails.
 */
const HELPER_ALLOWLIST = [
	'create_db_fixture.ts',
	'db_pglet_server_factory.ts',
	'db_tags.ts',
	/^cross_backend\//,
	'auth/cell_faults_run.ts'
];

/** Block comments, and line comments outside a string (a `//` after a quote is kept). */
const strip_comments = (text: string): string =>
	text
		.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ''))
		.replace(/^([^'"`\n]*?)\/\/.*$/gm, '$1');

interface SourceFile {
	path: string;
	text: string;
}

const read_files = (filter: (path: string) => boolean): Array<SourceFile> =>
	readdirSync(TEST_DIR, { recursive: true, encoding: 'utf8' })
		.filter(filter)
		.sort()
		.map((path) => ({ path, text: readFileSync(join(TEST_DIR, path), 'utf8') }));

/** The PostgreSQL-dependent files that carry no `postgres-only` tag. */
const untagged_postgres_files = (files: Array<SourceFile>): Array<string> =>
	files
		.filter(({ text }) => {
			const code = strip_comments(text);
			return POSTGRES_DEPENDENCE.test(code) && !TAG_IN_CODE.test(code) && !MODULE_TAG.test(text);
		})
		.map(({ path }) => path);

/** The index just past the parenthesis closing the one before `open`. */
const skip_parens = (code: string, open: number): number => {
	let depth = 1;
	let i = open;
	while (i < code.length && depth > 0) {
		const char = code[i++];
		if (char === '(') depth++;
		else if (char === ')') depth--;
	}
	return i;
};

/**
 * The `skipIf` / `runIf` calls on a postgres or url condition that don't pass
 * the tag, as `path:line`, in the PostgreSQL-dependent files without the module
 * tag. The options are read from the gated call's own arguments, up to its
 * function (`=>` or `function`) or its closing parenthesis.
 */
const untagged_postgres_gates = (files: Array<SourceFile>): Array<string> => {
	const out: Array<string> = [];
	for (const { path, text } of files) {
		if (MODULE_TAG.test(text)) continue;
		const code = strip_comments(text);
		if (!POSTGRES_DEPENDENCE.test(code)) continue;
		for (const m of code.matchAll(CONDITIONAL_CALL)) {
			const condition_start = m.index + m[0].length;
			const condition_end = skip_parens(code, condition_start);
			if (!POSTGRES_CONDITION.test(code.slice(condition_start, condition_end - 1))) continue;
			const rest = code.slice(condition_end);
			const call_end = /^\s*\(/.test(rest) ? skip_parens(rest, rest.indexOf('(') + 1) : rest.length;
			const body = rest.search(/=>|\bfunction\b/);
			if (TAG_OPTION.test(rest.slice(0, Math.min(call_end, body === -1 ? rest.length : body))))
				continue;
			out.push(`${path}:${code.slice(0, m.index).split('\n').length}`);
		}
	}
	return out;
};

/** A runtime skip through a test's context; group 1 names the receiver. */
const RUNTIME_SKIP = /\b(\w+)\.skip\s*\(/g;

/** The receivers of a `.skip(` that is a declaration, not a runtime skip. */
const DECLARED_SKIP_RECEIVERS = new Set(['describe', 'test', 'it', 'suite']);

/**
 * A test's opening; group 1 holds its modifiers (`.skipIf`, `.each`, …). The
 * lookbehind drops a method call (a regex's `.test(`), and no space before the
 * parenthesis keeps prose in a string from matching.
 */
const TEST_OPENING = /(?<![.\w$])(?:test|it)((?:\.\w+)*)\(/g;

/** Modifiers that take their own argument list before the test's. */
const MODIFIER_CALL = /\.(?:skipIf|runIf|each|for)\b/;

/** A pglet check in a test's text. */
const PGLET_CHECK = /pglet/i;

/** The pglet-gap tag as a test's option. */
const PGLET_GAP_OPTION = /\btags:\s*\[[^\]]*\bPGLET_GAP_TAG\b/;

/** The index just past the string literal starting at or after `from`, or `from` when none starts there. */
const skip_string = (code: string, from: number): number => {
	const start = code.slice(from).search(/\S/);
	if (start === -1) return from;
	const open = from + start;
	const quote = code[open];
	if (quote !== "'" && quote !== '"' && quote !== '`') return from;
	let i = open + 1;
	while (i < code.length && code[i] !== quote) i += code[i] === '\\' ? 2 : 1;
	return i + 1;
};

/**
 * The runtime skips on a pglet check whose test doesn't pass the `pglet-gap`
 * tag, as `path:line` of the skip. A skip belongs to the innermost test opening
 * whose argument list contains it; the pglet mention is looked for from past
 * the test's name up to the skip, and the options from the test's arguments up
 * to its function (`=>` or `function`). A skip no test contains, in a file
 * with a pglet check, is reported as `path:line (outside any test)`.
 */
const untagged_pglet_skips = (files: Array<SourceFile>): Array<string> => {
	const out: Array<string> = [];
	for (const { path, text } of files) {
		const code = strip_comments(text);
		const openings = Array.from(code.matchAll(TEST_OPENING), (m) => {
			let args = m.index + m[0].length;
			if (MODIFIER_CALL.test(m[1] ?? '')) {
				const after = skip_parens(code, args);
				args = code[after] === '(' ? after + 1 : after;
			}
			return { start: m.index, args, end: skip_parens(code, args) };
		});
		const file_checks_pglet = PGLET_CHECK.test(code);
		for (const m of code.matchAll(RUNTIME_SKIP)) {
			if (DECLARED_SKIP_RECEIVERS.has(m[1]!)) continue;
			const line = code.slice(0, m.index).split('\n').length;
			const opening = openings.findLast((o) => o.start < m.index && m.index < o.end);
			if (!opening) {
				if (file_checks_pglet) out.push(`${path}:${line} (outside any test)`);
				continue;
			}
			if (!PGLET_CHECK.test(code.slice(skip_string(code, opening.args), m.index))) continue;
			const rest = code.slice(opening.args);
			const body = rest.search(/=>|\bfunction\b/);
			if (PGLET_GAP_OPTION.test(body === -1 ? rest : rest.slice(0, body))) continue;
			out.push(`${path}:${line}`);
		}
	}
	return out;
};

/** The non-test modules outside `HELPER_ALLOWLIST` that reach PostgreSQL. */
const postgres_helpers_off_allowlist = (files: Array<SourceFile>): Array<string> =>
	files
		.filter(
			({ path }) =>
				!HELPER_ALLOWLIST.some((entry) =>
					typeof entry === 'string' ? entry === path : entry.test(path)
				)
		)
		.filter(({ text }) => POSTGRES_DEPENDENCE.test(strip_comments(text)))
		.map(({ path }) => path);

test('every PostgreSQL-dependent db test file carries the postgres-only tag', () => {
	const files = read_files((path) => path.endsWith('.db.test.ts'));
	assert.isAbove(files.length, 0, 'found no *.db.test.ts files');
	assert.deepEqual(
		untagged_postgres_files(files),
		[],
		`build the suite with describe_pg, pass { tags: [POSTGRES_ONLY_TAG] }, ` +
			`or add a module-tag comment for '${POSTGRES_ONLY_TAG}'`
	);
	assert.deepEqual(
		untagged_postgres_gates(files),
		[],
		`pass { tags: [POSTGRES_ONLY_TAG] } in each skipIf/runIf call gated on PostgreSQL`
	);
	// the gate finds the files it is meant to find
	assert.isAbove(
		files.filter(({ text }) => POSTGRES_DEPENDENCE.test(strip_comments(text))).length,
		0,
		'no PostgreSQL-dependent file found: the dependence pattern has drifted'
	);
});

test('every test that skips itself on pglet carries the pglet-gap tag', () => {
	const files = read_files((path) => path.endsWith('.db.test.ts'));
	assert.deepEqual(
		untagged_pglet_skips(files),
		[],
		`pass { tags: [PGLET_GAP_TAG] } ('${PGLET_GAP_TAG}') in the options of each test that skips itself on pglet`
	);
	// the rule finds the skips it is meant to find: untagged, the tagged tests fail it
	assert.isAbove(
		untagged_pglet_skips(
			files.map(({ path, text }) => ({ path, text: text.replaceAll('PGLET_GAP_TAG', 'UNTAGGED') }))
		).length,
		0,
		'no pglet skip found: the pglet check or the opening pattern has drifted'
	);
});

test('only the allowlisted helpers under src/test reach PostgreSQL', () => {
	const files = read_files((path) => path.endsWith('.ts') && !path.endsWith('.test.ts'));
	assert.deepEqual(
		postgres_helpers_off_allowlist(files),
		[],
		'a test helper reaching PostgreSQL hands untagged tests a database: ' +
			'move it into the fixture, or add it to HELPER_ALLOWLIST with its reason'
	);
	// every allowlist entry still names a helper that reaches PostgreSQL
	for (const entry of HELPER_ALLOWLIST) {
		assert.ok(
			files.some(
				({ path, text }) =>
					(typeof entry === 'string' ? entry === path : entry.test(path)) &&
					POSTGRES_DEPENDENCE.test(strip_comments(text))
			),
			`stale HELPER_ALLOWLIST entry ${String(entry)}`
		);
	}
});

const READ_URL = 'const url = process.env[FUZ_TEST_POSTGRES_URL_ENV];\n';
const MODULE_TAG_LINE = `// ${MODULE_TAG_NAME} ${POSTGRES_ONLY_TAG}\n`;

test('the file rule refuses an untagged PostgreSQL-dependent file and admits each marker', () => {
	assert.deepEqual(
		untagged_postgres_files([
			{ path: 'untagged', text: READ_URL + "describe.skipIf(!url)('x', () => {});" },
			{ path: 'comment_only', text: '// needs FUZ_TEST_POSTGRES_URL\n' },
			{ path: 'pg_import', text: "import pg from 'pg';\n" },
			{ path: 'test_database', text: 'await create_test_postgres_database(url);\n' },
			{ path: 'helper', text: READ_URL + 'const d = create_describe_postgres_only([]);\n' },
			{ path: 'suite', text: READ_URL + "describe_pg('x', () => {});\n" },
			{
				path: 'option',
				text: READ_URL + "describe.skipIf(!url)('x', { tags: [POSTGRES_ONLY_TAG] }, () => {});"
			},
			{ path: 'module_tag', text: MODULE_TAG_LINE + READ_URL },
			{
				path: 'module_tag_doc',
				text: `/**\n * ${MODULE_TAG_NAME} ${POSTGRES_ONLY_TAG}\n */\n` + READ_URL
			},
			{ path: 'module_tag_other', text: `// ${MODULE_TAG_NAME} other\n` + READ_URL },
			{
				path: 'module_tag_longer',
				text: `// ${MODULE_TAG_NAME} ${POSTGRES_ONLY_TAG}-x\n` + READ_URL
			}
		]),
		['untagged', 'pg_import', 'test_database', 'module_tag_other', 'module_tag_longer']
	);
});

test('the call-site rule refuses an untagged PostgreSQL gate beside a tagged one', () => {
	const tagged = "describe.skipIf(!url)('a', { tags: [POSTGRES_ONLY_TAG] }, () => {});\n";
	assert.deepEqual(
		untagged_postgres_gates([
			{ path: 'mixed', text: READ_URL + tagged + "test.skipIf(!url)('b', async () => {});\n" },
			{
				path: 'run_if',
				text: READ_URL + "test.runIf(Boolean(postgres_url))('c', function () {});\n"
			},
			{
				path: 'multiline',
				text:
					READ_URL +
					"test.skipIf(!url)(\n\t'd',\n\t{ tags: [POSTGRES_ONLY_TAG] },\n\tasync () => {}\n);\n"
			},
			{ path: 'other_gate', text: READ_URL + "test.skipIf(!bin)('e', () => {});\n" },
			{
				path: 'module_tagged',
				text: MODULE_TAG_LINE + READ_URL + "test.skipIf(!url)('f', () => {});\n"
			},
			{ path: 'independent', text: "test.skipIf(!url)('g', () => {});\n" },
			{ path: 'fn_ref', text: READ_URL + "test.skipIf(!url)('h', run_ref);\n" + tagged },
			{
				path: 'commented',
				text: '/**\n * doc\n */\n' + READ_URL + "test.skipIf(!url)('i', () => {});\n"
			}
		]),
		['mixed:3', 'run_if:2', 'fn_ref:2', 'commented:5']
	);
});

test('the helper rule refuses a helper off the allowlist', () => {
	assert.deepEqual(
		postgres_helpers_off_allowlist([
			{ path: 'create_db_fixture.ts', text: READ_URL },
			{ path: 'db_tags.ts', text: READ_URL },
			{ path: 'cross_backend/global_setup.ts', text: READ_URL },
			{ path: 'lock_race.ts', text: "import pg from 'pg';\n" },
			{ path: 'auth/my_helper.ts', text: 'await drop_test_postgres_database(url);\n' },
			{ path: 'gated_db.ts', text: '// FUZ_TEST_POSTGRES_URL is not read here\n' }
		]),
		['lock_race.ts', 'auth/my_helper.ts']
	);
});

test('the pglet-skip rule refuses an untagged pglet skip and places it by line', () => {
	const check = "\t\tif (version.includes('(pglet)')) {\n";
	const tagged =
		"test('a', { tags: [PGLET_GAP_TAG] }, async (ctx) => {\n" +
		check +
		"\t\t\tctx.skip('x');\n\t\t}\n});\n";
	assert.deepEqual(
		untagged_pglet_skips([
			{
				path: 'untagged',
				text:
					'/**\n * a doc comment\n */\n' +
					"test('b', async (ctx) => {\n" +
					check +
					"\t\t\tctx.skip('pglet has no time zone');\n\t\t}\n});\n"
			},
			{
				path: 'beside_tagged',
				text:
					tagged +
					"test('c', async (context) => {\n" +
					check +
					'\t\t\tcontext.skip();\n\t\t}\n});\n'
			},
			{ path: 'tagged', text: tagged },
			{
				path: 'multiline_options',
				text:
					"test(\n\t'd',\n\t{ tags: [PGLET_GAP_TAG] },\n\tasync (ctx) => {\n" +
					check +
					'\t\t\tctx.skip();\n\t\t}\n\t}\n);\n'
			},
			{
				path: 'modifier',
				text:
					"test.skipIf(!bin)('e', async (ctx) => {\n" + check + '\t\t\tctx.skip();\n\t\t}\n});\n'
			},
			{
				path: 'other_tag',
				text:
					"test('f', { tags: [POSTGRES_ONLY_TAG] }, async (ctx) => {\n" +
					check +
					'\t\t\tctx.skip();\n\t\t}\n});\n'
			},
			{
				path: 'not_pglet',
				text: "test('g', async (ctx) => {\n\t\tif (!ready) ctx.skip();\n});\n"
			},
			{
				path: 'branch_only',
				text: "test('h', async () => {\n" + check + '\t\t\treturn;\n\t\t}\n});\n'
			},
			{
				path: 'declared',
				text: "test.skip('pglet i', async () => {});\ndescribe.skip('pglet', () => {});\n"
			},
			{
				path: 'regex_test',
				text:
					"test('j', async (ctx) => {\n\t\tconst version = await read_version();\n" +
					'\t\tif (/\\(pglet\\)/.test(version)) ctx.skip();\n});\n'
			},
			{
				path: 'named_pglet',
				text: "test('pglet-server answers', async (ctx) => {\n\t\tif (!ready) ctx.skip();\n});\n"
			},
			{
				path: 'before_each',
				text:
					'beforeEach(async (ctx) => {\n' +
					check +
					"\t\t\tctx.skip();\n\t\t}\n});\ntest('k', () => {});\n"
			},
			{
				path: 'helper',
				text:
					"const skip_on_pglet = (ctx, version) => {\n\tif (version.includes('(pglet)')) ctx.skip();\n};\n" +
					"test('l', async (ctx) => {\n\t\tskip_on_pglet(ctx, await read_version());\n});\n"
			}
		]),
		[
			'untagged:6',
			'beside_tagged:8',
			'modifier:3',
			'other_tag:3',
			'regex_test:3',
			'before_each:3 (outside any test)',
			'helper:2 (outside any test)'
		]
	);
});
