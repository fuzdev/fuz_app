/**
 * Source census: no SQL in `src/lib` answers with a star. A statement's rows
 * are projected through its table's `*_COLUMNS`, since a `SELECT *` or a
 * `RETURNING *` carries a dropped or a leftover column without a word.
 *
 * A star directly inside a CTE (`WITH updated AS (UPDATE … RETURNING *)`) is
 * allowed: the statement around it names what it answers. One inside any other
 * parenthesis is not, a call's among them.
 *
 * What it cannot see: a star built at run time, and one after a column in the
 * list that isn't `<alias>.*`. Whole comment lines are left out. The fuz repo
 * holds the Rust spine to the same rule (`xtask`'s `tests/sql_star_census.rs`).
 *
 * @module
 */

import { test, assert } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const LIB_DIR = fileURLToPath(new URL('../lib', import.meta.url));

/** A star in a projection: first in the list, or an alias's anywhere in it. */
const STAR = /\b(?:SELECT(?:\s+DISTINCT)?|RETURNING)\s+(?:[^;`]*?,\s*)??(?:\w+\.)?\*(?!\/)/g;

/** `source` with each whole comment line blanked, so line numbers hold. */
const without_comments = (source: string): string =>
	source.replace(/^[ \t]*(?:\/\/|\/?\*).*$/gm, '');

/** Whether the nearest parenthesis left open before `at` opens a CTE. */
const is_in_cte = (source: string, at: number): boolean => {
	let closed = 0;
	for (let i = at - 1; i >= 0; i--) {
		if (source[i] === ')') closed++;
		else if (source[i] === '(' && closed-- === 0) {
			return /\bAS(?:\s+(?:NOT\s+)?MATERIALIZED)?\s*$/.test(source.slice(Math.max(0, i - 40), i));
		}
	}
	return false;
};

/** The line of each star `source` answers with. */
const find_stars = (source: string): Array<number> => {
	const code = without_comments(source);
	return [...code.matchAll(STAR)]
		.filter((match) => !is_in_cte(code, match.index))
		.map((match) => code.slice(0, match.index).split('\n').length);
};

test('no statement in src/lib answers with a star', () => {
	const files = readdirSync(LIB_DIR, { recursive: true, encoding: 'utf8' }).filter((f) =>
		f.endsWith('.ts')
	);
	assert.isAbove(files.length, 0);
	const found = files.flatMap((file) =>
		find_stars(readFileSync(join(LIB_DIR, file), 'utf8')).map((line) => `src/lib/${file}:${line}`)
	);
	assert.deepEqual(found, [], "project the table's `*_COLUMNS` instead");
});

test('a star is found where a statement answers with it, and allowed in a CTE', () => {
	const answers = [
		'db.query(`SELECT * FROM cell`)',
		'db.query(`SELECT DISTINCT * FROM cell`)',
		'db.query(`SELECT c.* FROM cell c`)',
		'db.query(`SELECT a.id, c.* FROM a, c`)',
		'db.query(`UPDATE cell SET a = lower($1)\n RETURNING *`)',
		'db.query(`WITH u AS (UPDATE cell SET a = 1 RETURNING id) SELECT * FROM u`)',
		'db.query(`SELECT id FROM (SELECT * FROM cell) c`)'
	];
	for (const sql of answers) assert.strictEqual(find_stars(sql).length, 1, sql);
	const allowed = [
		'db.query(`WITH u AS (UPDATE cell SET a = lower($1) RETURNING *) SELECT u.id FROM u`)',
		'db.query(`WITH u AS MATERIALIZED (SELECT * FROM cell) SELECT u.id FROM u`)',
		'db.query(`SELECT count(*) FROM cell`)',
		'db.query(`SELECT a.id, count(*) FROM cell`)',
		'// a `SELECT * FROM cell` would carry a dropped column',
		' * `SELECT *` ordering'
	];
	for (const sql of allowed) assert.deepEqual(find_stars(sql), [], sql);
});
