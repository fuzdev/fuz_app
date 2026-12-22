/**
 * Splits a SQL text into its statements, for `run_migrations`: PGlite and
 * pglet refuse several statements in one `Db.query`, and a migration's `sql`
 * holds as many as it needs.
 *
 * The scan follows PostgreSQL's lexer for everything that can hide a `;`:
 * quoted strings and identifiers, dollar quotes, comments, and parentheses.
 * It reads a plain `'…'` string's backslashes as text, PostgreSQL's
 * `standard_conforming_strings` default. A text it can't place the statement
 * ends of is refused, never guessed at.
 *
 * @module
 */

const IDENTIFIER = /[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*/y;
const DOLLAR_QUOTE_OPEN = /\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/y;
const WHITESPACE = /[ \t\n\r\f\v]/;
const NEWLINE = /[\n\r]/;
/**
 * The whitespace PostgreSQL's lexer skips; `trim` would also take a BOM or a
 * no-break space, which it reads as identifier characters.
 */
const OUTER_WHITESPACE = /^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g;

const match_at = (pattern: RegExp, sql: string, index: number): string | null => {
	pattern.lastIndex = index;
	return pattern.exec(sql)?.[0] ?? null;
};

const split_error = (sql: string, index: number, message: string): Error =>
	new Error(
		`can't split SQL into statements: ${message} at line ${sql.slice(0, index).split(/\r\n|[\n\r]/).length}`
	);

/** The index after the line comment opening at `index`, its newline left unread. */
const skip_line_comment = (sql: string, index: number): number => {
	let i = index + 2;
	while (i < sql.length && !NEWLINE.test(sql[i]!)) i++;
	return i;
};

/** The index after the block comment opening at `index`; block comments nest. */
const skip_block_comment = (sql: string, index: number): number => {
	let depth = 1;
	let i = index + 2;
	while (i < sql.length) {
		if (sql.startsWith('/*', i)) {
			depth++;
			i += 2;
		} else if (sql.startsWith('*/', i)) {
			depth--;
			i += 2;
			if (depth === 0) return i;
		} else {
			i++;
		}
	}
	throw split_error(sql, index, 'unterminated block comment');
};

/**
 * The index after the quoted token opening at `index`. A doubled quote is part
 * of the token, and so is a backslashed one when `escapes`.
 */
const skip_quoted = (sql: string, index: number, quote: "'" | '"', escapes: boolean): number => {
	let i = index + 1;
	while (i < sql.length) {
		if (escapes && sql[i] === '\\') {
			i += 2;
		} else if (sql[i] !== quote) {
			i++;
		} else if (sql[i + 1] === quote) {
			i += 2;
		} else {
			return i + 1;
		}
	}
	throw split_error(
		sql,
		index,
		quote === '"' ? 'unterminated quoted identifier' : 'unterminated string'
	);
};

/**
 * The index of the quote that continues the string ending at `index`, or
 * `null`: string segments with only whitespace and line comments between them,
 * a newline included, are one string, so an `E'…'` string's escapes hold in
 * its later segments.
 */
const find_string_continuation = (sql: string, index: number): number | null => {
	let newline = false;
	let i = index;
	while (i < sql.length) {
		if (WHITESPACE.test(sql[i]!)) {
			newline ||= NEWLINE.test(sql[i]!);
			i++;
		} else if (sql.startsWith('--', i)) {
			i = skip_line_comment(sql, i);
		} else {
			return newline && sql[i] === "'" ? i : null;
		}
	}
	return null;
};

/** The index after the `E'…'` string whose quote is at `index`, every segment read. */
const skip_escape_string = (sql: string, index: number): number => {
	let end = index;
	let next: number | null = index;
	while (next !== null) {
		end = skip_quoted(sql, next, "'", true);
		next = find_string_continuation(sql, end);
	}
	return end;
};

/**
 * Split a SQL text into its statements, in order.
 *
 * Each statement is its slice of the text, trimmed and without its `;`, with
 * the comments that precede it. A slice holding only whitespace and comments
 * is no statement and is dropped.
 *
 * @param sql - the text, one statement or several
 * @returns the statements, empty for a text that holds none
 * @throws Error on an unterminated string, quoted identifier, dollar quote or
 *   block comment, on unbalanced parentheses, and on a `BEGIN ATOMIC` body,
 *   whose own `;`s only a full parse could place
 */
export const split_sql_statements = (sql: string): Array<string> => {
	const statements: Array<string> = [];
	let start = 0;
	let has_token = false;
	/** The open parentheses' indexes: a `;` inside them (a `CREATE RULE` body) ends nothing. */
	const parens: Array<number> = [];
	let previous_word: string | null = null;

	const end_statement = (end: number): void => {
		if (parens.length > 0) throw split_error(sql, parens.at(-1)!, 'unclosed "("');
		if (has_token) statements.push(sql.slice(start, end).replace(OUTER_WHITESPACE, ''));
		has_token = false;
	};

	let i = 0;
	while (i < sql.length) {
		const char = sql[i]!;
		if (WHITESPACE.test(char)) {
			i++;
			continue;
		}
		if (sql.startsWith('--', i)) {
			i = skip_line_comment(sql, i);
			continue;
		}
		if (sql.startsWith('/*', i)) {
			i = skip_block_comment(sql, i);
			continue;
		}
		if (char === ';' && parens.length === 0) {
			end_statement(i);
			previous_word = null;
			i++;
			start = i;
			continue;
		}

		has_token = true;
		const word = match_at(IDENTIFIER, sql, i);
		if (word !== null) {
			const lower = word.toLowerCase();
			if (lower === 'atomic' && previous_word === 'begin') {
				throw split_error(
					sql,
					i,
					'a BEGIN ATOMIC body (write the function with a dollar-quoted body)'
				);
			}
			previous_word = lower;
			i += word.length;
			// the prefix and its quote touch, or the word is an identifier of its own
			if (lower === 'e' && sql[i] === "'") i = skip_escape_string(sql, i);
			continue;
		}
		previous_word = null;
		if (char === "'" || char === '"') {
			i = skip_quoted(sql, i, char, false);
		} else if (char === '$') {
			const tag = match_at(DOLLAR_QUOTE_OPEN, sql, i);
			if (tag === null) {
				i++; // a parameter, `$1`
			} else {
				const close = sql.indexOf(tag, i + tag.length);
				if (close === -1) throw split_error(sql, i, `unterminated ${tag} quote`);
				i = close + tag.length;
			}
		} else {
			if (char === '(') {
				parens.push(i);
			} else if (char === ')' && parens.pop() === undefined) {
				throw split_error(sql, i, 'unmatched ")"');
			}
			i++;
		}
	}
	end_statement(sql.length);
	return statements;
};
