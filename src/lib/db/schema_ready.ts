/**
 * The schema check behind the `/ready` deploy gate (`http/common_routes.ts`): the
 * live database's columns against an expected map, committed from a fresh run of
 * the full migration chain.
 *
 * It catches a database that lacks a column the code needs, which a migration
 * edited in place leaves behind (`auth/migrations.ts` has the rule against that).
 *
 * The check is of column **presence** only: a changed type, constraint, or index
 * passes. Column names are the same on every engine, so a map generated on PGlite
 * compares exactly with a live Postgres. Comparing more could report a difference
 * between the engines as drift, and a false report rolls back a good deploy.
 *
 * @module
 */

import type { Db } from './db.ts';

/** Expected schema: table name → sorted column names, from a fresh bootstrap. */
export type ExpectedSchema = Record<string, ReadonlyArray<string>>;

interface ColumnRow {
	table_name: string;
	column_name: string;
}

/**
 * Every column of the `public` schema's tables and views, as relation name →
 * sorted column names. The `/ready` check and the fixture helper
 * (`testing/schema_ready_fixture.ts`) both read through it, so they see one shape.
 *
 * It keeps the `schema_version` migration tracker, which `query_schema_snapshot`
 * leaves out.
 *
 * @param options.table - reads only this relation; an unknown one gives an empty result
 */
export const query_public_columns = async (
	db: Db,
	options?: { table?: string }
): Promise<Record<string, Array<string>>> => {
	const rows = await db.query<ColumnRow>(
		`SELECT table_name, column_name FROM information_schema.columns
		 WHERE table_schema = 'public'
		   AND ($1::text IS NULL OR table_name = $1)
		 ORDER BY table_name, column_name`,
		[options?.table ?? null]
	);
	// a `Map`, since a table can be named `constructor` or `__proto__`
	const by_table: Map<string, Array<string>> = new Map();
	for (const { table_name, column_name } of rows) {
		const columns = by_table.get(table_name);
		if (columns) columns.push(column_name);
		else by_table.set(table_name, [column_name]);
	}
	return Object.fromEntries(by_table);
};

export interface MissingColumns {
	table: string;
	columns: Array<string>;
}

export interface SchemaDriftResult {
	ok: boolean;
	/** Expected tables absent from the live DB. */
	missing_tables: Array<string>;
	/** The columns missing from tables that exist. A missing table is only in `missing_tables`. */
	missing_columns: Array<MissingColumns>;
}

/**
 * Find the tables and columns of `expected` that the live database lacks. Extra
 * live tables and columns are ignored, so a database newer than the map passes.
 */
export const check_schema_drift = async (
	db: Db,
	expected: ExpectedSchema
): Promise<SchemaDriftResult> => {
	const live = await query_public_columns(db);
	const missing_tables: Array<string> = [];
	const missing_columns: Array<MissingColumns> = [];
	for (const [table, columns] of Object.entries(expected)) {
		const live_columns = Object.hasOwn(live, table) ? live[table] : undefined;
		if (!live_columns) {
			missing_tables.push(table);
			continue;
		}
		const live_set = new Set(live_columns);
		const missing = columns.filter((column) => !live_set.has(column));
		if (missing.length > 0) missing_columns.push({ table, columns: missing });
	}
	return {
		ok: missing_tables.length === 0 && missing_columns.length === 0,
		missing_tables,
		missing_columns
	};
};

/**
 * Render a drift result for an operator: an indented line for each missing table,
 * then one for each table with missing columns. Empty when nothing is missing.
 */
export const format_schema_drift = (drift: SchemaDriftResult): string => {
	const lines: Array<string> = [];
	for (const table of drift.missing_tables) lines.push(`  missing table: ${table}`);
	for (const { table, columns } of drift.missing_columns) {
		lines.push(`  ${table} missing columns: ${columns.join(', ')}`);
	}
	return lines.join('\n');
};
