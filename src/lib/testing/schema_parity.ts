import './assert_dev_env.ts';

/**
 * Compares two database schemas (`SchemaSnapshot`), or two migration trackers
 * (`MigrationTracker`), such as those a TS and a Rust backend leave after each
 * bootstraps a database of its own. Each pair has a diff function, and an assertion
 * whose message lists every difference.
 *
 * @module
 */

import type {
	ColumnSnapshot,
	EnumTypeSnapshot,
	MigrationTracker,
	SchemaSnapshot,
	SequenceSnapshot,
	TableSnapshot
} from './schema_introspect.ts';

/** One difference between two snapshots. `where` is the side that has the item. */
export type SchemaDiff =
	| { readonly kind: 'table_only_in'; readonly where: 'a' | 'b'; readonly table: string }
	| {
			readonly kind: 'column_only_in';
			readonly where: 'a' | 'b';
			readonly table: string;
			readonly column: string;
	  }
	| {
			readonly kind: 'column_field_differs';
			readonly table: string;
			readonly column: string;
			readonly field: keyof ColumnSnapshot;
			readonly a: unknown;
			readonly b: unknown;
	  }
	| {
			readonly kind: 'index_only_in';
			readonly where: 'a' | 'b';
			readonly table: string;
			readonly index: string;
	  }
	| {
			readonly kind: 'index_definition_differs';
			readonly table: string;
			readonly index: string;
			readonly a: string;
			readonly b: string;
	  }
	| {
			readonly kind: 'constraint_only_in';
			readonly where: 'a' | 'b';
			readonly table: string;
			readonly constraint: string;
	  }
	| {
			readonly kind: 'constraint_differs';
			readonly table: string;
			readonly constraint: string;
			readonly a: { type: string; definition: string };
			readonly b: { type: string; definition: string };
	  }
	| { readonly kind: 'sequence_only_in'; readonly where: 'a' | 'b'; readonly sequence: string }
	| {
			readonly kind: 'sequence_data_type_differs';
			readonly sequence: string;
			readonly a: string;
			readonly b: string;
	  }
	| { readonly kind: 'enum_only_in'; readonly where: 'a' | 'b'; readonly enum_name: string }
	| {
			readonly kind: 'enum_labels_differ';
			readonly enum_name: string;
			readonly a: ReadonlyArray<string>;
			readonly b: ReadonlyArray<string>;
	  };

/** The entry `name` of a snapshot's record, never an inherited member such as `constructor`. */
const get_own = <T>(record: Record<string, T>, name: string): T | undefined =>
	Object.hasOwn(record, name) ? record[name] : undefined;

/**
 * The differences between two snapshots, empty when they agree: tables in name order,
 * each with its columns, indexes and constraints, then sequences, then enum types.
 *
 * Only what `query_schema_snapshot` reads is compared. Differences it can't show
 * include:
 *
 * - a column's position, its length, precision or scale (`varchar(10)`), a generated
 *   column against a plain one, and identity `ALWAYS` against `BY DEFAULT`
 * - a sequence's start, increment and cycle
 * - triggers. A `CONSTRAINT TRIGGER` is compared by name and deferral, not by event or
 *   function.
 * - views, functions and procedures
 * - row-level security, grants, comments, `UNLOGGED` and a table's storage parameters
 * - the `schema_version` rows, which `assert_migration_trackers_equal` compares
 */
export const diff_schema_snapshots = (a: SchemaSnapshot, b: SchemaSnapshot): Array<SchemaDiff> => {
	const diffs: Array<SchemaDiff> = [];

	const all_tables = new Set([...Object.keys(a.tables), ...Object.keys(b.tables)]);
	for (const table of [...all_tables].sort()) {
		const ta = get_own(a.tables, table);
		const tb = get_own(b.tables, table);
		if (!ta) {
			diffs.push({ kind: 'table_only_in', where: 'b', table });
			continue;
		}
		if (!tb) {
			diffs.push({ kind: 'table_only_in', where: 'a', table });
			continue;
		}
		diff_table(table, ta, tb, diffs);
	}

	const all_sequences = new Set([...Object.keys(a.sequences), ...Object.keys(b.sequences)]);
	for (const sequence of [...all_sequences].sort()) {
		const sa = get_own(a.sequences, sequence);
		const sb = get_own(b.sequences, sequence);
		if (!sa) {
			diffs.push({ kind: 'sequence_only_in', where: 'b', sequence });
			continue;
		}
		if (!sb) {
			diffs.push({ kind: 'sequence_only_in', where: 'a', sequence });
			continue;
		}
		diff_sequence(sequence, sa, sb, diffs);
	}

	const all_enums = new Set([...Object.keys(a.enums), ...Object.keys(b.enums)]);
	for (const enum_name of [...all_enums].sort()) {
		const ea = get_own(a.enums, enum_name);
		const eb = get_own(b.enums, enum_name);
		if (!ea) {
			diffs.push({ kind: 'enum_only_in', where: 'b', enum_name });
			continue;
		}
		if (!eb) {
			diffs.push({ kind: 'enum_only_in', where: 'a', enum_name });
			continue;
		}
		diff_enum(enum_name, ea, eb, diffs);
	}

	return diffs;
};

const COLUMN_FIELDS = [
	'data_type',
	'udt_name',
	'is_nullable',
	'column_default',
	'is_identity',
	'collation_name'
] as const satisfies ReadonlyArray<keyof ColumnSnapshot>;

const diff_table = (
	table: string,
	a: TableSnapshot,
	b: TableSnapshot,
	out: Array<SchemaDiff>
): void => {
	const all_columns = new Set([...Object.keys(a.columns), ...Object.keys(b.columns)]);
	for (const column of [...all_columns].sort()) {
		const ca = get_own(a.columns, column);
		const cb = get_own(b.columns, column);
		if (!ca) {
			out.push({ kind: 'column_only_in', where: 'b', table, column });
			continue;
		}
		if (!cb) {
			out.push({ kind: 'column_only_in', where: 'a', table, column });
			continue;
		}
		for (const field of COLUMN_FIELDS) {
			if (ca[field] !== cb[field]) {
				out.push({
					kind: 'column_field_differs',
					table,
					column,
					field,
					a: ca[field],
					b: cb[field]
				});
			}
		}
	}

	const a_indexes = new Map(a.indexes.map((i) => [i.name, i.definition]));
	const b_indexes = new Map(b.indexes.map((i) => [i.name, i.definition]));
	const all_indexes = new Set([...a_indexes.keys(), ...b_indexes.keys()]);
	for (const index of [...all_indexes].sort()) {
		const def_a = a_indexes.get(index);
		const def_b = b_indexes.get(index);
		if (def_a === undefined) {
			out.push({ kind: 'index_only_in', where: 'b', table, index });
			continue;
		}
		if (def_b === undefined) {
			out.push({ kind: 'index_only_in', where: 'a', table, index });
			continue;
		}
		if (def_a !== def_b) {
			out.push({ kind: 'index_definition_differs', table, index, a: def_a, b: def_b });
		}
	}

	const a_constraints = new Map(a.constraints.map((c) => [c.name, c]));
	const b_constraints = new Map(b.constraints.map((c) => [c.name, c]));
	const all_constraints = new Set([...a_constraints.keys(), ...b_constraints.keys()]);
	for (const constraint of [...all_constraints].sort()) {
		const ca = a_constraints.get(constraint);
		const cb = b_constraints.get(constraint);
		if (!ca) {
			out.push({ kind: 'constraint_only_in', where: 'b', table, constraint });
			continue;
		}
		if (!cb) {
			out.push({ kind: 'constraint_only_in', where: 'a', table, constraint });
			continue;
		}
		if (ca.type !== cb.type || ca.definition !== cb.definition) {
			out.push({
				kind: 'constraint_differs',
				table,
				constraint,
				a: { type: ca.type, definition: ca.definition },
				b: { type: cb.type, definition: cb.definition }
			});
		}
	}
};

const diff_sequence = (
	sequence: string,
	a: SequenceSnapshot,
	b: SequenceSnapshot,
	out: Array<SchemaDiff>
): void => {
	if (a.data_type !== b.data_type) {
		out.push({
			kind: 'sequence_data_type_differs',
			sequence,
			a: a.data_type,
			b: b.data_type
		});
	}
};

const diff_enum = (
	enum_name: string,
	a: EnumTypeSnapshot,
	b: EnumTypeSnapshot,
	out: Array<SchemaDiff>
): void => {
	// Labels are an ordered set — compare positionally, so both a missing/extra
	// label and a reorder (a real schema change) surface as drift.
	const differ = a.labels.length !== b.labels.length || a.labels.some((l, i) => l !== b.labels[i]);
	if (differ) {
		out.push({ kind: 'enum_labels_differ', enum_name, a: a.labels, b: b.labels });
	}
};

/** The names of the two sides in printed output, `'a'` and `'b'` by default. */
export interface SchemaDiffLabels {
	readonly a?: string;
	readonly b?: string;
}

/** Render differences as indented text, or `''` for none. */
export const format_schema_diffs = (
	diffs: ReadonlyArray<SchemaDiff>,
	labels: SchemaDiffLabels = {}
): string => {
	if (diffs.length === 0) return '';
	const label_a = labels.a ?? 'a';
	const label_b = labels.b ?? 'b';
	const where_label = (where: 'a' | 'b'): string => (where === 'a' ? label_a : label_b);

	const lines: Array<string> = [];
	for (const d of diffs) {
		switch (d.kind) {
			case 'table_only_in':
				lines.push(`  table ${d.table} only in ${where_label(d.where)}`);
				break;
			case 'column_only_in':
				lines.push(`  ${d.table}.${d.column} only in ${where_label(d.where)}`);
				break;
			case 'column_field_differs':
				lines.push(
					`  ${d.table}.${d.column} ${d.field} differs: ${label_a}=${JSON.stringify(d.a)}, ${
						label_b
					}=${JSON.stringify(d.b)}`
				);
				break;
			case 'index_only_in':
				lines.push(`  index ${d.index} on ${d.table} only in ${where_label(d.where)}`);
				break;
			case 'index_definition_differs':
				lines.push(
					`  index ${d.index} on ${d.table} differs:\n    ${label_a}: ${d.a}\n    ${label_b}: ${
						d.b
					}`
				);
				break;
			case 'constraint_only_in':
				lines.push(`  constraint ${d.constraint} on ${d.table} only in ${where_label(d.where)}`);
				break;
			case 'constraint_differs':
				lines.push(
					`  constraint ${d.constraint} on ${d.table} differs:\n    ${label_a}: ${d.a.type} ${
						d.a.definition
					}\n    ${label_b}: ${d.b.type} ${d.b.definition}`
				);
				break;
			case 'sequence_only_in':
				lines.push(`  sequence ${d.sequence} only in ${where_label(d.where)}`);
				break;
			case 'sequence_data_type_differs':
				lines.push(
					`  sequence ${d.sequence} data_type differs: ${label_a}=${d.a}, ${label_b}=${d.b}`
				);
				break;
			case 'enum_only_in':
				lines.push(`  enum ${d.enum_name} only in ${where_label(d.where)}`);
				break;
			case 'enum_labels_differ':
				lines.push(
					`  enum ${d.enum_name} labels differ: ${label_a}=${JSON.stringify(d.a)}, ${
						label_b
					}=${JSON.stringify(d.b)}`
				);
				break;
			default:
				// Compile-time exhaustiveness — a new SchemaDiff variant without a
				// case here makes `d` non-never and fails type-check.
				d satisfies never;
				break;
		}
	}
	return lines.join('\n');
};

/**
 * Assert that two snapshots agree, as `diff_schema_snapshots` compares them.
 *
 * Bootstrap each backend on an empty database before its snapshot:
 *
 * ```ts
 * // `drop_recreate_db` and `spawn_backend` are the caller's own
 * await drop_recreate_db('app_test');
 * await spawn_backend(ts_config);
 * const snapshot_ts = await query_schema_snapshot(db);
 * await drop_recreate_db('app_test');
 * await spawn_backend(rust_config);
 * const snapshot_rust = await query_schema_snapshot(db);
 * assert_schema_snapshots_equal(snapshot_ts, snapshot_rust, {a: 'ts', b: 'rust'});
 * ```
 *
 * @throws Error listing every difference, with the sides named by `labels`
 */
export const assert_schema_snapshots_equal = (
	a: SchemaSnapshot,
	b: SchemaSnapshot,
	labels: SchemaDiffLabels = {}
): void => {
	const diffs = diff_schema_snapshots(a, b);
	if (diffs.length === 0) return;
	const label_a = labels.a ?? 'a';
	const label_b = labels.b ?? 'b';
	throw new Error(
		`Schema parity failed: ${diffs.length} diff(s) between ${label_a} and ${
			label_b
		}\n${format_schema_diffs(diffs, labels)}`
	);
};

/**
 * One difference between two migration trackers, whose rows are matched by
 * `(namespace, name)`. A migration renamed or moved to another namespace gives a
 * `tracker_row_only_in` for each side.
 */
export type MigrationTrackerDiff =
	| {
			readonly kind: 'tracker_row_only_in';
			readonly where: 'a' | 'b';
			readonly namespace: string;
			readonly name: string;
	  }
	| {
			readonly kind: 'tracker_sequence_differs';
			readonly namespace: string;
			readonly name: string;
			readonly a: number;
			readonly b: number;
	  }
	| {
			readonly kind: 'tracker_checksum_differs';
			readonly namespace: string;
			readonly name: string;
			readonly a: string | null;
			readonly b: string | null;
	  };

const tracker_key = (namespace: string, name: string): string => `${namespace}\0${name}`;

/**
 * The differences between two migration trackers, in `(namespace, name)` order, empty
 * when they agree. A checksum that only one side recorded counts as one.
 */
export const diff_migration_trackers = (
	a: MigrationTracker,
	b: MigrationTracker
): Array<MigrationTrackerDiff> => {
	const diffs: Array<MigrationTrackerDiff> = [];
	const a_by_key = new Map(a.entries.map((e) => [tracker_key(e.namespace, e.name), e]));
	const b_by_key = new Map(b.entries.map((e) => [tracker_key(e.namespace, e.name), e]));
	// each value is the entry of a side that has the row, for its namespace and name
	const by_key = new Map([...a_by_key, ...b_by_key]);
	for (const [key, ref] of [...by_key].sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0))) {
		const ea = a_by_key.get(key);
		const eb = b_by_key.get(key);
		if (!ea) {
			diffs.push({
				kind: 'tracker_row_only_in',
				where: 'b',
				namespace: ref.namespace,
				name: ref.name
			});
			continue;
		}
		if (!eb) {
			diffs.push({
				kind: 'tracker_row_only_in',
				where: 'a',
				namespace: ref.namespace,
				name: ref.name
			});
			continue;
		}
		if (ea.sequence !== eb.sequence) {
			diffs.push({
				kind: 'tracker_sequence_differs',
				namespace: ea.namespace,
				name: ea.name,
				a: ea.sequence,
				b: eb.sequence
			});
		}
		if (ea.checksum !== eb.checksum) {
			diffs.push({
				kind: 'tracker_checksum_differs',
				namespace: ea.namespace,
				name: ea.name,
				a: ea.checksum,
				b: eb.checksum
			});
		}
	}
	return diffs;
};

const format_migration_tracker_diffs = (
	diffs: ReadonlyArray<MigrationTrackerDiff>,
	labels: SchemaDiffLabels = {}
): string => {
	if (diffs.length === 0) return '';
	const label_a = labels.a ?? 'a';
	const label_b = labels.b ?? 'b';
	const lines: Array<string> = [];
	for (const d of diffs) {
		switch (d.kind) {
			case 'tracker_row_only_in':
				lines.push(
					`  migration ${d.namespace}/${d.name} only in ${d.where === 'a' ? label_a : label_b}`
				);
				break;
			case 'tracker_sequence_differs':
				lines.push(
					`  migration ${d.namespace}/${d.name} sequence differs: ${label_a}=${d.a}, ${
						label_b
					}=${d.b}`
				);
				break;
			case 'tracker_checksum_differs':
				lines.push(
					`  migration ${d.namespace}/${d.name} checksum differs: ${label_a}=${
						d.a ?? '(none)'
					}, ${label_b}=${d.b ?? '(none)'}`
				);
				break;
			default:
				d satisfies never;
				break;
		}
	}
	return lines.join('\n');
};

/**
 * Assert that two migration trackers agree, so that either backend can boot on a
 * database the other migrated.
 *
 * `assert_schema_snapshots_equal` can't see this. Two backends can build the same
 * tables from migrations with different names or texts, and the second to boot on a
 * shared database can then refuse it, with a `MigrationError` such as
 * `name-divergence-at-N` or `checksum-mismatch`.
 *
 * @throws Error listing every difference, with the sides named by `labels`
 */
export const assert_migration_trackers_equal = (
	a: MigrationTracker,
	b: MigrationTracker,
	labels: SchemaDiffLabels = {}
): void => {
	const diffs = diff_migration_trackers(a, b);
	if (diffs.length === 0) return;
	const label_a = labels.a ?? 'a';
	const label_b = labels.b ?? 'b';
	throw new Error(
		`Migration-identity parity failed: ${diffs.length} diff(s) between ${label_a} and ${
			label_b
		}\n${format_migration_tracker_diffs(diffs, labels)}`
	);
};
