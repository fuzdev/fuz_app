/**
 * Helpers for the named-column projection consts (`ACCOUNT_COLUMNS`,
 * `CELL_COLUMNS`, …): per-table arrays of column names that the table's reads
 * project through, so a column the database lacks fails the query instead of
 * vanishing under `SELECT *`.
 *
 * Derive every projection of a table from its const, rather than spelling a second
 * column list: `columns_sql` for a single-table read, `qualify_columns` for one
 * that aliases the table, `omit_columns` for a subset. The drift guard on the
 * const (`assert_columns_match_live` in `testing/describe_db.ts`) then covers them
 * all. `satisfies ReadonlyArray<keyof Row>` on a const makes a name the row type
 * lacks a compile error.
 *
 * A timestamp bound for the wire goes through `iso8601_timestamp_column`, so both
 * spines serialize an instant alike. A query module builds that override for its
 * table with `iso8601_timestamp_expr`. A projection with an override puts a rule
 * on its `ORDER BY`, stated on `qualify_columns`.
 *
 * Placement rule: a const lives in its table's query module. When two query
 * modules would import each other for it, it lives in the table's `*_sql.ts`
 * instead, as `ROLE_GRANT_OFFER_COLUMNS` does.
 *
 * Twin of the Rust `fuz_db/src/sql_helpers.rs`.
 *
 * @module
 */

import { assert_valid_sql_identifier } from './sql_identifier.ts';

/**
 * Per-column expression override for a projection: returns the SQL to project for
 * `column`, or `undefined` to keep the bare column reference.
 *
 * `columns_sql` and `qualify_columns` alias the expression back to its column
 * (`… AS created_at`), since rows are read by name, so don't include an alias.
 */
export type ColumnExpr = (column: string) => string | undefined;

/**
 * The SQL expression that renders a timestamp column in the wire's shape, UTC
 * ISO-8601 to the second (`YYYY-MM-DDTHH:MM:SSZ`), with the fraction truncated.
 * An `infinity` gives `null`. `to_iso8601_seconds` is the same shape for a `Date`.
 *
 * Both arguments are interpolated into the SQL unchecked. The format literal has to
 * stay byte-identical to the Rust `fuz_db::iso8601_timestamp_column`'s.
 *
 * @param alias - the table alias or name to qualify the column with, or the
 *   empty string for an unqualified reference
 */
export const iso8601_timestamp_column = (alias: string, column: string): string =>
	alias === ''
		? `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`
		: `to_char(${alias}.${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;

/**
 * Build a table's timestamp override: a function of the row qualifier (the alias,
 * or the empty string for a bare-table read). The `ColumnExpr` it returns projects
 * each of `timestamp_columns` through `iso8601_timestamp_column` and declines every
 * other column.
 *
 * @param columns - the table's `*_COLUMNS` const
 * @throws Error at once, not from the returned function, when a name in
 *   `timestamp_columns` is not in `columns`
 */
export const iso8601_timestamp_expr = <T extends string>(
	columns: ReadonlyArray<T>,
	timestamp_columns: ReadonlyArray<NoInfer<T>>
): ((alias: string) => ColumnExpr) => {
	for (const t of timestamp_columns) {
		if (!columns.includes(t)) {
			throw new Error(
				`iso8601_timestamp_expr: "${t}" is not in the column list "${columns.join(', ')}"`
			);
		}
	}
	return (alias) => (column) =>
		(timestamp_columns as ReadonlyArray<string>).includes(column)
			? iso8601_timestamp_column(alias, column)
			: undefined;
};

const render_column = (column: string, fallback: string, expr: ColumnExpr | undefined): string => {
	const override = expr?.(column);
	return override === undefined ? fallback : `${override} AS ${column}`;
};

/**
 * Render a `*_COLUMNS` const as a SQL select list, in order: `a, b, c`. The names
 * are interpolated unchecked.
 *
 * @param expr - overrides a column's expression. An `ORDER BY` on an overridden
 *   column then has to qualify it (`qualify_columns`)
 */
export const columns_sql = (columns: ReadonlyArray<string>, expr?: ColumnExpr): string =>
	columns.map((c) => render_column(c, c, expr)).join(', ');

/**
 * Render a `*_COLUMNS` const as a SQL select list with every column qualified
 * by a table alias, in order: `c.a, c.b`. The alias is checked, and the column
 * names are interpolated unchecked.
 *
 * **With an `expr` override, an `ORDER BY` in the same SELECT must qualify its
 * column** (`c.created_at`, or `cell.created_at`). An override is aliased back to
 * its column's name, and Postgres resolves a bare `ORDER BY created_at` against the
 * output names first. It would sort on the `to_char(…)` text, which ties rows of
 * one second and can't use the column's index.
 *
 * @param alias - the table alias or name to prefix each column with
 * @throws Error when `alias` fails `assert_valid_sql_identifier`
 */
export const qualify_columns = (
	columns: ReadonlyArray<string>,
	alias: string,
	expr?: ColumnExpr
): string => {
	assert_valid_sql_identifier(alias);
	return columns.map((c) => render_column(c, `${alias}.${c}`, expr)).join(', ');
};

/**
 * Drop named columns from a `*_COLUMNS` const, preserving order, for a read that
 * deliberately narrows the row (a client-safe listing, a metadata read that skips
 * a payload column).
 *
 * @throws Error when an omitted name isn't in the list, since a typo would
 *   silently keep the column it meant to hide
 */
export const omit_columns = <T extends string>(
	columns: ReadonlyArray<T>,
	...omitted: Array<NoInfer<T>>
): ReadonlyArray<T> => {
	for (const o of omitted) {
		if (!columns.includes(o)) {
			throw new Error(`omit_columns: "${o}" is not in the column list "${columns.join(', ')}"`);
		}
	}
	return columns.filter((c) => !omitted.includes(c));
};
