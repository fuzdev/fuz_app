/**
 * Tests for `split_sql_statements`: the shared cases, and the texts it refuses.
 * `sql_statements.db.test.ts` holds the cases to PostgreSQL's own parse.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';

import { split_sql_statements } from '#lib/db/sql_statements.ts';

import { SPLIT_CASES } from './sql_statements_cases.ts';

describe('split_sql_statements', () => {
	test.each(SPLIT_CASES)('$name', ({ sql, statements }) => {
		assert.deepStrictEqual(split_sql_statements(sql), statements);
	});

	test.each(['', ' \n\t', ';', '-- only a comment', '/* only; a comment */;'])(
		'%j holds no statement',
		(sql) => {
			assert.deepStrictEqual(split_sql_statements(sql), []);
		}
	);

	test('a parameter opens no dollar quote', () => {
		assert.deepStrictEqual(split_sql_statements('SELECT $1; SELECT $2, $1$$;$$'), [
			'SELECT $1',
			'SELECT $2, $1$$;$$'
		]);
	});

	test.each([
		['a leading BOM', '\uFEFFSELECT 1; SELECT 2', ['\uFEFFSELECT 1', 'SELECT 2']],
		['a trailing no-break space', 'SELECT 1; SELECT 2\u00A0\n', ['SELECT 1', 'SELECT 2\u00A0']]
	])('%s stays in its statement, for PostgreSQL to refuse', (_, sql, statements) => {
		assert.deepStrictEqual(split_sql_statements(sql), statements);
	});

	test('a dollar quote opens straight after a number', () => {
		assert.deepStrictEqual(split_sql_statements("SELECT 1$$;'$$; SELECT 2"), [
			"SELECT 1$$;'$$",
			'SELECT 2'
		]);
	});

	test.each([
		["SELECT 1;\nSELECT 'a; SELECT 2;", 'unterminated string at line 2'],
		["SELECT 'a''", 'unterminated string at line 1'],
		["SELECT E'a\\'; SELECT 2", 'unterminated string at line 1'],
		["SELECT E'a\\", 'unterminated string at line 1'],
		["SELECT E'a'\n'b\\'; SELECT 2", 'unterminated string at line 2'],
		['SELECT 1 AS "a; SELECT 2', 'unterminated quoted identifier at line 1'],
		['SELECT $$a; SELECT 2', 'unterminated $$ quote at line 1'],
		['SELECT $a$ $A$; SELECT $$ $$', 'unterminated $a$ quote at line 1'],
		['SELECT 1;\r\n\r\n/* a; SELECT 2', 'unterminated block comment at line 3'],
		['/* a /* b */ SELECT 2', 'unterminated block comment at line 1'],
		['SELECT (1; SELECT 2', 'unclosed "(" at line 1'],
		['SELECT 1); SELECT 2', 'unmatched ")" at line 1'],
		[
			'CREATE FUNCTION f() RETURNS INT BEGIN /* c */ ATOMIC SELECT 1; SELECT 2; END',
			'a BEGIN ATOMIC body'
		]
	])('refuses %j', (sql, message) => {
		assert.throws(() => split_sql_statements(sql), message);
	});
});
