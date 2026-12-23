import './assert_dev_env.ts';

/**
 * PostgreSQL schema introspection — produces a normalized, JSON-serializable
 * snapshot of a database's structure for cross-impl parity checks.
 *
 * The snapshot covers:
 *
 * - Tables with columns (data type, nullability, default, identity)
 * - Indexes with canonical Postgres-rendered definitions
 * - Constraints (CHECK, FOREIGN KEY, PRIMARY KEY, UNIQUE, EXCLUSION)
 * - Sequences with data type — distinguishes `int4` (SERIAL) from `int8`
 *   (BIGSERIAL)
 * - Enum types (`CREATE TYPE ... AS ENUM`) with labels in declared order —
 *   so a label set / ordering drift in a consumer's enum is a gated fact,
 *   not invisible
 *
 * Designed for `pg_catalog` introspection — it runs on PostgreSQL, PGlite and
 * pglet. The snapshot is fully deterministic: every collection sorts by
 * a stable key and excludes time-varying fields like `applied_at`.
 *
 * Index and constraint definitions are compared as the engine renders them,
 * so both sides of a parity comparison need engines that render alike. pglet
 * leaves an index's modifiers out of `pg_indexes.indexdef` — per-key sort
 * direction, `NULLS` placement, operator classes, `NULLS NOT DISTINCT` — and
 * that misleads a comparison in both directions: a pglet snapshot diffed
 * against a PostgreSQL one reports every index that uses a modifier, with
 * identical DDL on both sides (a false difference), and two pglet snapshots
 * agree when the two schemas differ only in a modifier (a false agreement).
 * So `query_schema_snapshot` throws on pglet when the snapshot holds an
 * index, unless the caller passes `accept_pglet_index_definitions`. Take both
 * snapshots of a parity comparison on PostgreSQL.
 *
 * Paired with `testing/schema_parity.ts` for comparison + assertion helpers.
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

/**
 * Per-column structural metadata. The schema is the canonical source
 * for the column shape — `SchemaSnapshot` reuses it as the cross-impl
 * `_testing_schema_snapshot` RPC action's wire validator, so the
 * introspection type and the wire contract can't drift apart.
 */
export const ColumnSnapshot = strip_object({
	/** SQL standard type name from `information_schema.columns.data_type`. */
	data_type: string,
	/** Postgres-native type name from `information_schema.columns.udt_name`. */
	udt_name: string,
	/** `true` when the column accepts NULL. */
	is_nullable: boolean,
	/** Default-value expression as Postgres reports it, or `null` if none. */
	column_default: nullable(string),
	/** `true` when the column was declared GENERATED ... AS IDENTITY. */
	is_identity: boolean,
	/**
	 * The column's collation from `information_schema.columns.collation_name`
	 * (`C` for `cell_member.position`), or `null` for the database default and a
	 * type with no collation. A locale orders a text key differently from `C`,
	 * so a twin declaring a different collation is drift.
	 */
	collation_name: nullable(string)
});
export type ColumnSnapshot = Infer<typeof ColumnSnapshot>;

/** Per-table structural metadata. */
export const TableSnapshot = strip_object({
	/** Column metadata keyed by column name (sorted on serialization). */
	columns: record(ColumnSnapshot),
	/** Index definitions as Postgres renders them via `pg_indexes.indexdef`. */
	indexes: array(strip_object({ name: string, definition: string })),
	/** Constraint definitions as Postgres renders them via `pg_get_constraintdef`. */
	constraints: array(strip_object({ name: string, type: string, definition: string }))
});
export type TableSnapshot = Infer<typeof TableSnapshot>;

/** Sequence metadata — `data_type` is `bigint` (BIGSERIAL) or `integer` (SERIAL). */
export const SequenceSnapshot = strip_object({
	data_type: string
});
export type SequenceSnapshot = Infer<typeof SequenceSnapshot>;

/**
 * Enum-type metadata — the labels of a `CREATE TYPE ... AS ENUM`, captured in
 * `pg_enum.enumsortorder` (declaration) order. Order is significant: a Postgres
 * enum's labels are an ordered set, and reordering them is a schema change, so
 * the parity diff compares the arrays positionally.
 */
export const EnumTypeSnapshot = strip_object({
	/** Enum labels in declared order. */
	labels: array(string)
});
export type EnumTypeSnapshot = Infer<typeof EnumTypeSnapshot>;

/**
 * Normalized database schema snapshot for parity comparison — the single
 * source of truth for the snapshot shape across the introspection query
 * (`query_schema_snapshot`), the diff comparator (`testing/schema_parity.ts`), and
 * the cross-impl RPC action's wire validator (`testing/cross_backend/testing_reset_actions.ts`).
 *
 * All fields are deterministically ordered on capture so structural equality
 * via `JSON.stringify` or per-key comparison yields stable results.
 */
export const SchemaSnapshot = strip_object({
	/** Tables keyed by name. */
	tables: record(TableSnapshot),
	/** Sequences keyed by name. */
	sequences: record(SequenceSnapshot),
	/** Enum types (`CREATE TYPE ... AS ENUM`) keyed by name; labels in declared order. */
	enums: record(EnumTypeSnapshot)
});
export type SchemaSnapshot = Infer<typeof SchemaSnapshot>;

/**
 * A single `schema_version` tracker row — the migration-identity primitive.
 *
 * Where `SchemaSnapshot` is provenance-agnostic (it captures the resulting
 * tables and deliberately *excludes* the tracker), this **is** the tracker:
 * the `(namespace, name, sequence, checksum)` the migration runner records per
 * applied migration. `sequence` carries order; `name` carries identity (the PK is
 * `(namespace, name)`); `checksum` is the text the row is accepted as. The cross-impl gate diffs these between the two
 * bootstrapped spines so a migration-name or partitioning drift — invisible
 * to the schema snapshot — is a gated fact, not a latent interop break.
 */
export const MigrationTrackerEntry = strip_object({
	/** Migration namespace (e.g. `fuz_auth`, `fuz_cell`). */
	namespace: string,
	/** Migration name within the namespace (e.g. `full_cell_schema`). */
	name: string,
	/** Per-namespace apply order, starting at 0. */
	sequence: pipe(number, safe_integer),
	/** The `migration_checksum` of the text it's accepted as, `null` on a row recorded without one. */
	checksum: nullable(string)
});
export type MigrationTrackerEntry = Infer<typeof MigrationTrackerEntry>;

/**
 * The full `schema_version` tracker as a deterministically-ordered list,
 * wrapped in an object so it round-trips cleanly as a JSON-RPC result.
 * Sorted by `(namespace, sequence)` on capture.
 */
export const MigrationTracker = strip_object({
	entries: array(MigrationTrackerEntry)
});
export type MigrationTracker = Infer<typeof MigrationTracker>;

/**
 * Read every `schema_version` row into a deterministic `MigrationTracker`.
 *
 * The migration-identity twin of `query_schema_snapshot`: that captures the
 * resulting schema (and excludes this tracker); this captures the tracker
 * rows themselves, so the cross-impl gate can assert the two spines record
 * byte-identical migration identity. A tracker without the `checksum` column
 * reads as holding none.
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

/** Filter options for `query_schema_snapshot`. */
export interface QuerySchemaSnapshotOptions {
	/**
	 * Schema name to introspect — defaults to `'public'`. Single-schema only;
	 * cross-schema introspection isn't a current need.
	 */
	readonly schema?: string;
	/**
	 * Tables to exclude from the snapshot. The `schema_version` migration
	 * tracker is always excluded — it's framework bookkeeping created by the
	 * migration runner, identical across impls, and not part of any
	 * consumer's domain schema.
	 */
	readonly exclude_tables?: ReadonlyArray<string>;
	/**
	 * Take the snapshot on pglet even though it holds indexes. Default `false`:
	 * pglet's `pg_indexes.indexdef` omits index modifiers (sort direction,
	 * `NULLS` placement, operator classes, `NULLS NOT DISTINCT`), so the
	 * snapshot's index definitions cannot be compared with another engine's,
	 * and do not tell two pglet schemas apart when they differ only in a
	 * modifier. Pass `true` only where no index definition is compared —
	 * reading tables, columns, constraints, sequences or enums off the
	 * snapshot. No effect on PostgreSQL or PGlite.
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
 * Introspect a live database into a deterministic `SchemaSnapshot`.
 *
 * Reads `information_schema` and `pg_catalog` to capture tables, columns,
 * indexes, constraints, and sequences.
 *
 * The `schema_version` migration tracker never appears in the `tables`
 * field — it's framework bookkeeping created by the migration runner,
 * identical across consumers, and would only add noise.
 *
 * @param db - the database to introspect
 * @param options - schema, table excludes, and the pglet opt-in
 * @returns the snapshot, every collection sorted
 * @throws Error on pglet when the snapshot holds an index and `accept_pglet_index_definitions` is not set — its index definitions omit modifiers, so a comparison built on them is wrong in both directions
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

	// Columns — batched in one query, grouped client-side. udt_name
	// distinguishes int4 from int8 (SERIAL vs BIGSERIAL).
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
	// Skip NOT NULL constraints (`contype = 'n'`): a named `pg_constraint` row
	// per NOT NULL column is something an engine may or may not catalog
	// (PostgreSQL 18, PGlite 0.5 and pglet 0.1 each do), and nullability is
	// already captured per-column by `is_nullable` — including the rows would
	// report an engine-cataloging difference as drift between two backends.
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
