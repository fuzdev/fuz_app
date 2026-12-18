/**
 * The cell verb table — `docs/security.md` §Authorization, "What each cell
 * verb needs of each id" — held to the `id_access` declarations of
 * `all_cell_action_specs`, both ways.
 *
 * The chain from a stated rule to a handler has a check at each link: this
 * test holds the doc's table to the TS specs, the action manifest's parity
 * gates hold the Rust spine's specs to the TS ones, and the id seeding runner
 * (`testing/cross_backend/id_seeding.ts`) holds each handler to its
 * declaration. Without this link a spec could move a field from `view` to
 * `edit` and every other check would follow it: the census still sees a
 * declaration, parity still sees two equal specs, and id seeding tests the
 * new level.
 *
 * Read from the doc: the `Verb`, `Field` and `Needs` columns, each one
 * backticked name. `Then` is prose and isn't read.
 *
 * @module
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, test, assert } from 'vitest';

import { all_cell_action_specs } from '#lib/auth/cell_action_specs.ts';
import {
	find_id_access_fields,
	id_access_field_is_declared,
	ID_ACCESS_TOKEN_REGEX
} from '#lib/id_access.ts';

/** The bold lead of the paragraph the table follows, the parser's anchor. */
const VERB_TABLE_LEAD = '**What each cell verb needs of each id.**';

const VERB_TABLE_HEADER = ['Verb', 'Field', 'Needs', 'Then'];

interface VerbTableRow {
	verb: string;
	field: string;
	needs: string;
	line: string;
}

/** A row's cells, trimmed of the padding the formatter writes. */
const split_cells = (line: string): Array<string> =>
	line
		.slice(1, line.endsWith('|') ? -1 : undefined)
		.split('|')
		.map((c) => c.trim());

/** The one backticked name a cell holds, or a failure naming the column and the line. */
const backticked = (cell: string, column: string, line: string): string => {
	const match = /^`([^`]+)`$/u.exec(cell);
	if (!match) assert.fail(`verb table: the ${column} cell isn't one backticked name: ${line}`);
	return match[1]!;
};

/**
 * The table after `VERB_TABLE_LEAD`: the first lines after the lead's
 * paragraph must be it, so a dropped table doesn't read a later one.
 */
const read_verb_table = (): Array<VerbTableRow> => {
	const doc = readFileSync(
		fileURLToPath(new URL('../../../docs/security.md', import.meta.url)),
		'utf-8'
	);
	const start = doc.indexOf(VERB_TABLE_LEAD);
	assert.notStrictEqual(
		start,
		-1,
		`docs/security.md lost the verb table's lead ${VERB_TABLE_LEAD}`
	);
	const lines = doc.slice(start).split('\n');
	let i = 0;
	while (i < lines.length && lines[i]!.trim() !== '') i++; // the lead's paragraph
	while (i < lines.length && lines[i]!.trim() === '') i++;
	const table: Array<string> = [];
	for (; i < lines.length && lines[i]!.startsWith('|'); i++) table.push(lines[i]!);
	assert.ok(table.length > 0, 'docs/security.md: no table follows the verb table lead');

	assert.deepStrictEqual(
		split_cells(table[0]!),
		VERB_TABLE_HEADER,
		`verb table: the header changed: ${table[0]}`
	);
	assert.match(table[1] ?? '', /^\|[\s|:-]+\|$/u, 'verb table: the separator line is missing');

	return table.slice(2).map((line) => {
		const cells = split_cells(line);
		if (cells.length !== VERB_TABLE_HEADER.length) {
			assert.fail(
				`verb table: a row has ${cells.length} cells, not ${VERB_TABLE_HEADER.length} (a \`|\` in its prose?): ${line}`
			);
		}
		const needs = backticked(cells[2]!, 'Needs', line);
		assert.match(
			needs,
			ID_ACCESS_TOKEN_REGEX,
			`verb table: \`${needs}\` is no id_access token: ${line}`
		);
		return {
			verb: backticked(cells[0]!, 'Verb', line),
			field: backticked(cells[1]!, 'Field', line),
			needs,
			line
		};
	});
};

/** What a field gets in place of a token when it doesn't declare exactly one kind. */
const NOT_ONE_DECLARATION = '(not one declaration)';

/** Every id field of every cell verb, `verb field` → its declared token. */
const read_spec_fields = (): Map<string, string> => {
	const fields: Map<string, string> = new Map();
	for (const spec of all_cell_action_specs) {
		for (const field of find_id_access_fields(spec.input)) {
			fields.set(
				`${spec.method} ${field.path}`,
				id_access_field_is_declared(field) ? field.declared[0]! : NOT_ONE_DECLARATION
			);
		}
	}
	return fields;
};

/** Fails naming every entry of `found`, which `what` says is wrong. */
const assert_none = (found: ReadonlyArray<string>, what: string): void => {
	if (found.length > 0) assert.fail(`${what}:\n${found.map((f) => `  ${f}`).join('\n')}`);
};

describe('the cell verb table in docs/security.md', () => {
	test('names each verb and field once', () => {
		const seen: Set<string> = new Set();
		const duplicates: Array<string> = [];
		for (const row of read_verb_table()) {
			const key = `${row.verb} ${row.field}`;
			if (seen.has(key)) duplicates.push(key);
			seen.add(key);
		}
		assert_none(duplicates, 'verb table rows repeated; keep one of each');
	});

	test('has a row for every id field of a cell verb, with its declared kind', () => {
		const rows: Map<string, string> = new Map(
			read_verb_table().map((r) => [`${r.verb} ${r.field}`, r.needs])
		);
		const missing: Array<string> = [];
		const differing: Array<string> = [];
		for (const [key, token] of read_spec_fields()) {
			const needs = rows.get(key);
			if (needs === undefined) missing.push(`${key} (declares ${token})`);
			else if (needs !== token)
				differing.push(`${key}: the table says ${needs}, the spec ${token}`);
		}
		assert_none(
			missing,
			'cell verb id fields with no row in the verb table: add a row, or drop the field'
		);
		assert_none(
			differing,
			'verb table rows whose Needs differs from the spec: the doc states the rule, so fix whichever is wrong'
		);
	});

	test('names only id fields a cell verb declares', () => {
		const fields = read_spec_fields();
		const stale = read_verb_table()
			.map((r) => `${r.verb} ${r.field}`)
			.filter((key) => !fields.has(key));
		assert_none(
			stale,
			'verb table rows naming no id field of a cell verb: a renamed or removed verb or field, or a verb outside all_cell_action_specs'
		);
	});
});
