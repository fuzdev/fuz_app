/**
 * SQL texts that hide a `;`, or a quote or comment that isn't one, with the
 * statements each holds. `sql_statements.test.ts` holds the splitter to them,
 * and `sql_statements.db.test.ts` holds them to PostgreSQL: every text is
 * valid SQL that runs on its own, so the server says how many statements it is.
 *
 * @module
 */

export interface SplitCase {
	readonly name: string;
	readonly sql: string;
	readonly statements: ReadonlyArray<string>;
}

export const SPLIT_CASES: ReadonlyArray<SplitCase> = [
	{ name: 'two statements', sql: 'SELECT 1; SELECT 2', statements: ['SELECT 1', 'SELECT 2'] },
	{ name: 'a trailing semicolon', sql: 'SELECT 1;\n', statements: ['SELECT 1'] },
	{ name: 'empty statements', sql: ';;SELECT 1;; ;', statements: ['SELECT 1'] },
	{
		name: 'comment-only slices',
		sql: '-- a;\n/* b; */; SELECT 1; -- c;\n/* d; */',
		statements: ['SELECT 1']
	},
	{
		name: 'a comment before a statement stays with it',
		sql: 'SELECT 1;\n-- two\nSELECT 2;',
		statements: ['SELECT 1', '-- two\nSELECT 2']
	},
	{
		name: 'a quote in a line comment',
		sql: 'SELECT 1 -- it\'s; " $$ /*\n; SELECT 2',
		statements: ['SELECT 1 -- it\'s; " $$ /*', 'SELECT 2']
	},
	{
		name: 'a line comment ended by a carriage return',
		sql: 'SELECT 1; -- c\rSELECT 2',
		statements: ['SELECT 1', '-- c\rSELECT 2']
	},
	{
		name: 'nested block comments',
		sql: "SELECT 1 /* a; /* b; */ it's; */; SELECT 2",
		statements: ["SELECT 1 /* a; /* b; */ it's; */", 'SELECT 2']
	},
	{
		name: 'a block comment of slashes and stars',
		sql: 'SELECT 1 /*/;*/; SELECT 2 /***;***/; SELECT 3',
		statements: ['SELECT 1 /*/;*/', 'SELECT 2 /***;***/', 'SELECT 3']
	},
	{
		name: 'a comment opener inside an operator run',
		sql: 'SELECT 2 */*;*/ 3; SELECT 4 +--;\n5',
		statements: ['SELECT 2 */*;*/ 3', 'SELECT 4 +--;\n5']
	},
	{
		name: 'a line comment inside a block comment hides nothing',
		sql: 'SELECT 1 /* -- */; SELECT 2',
		statements: ['SELECT 1 /* -- */', 'SELECT 2']
	},
	{
		name: 'a doubled single quote',
		sql: "SELECT 'a;''b;'; SELECT ''; SELECT ''''",
		statements: ["SELECT 'a;''b;'", "SELECT ''", "SELECT ''''"]
	},
	{
		name: 'a comment opener in a string',
		sql: "SELECT '--'; SELECT '/*'; SELECT 1",
		statements: ["SELECT '--'", "SELECT '/*'", 'SELECT 1']
	},
	{
		name: 'a backslash in a plain string is text',
		sql: "SELECT '\\'; SELECT 2",
		statements: ["SELECT '\\'", 'SELECT 2']
	},
	{
		name: 'a backslashed quote in an escape string',
		sql: "SELECT E'\\';'; SELECT e'\\\\'; SELECT E'a'';'",
		statements: ["SELECT E'\\';'", "SELECT e'\\\\'", "SELECT E'a'';'"]
	},
	{
		name: 'a backslashed quote after a doubled one in an escape string',
		sql: "SELECT E'a''\\';'; SELECT 2",
		statements: ["SELECT E'a''\\';'", 'SELECT 2']
	},
	{
		name: 'an escape string continued on the next line',
		sql: "SELECT E'a' -- c;\n  'b\\';'; SELECT 2",
		statements: ["SELECT E'a' -- c;\n  'b\\';'", 'SELECT 2']
	},
	{
		name: 'a word ending in e before a string is no escape prefix',
		sql: "SELECT date'2020-01-01'; SELECT date '2020-01-01'; SELECT CASE'\\' WHEN'\\' THEN 1 END; SELECT 3",
		statements: [
			"SELECT date'2020-01-01'",
			"SELECT date '2020-01-01'",
			"SELECT CASE'\\' WHEN'\\' THEN 1 END",
			'SELECT 3'
		]
	},
	{
		name: 'other string prefixes keep backslashes as text',
		sql: "SELECT B'01'; SELECT X'1F'; SELECT N'\\'; SELECT 4",
		statements: ["SELECT B'01'", "SELECT X'1F'", "SELECT N'\\'", 'SELECT 4']
	},
	{
		name: 'quoted identifiers',
		sql: 'SELECT 1 AS "a;b"; SELECT 2 AS "a"";b"; SELECT 3 AS "it\'s"; SELECT 4 AS "--\\"',
		statements: [
			'SELECT 1 AS "a;b"',
			'SELECT 2 AS "a"";b"',
			'SELECT 3 AS "it\'s"',
			'SELECT 4 AS "--\\"'
		]
	},
	{
		name: 'a unicode identifier and string',
		sql: 'SELECT U&\'a;\\0062\' AS U&"c;\\0064"; SELECT 2',
		statements: ['SELECT U&\'a;\\0062\' AS U&"c;\\0064"', 'SELECT 2']
	},
	{
		name: 'dollar quotes',
		sql: "SELECT $$a;'b$$; SELECT $$$$; SELECT 3",
		statements: ["SELECT $$a;'b$$", 'SELECT $$$$', 'SELECT 3']
	},
	{
		name: 'a tagged dollar quote holding other dollar quotes',
		sql: 'SELECT $a$ ; $$ ; $b$ ; $A$ ; $a $a$; SELECT 2',
		statements: ['SELECT $a$ ; $$ ; $b$ ; $A$ ; $a $a$', 'SELECT 2']
	},
	{
		name: 'dollar tags with digits, underscores and other letters',
		sql: 'SELECT $_1$;$_1$; SELECT $é$;$é$; SELECT 3',
		statements: ['SELECT $_1$;$_1$', 'SELECT $é$;$é$', 'SELECT 3']
	},
	{
		name: 'dollars inside an identifier open no quote',
		sql: 'SELECT 1 AS a$b$; SELECT 2 AS é$$; SELECT 3 AS b$b$',
		statements: ['SELECT 1 AS a$b$', 'SELECT 2 AS é$$', 'SELECT 3 AS b$b$']
	},
	{
		name: 'a DO block',
		sql: "DO $$ BEGIN\n  PERFORM 1; -- it's;\nEXCEPTION WHEN duplicate_object THEN NULL;\nEND $$;\nSELECT 2;",
		statements: [
			"DO $$ BEGIN\n  PERFORM 1; -- it's;\nEXCEPTION WHEN duplicate_object THEN NULL;\nEND $$",
			'SELECT 2'
		]
	},
	{
		name: 'a rule body in parentheses',
		sql:
			'CREATE TEMP TABLE split_rule_t (id INT); ' +
			'CREATE RULE split_rule AS ON INSERT TO split_rule_t DO ALSO (SELECT 1; SELECT (2);); ' +
			'DROP TABLE split_rule_t',
		statements: [
			'CREATE TEMP TABLE split_rule_t (id INT)',
			'CREATE RULE split_rule AS ON INSERT TO split_rule_t DO ALSO (SELECT 1; SELECT (2);)',
			'DROP TABLE split_rule_t'
		]
	},
	{
		name: 'parentheses in strings and comments',
		sql: "SELECT '('; SELECT 2 /* ( */; SELECT 3 -- )\n; SELECT ')'",
		statements: ["SELECT '('", 'SELECT 2 /* ( */', 'SELECT 3 -- )', "SELECT ')'"]
	}
];
