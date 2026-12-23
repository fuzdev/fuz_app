import './assert_dev_env.ts';

/**
 * Reads a database's structure into a `SchemaSnapshot`, and its migration tracker into
 * a `MigrationTracker`, for `testing/schema_parity.ts` to compare. It runs on
 * PostgreSQL, PGlite and pglet.
 *
 * Index and constraint definitions are kept as the engine renders them. Take both
 * snapshots of a comparison on PostgreSQL: pglet's index definitions leave out parts
 * (`QuerySchemaSnapshotOptions.accept_pglet_index_definitions`).
 *
 * `query_schema_snapshot` has a Rust twin, `fuz_db/src/schema_snapshot.rs`.
 *
 * @module
 */

import {
	array,
	boolean,
	nullable,
	number,
	pipe,
	record,
	safe_integer,
	string,
	strip_object,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';

import type { Db } from '../db/db.ts';
import { query_schema_version_has_checksum } from '../db/migrate.ts';

export const ColumnSnapshot = strip_object({
	/**
	 * The type's name in `information_schema` (`integer`), `ARRAY` for an array and
	 * `USER-DEFINED` for an enum. A length or precision is not in it.
	 */
	data_type: string,
	/** The Postgres type name (`int4`), which names an array's element type (`_int4`) and an enum. */
	udt_name: string,
	is_nullable: boolean,
	/** Default-value expression as Postgres reports it, or `null` if none. */
	column_default: nullable(string),
	/** Whether the column is an identity one, `ALWAYS` or `BY DEFAULT`. */
	is_identity: boolean,
	/** The column's collation, or `null` for the database default and a type with none. */
	collation_name: nullable(string)
});
export type ColumnSnapshot = Infer<typeof ColumnSnapshot>;

export const TableSnapshot = strip_object({
	/** Columns by name, sorted by it. Their order in the table is not kept. */
	columns: record(ColumnSnapshot),
	/** Index definitions as Postgres renders them via `pg_indexes.indexdef`. */
	indexes: array(strip_object({ name: string, definition: string })),
	/** Constraint definitions as Postgres renders them via `pg_get_constraintdef`. */
	constraints: array(strip_object({ name: string, type: string, definition: string }))
});
export type TableSnapshot = Infer<typeof TableSnapshot>;

/** A sequence's type: `bigint` for a `BIGSERIAL`, `integer` for a `SERIAL`. */
export const SequenceSnapshot = strip_object({
	data_type: string
});
export type SequenceSnapshot = Infer<typeof SequenceSnapshot>;

/** A `CREATE TYPE … AS ENUM` type. */
export const EnumTypeSnapshot = strip_object({
	/** The labels in declared order, which is part of the type. */
	labels: array(string)
});
export type EnumTypeSnapshot = Infer<typeof EnumTypeSnapshot>;

/**
 * A database schema's structure, every collection sorted by name. JSON-serializable: it
 * is also the result the `_testing_schema_snapshot` RPC action answers
 * (`testing/cross_backend/testing_reset_actions.ts`), so a change of shape has to be
 * made in the Rust spine too.
 */
export const SchemaSnapshot = strip_object({
	/** Base tables by name, without the `schema_version` migration tracker. */
	tables: record(TableSnapshot),
	/** Sequences by name, without those of identity columns. */
	sequences: record(SequenceSnapshot),
	enums: record(EnumTypeSnapshot)
});
export type SchemaSnapshot = Infer<typeof SchemaSnapshot>;

/**
 * A `schema_version` row, which the migration runner writes for each migration it
 * applies. `(namespace, name)` is its key.
 */
export const MigrationTrackerEntry = strip_object({
	/** Such as `fuz_auth` or `fuz_cell`. */
	namespace: string,
	/** Such as `full_cell_schema`. */
	name: string,
	/** The order the migration was applied in within its namespace, from 0. */
	sequence: pipe(number, safe_integer),
	/**
	 * The `migration_checksum` of the SQL text the row is accepted as, or `null` on a row
	 * recorded without one.
	 */
	checksum: nullable(string)
});
export type MigrationTrackerEntry = Infer<typeof MigrationTrackerEntry>;

/** Every `schema_version` row, ordered by namespace and then `sequence`. */
export const MigrationTracker = strip_object({
	entries: array(MigrationTrackerEntry)
});
export type MigrationTracker = Infer<typeof MigrationTracker>;

/**
 * Read the `schema_version` rows. In a table without the `checksum` column, which an
 * older migration runner created, every checksum reads `null`.
 */
export const query_migration_tracker = async (db: Db): Promise<MigrationTracker> => {
	const checksum_sql = (await query_schema_version_has_checksum(db))
		? 'checksum'
		: 'NULL AS checksum';
	const rows = await db.query<MigrationTrackerEntry>(
		`SELECT namespace, name, sequence, ${checksum_sql}
		 FROM schema_version
		 ORDER BY namespace ASC, sequence ASC`
	);
	return {
		entries: rows.map((r) => ({
			namespace: r.namespace,
			name: r.name,
			sequence: r.sequence,
			checksum: r.checksum
		}))
	};
};

export interface QuerySchemaSnapshotOptions {
	/**
	 * The one schema to read. One that doesn't exist reads as empty, with no error.
	 * @default 'public'
	 */
	readonly schema?: string;
	/**
	 * Tables to leave out beside `schema_version`, which always is. Their sequences and
	 * enum types stay in the snapshot.
	 */
	readonly exclude_tables?: ReadonlyArray<string>;
	/**
	 * Allow a snapshot with indexes on pglet, for a caller that compares no index
	 * definition. No effect on another engine.
	 *
	 * pglet's `pg_indexes.indexdef` leaves out sort direction, `NULLS` placement, operator
	 * classes and `NULLS NOT DISTINCT`. Against PostgreSQL an index with any of them shows
	 * a difference that isn't there, and between two pglet snapshots a real one is missed.
	 * @default false
	 */
	readonly accept_pglet_index_definitions?: boolean;
}

/** The marker pglet's `version()` carries. */
const PGLET_VERSION_MARKER = '(pglet)';

interface ColumnRow {
	table_name: string;
	column_name: string;
	data_type: string;
	udt_name: string;
	is_nullable: string;
	column_default: string | null;
	is_identity: string;
	collation_name: string | null;
}

interface IndexRow {
	tablename: string;
	indexname: string;
	indexdef: string;
}

interface ConstraintRow {
	table_name: string;
	conname: string;
	contype: string;
	definition: string;
}

interface SequenceRow {
	sequence_name: string;
	data_type: string;
}

interface EnumRow {
	enum_name: string;
	label: string;
}

const sort_keys = <T>(record: Record<string, T>): Record<string, T> => {
	const sorted: Record<string, T> = {};
	for (const key of Object.keys(record).sort()) {
		sorted[key] = record[key]!;
	}
	return sorted;
};

const contype_to_kind = (contype: string): string => {
	switch (contype) {
		case 'p':
			return 'PRIMARY KEY';
		case 'f':
			return 'FOREIGN KEY';
		case 'u':
			return 'UNIQUE';
		case 'c':
			return 'CHECK';
		case 'x':
			return 'EXCLUSION';
		case 't':
			return 'TRIGGER';
		default:
			return contype;
	}
};

/**
 * Read a live database's tables, columns, indexes, constraints, sequences and enum
 * types. Views, functions and triggers are among what it leaves out
 * (`diff_schema_snapshots`), and so are named `NOT NULL` constraints, which
 * `ColumnSnapshot.is_nullable` covers.
 *
 * @throws Error on pglet when a table in the snapshot has an index, unless
 *   `accept_pglet_index_definitions` is set
 */
export const query_schema_snapshot = async (
	db: Db,
	options: QuerySchemaSnapshotOptions = {}
): Promise<SchemaSnapshot> => {
	const schema = options.schema ?? 'public';
	const exclude_tables = new Set(options.exclude_tables ?? []);
	exclude_tables.add('schema_version');

	// All tables in the target schema, minus the excludes.
	const table_rows = await db.query<{ table_name: string }>(
		`SELECT table_name
		 FROM information_schema.tables
		 WHERE table_schema = $1 AND table_type = 'BASE TABLE'
		 ORDER BY table_name ASC`,
		[schema]
	);
	const table_names = table_rows.map((r) => r.table_name).filter((n) => !exclude_tables.has(n));

	// Columns — batched in one query, grouped client-side.
	const column_rows = await db.query<ColumnRow>(
		`SELECT table_name, column_name, data_type, udt_name, is_nullable,
		        column_default, is_identity, collation_name
		 FROM information_schema.columns
		 WHERE table_schema = $1
		 ORDER BY table_name ASC, ordinal_position ASC`,
		[schema]
	);

	// Indexes — pg_indexes.indexdef gives the canonical CREATE INDEX statement
	// as Postgres would re-emit it, which normalizes whitespace and case.
	const index_rows = await db.query<IndexRow>(
		`SELECT tablename, indexname, indexdef
		 FROM pg_indexes
		 WHERE schemaname = $1
		 ORDER BY tablename ASC, indexname ASC`,
		[schema]
	);

	// Constraints — pg_get_constraintdef produces a canonical text rendering, and
	// relname the bare table name, which `conrelid::regclass::text` would quote
	// or schema-qualify.
	// Skip NOT NULL constraints (`contype = 'n'`): an engine may not catalog them,
	// so the rows could read as drift between two backends. `is_nullable` has the
	// nullability.
	const constraint_rows = await db.query<ConstraintRow>(
		`SELECT cls.relname AS table_name,
		        c.conname,
		        c.contype::text,
		        pg_get_constraintdef(c.oid) AS definition
		 FROM pg_constraint c
		 JOIN pg_namespace n ON n.oid = c.connamespace
		 JOIN pg_class cls ON cls.oid = c.conrelid
		 WHERE n.nspname = $1
		   AND c.contype != 'n'
		 ORDER BY table_name ASC, conname ASC`,
		[schema]
	);

	// Sequences — data_type distinguishes bigint (BIGSERIAL) from integer (SERIAL).
	const sequence_rows = await db.query<SequenceRow>(
		`SELECT sequence_name, data_type
		 FROM information_schema.sequences
		 WHERE sequence_schema = $1
		 ORDER BY sequence_name ASC`,
		[schema]
	);

	// Enum types — one row per label, ordered by enumsortorder so labels
	// accumulate in declared order. Grouped client-side, mirroring columns.
	const enum_rows = await db.query<EnumRow>(
		`SELECT t.typname AS enum_name, e.enumlabel AS label
		 FROM pg_type t
		 JOIN pg_enum e ON e.enumtypid = t.oid
		 JOIN pg_namespace n ON n.oid = t.typnamespace
		 WHERE n.nspname = $1
		 ORDER BY t.typname ASC, e.enumsortorder ASC`,
		[schema]
	);

	const tables: Record<string, TableSnapshot> = {};
	for (const name of table_names) {
		const columns: Record<string, ColumnSnapshot> = {};
		for (const row of column_rows) {
			if (row.table_name !== name) continue;
			columns[row.column_name] = {
				data_type: row.data_type,
				udt_name: row.udt_name,
				is_nullable: row.is_nullable === 'YES',
				column_default: row.column_default,
				is_identity: row.is_identity === 'YES',
				collation_name: row.collation_name
			};
		}
		const indexes = index_rows
			.filter((r) => r.tablename === name)
			.map((r) => ({ name: r.indexname, definition: r.indexdef }));
		const constraints = constraint_rows
			.filter((r) => r.table_name === name)
			.map((r) => ({
				name: r.conname,
				type: contype_to_kind(r.contype),
				definition: r.definition
			}));
		tables[name] = { columns: sort_keys(columns), indexes, constraints };
	}

	const sequences: Record<string, SequenceSnapshot> = {};
	for (const row of sequence_rows) {
		sequences[row.sequence_name] = { data_type: row.data_type };
	}

	// a `Map`, since a type can be named `constructor`
	const enums: Map<string, EnumTypeSnapshot> = new Map();
	for (const row of enum_rows) {
		const existing = enums.get(row.enum_name);
		if (existing) existing.labels.push(row.label);
		else enums.set(row.enum_name, { labels: [row.label] });
	}

	if (
		!options.accept_pglet_index_definitions &&
		Object.values(tables).some((table) => table.indexes.length > 0)
	) {
		const [version_row] = await db.query<{ version: string }>(`SELECT version() AS version`);
		if (version_row?.version.includes(PGLET_VERSION_MARKER)) {
			throw new Error(
				'query_schema_snapshot: this database is pglet, whose pg_indexes.indexdef omits index ' +
					'modifiers (sort direction, NULLS placement, operator classes, NULLS NOT DISTINCT), so ' +
					"the snapshot's index definitions report false differences against PostgreSQL and false " +
					'agreement between two pglet schemas. Take the snapshot on PostgreSQL (a TS backend ' +
					'config defaults to memory://, which is pglet), or pass ' +
					'{accept_pglet_index_definitions: true} when no index definition is compared.'
			);
		}
	}

	return {
		tables: sort_keys(tables),
		sequences: sort_keys(sequences),
		enums: sort_keys(Object.fromEntries(enums))
	};
};
