/**
 * Unit tests for the cross-impl schema-parity diff + format helpers.
 *
 * Covers every `SchemaDiff` kind via minimal hand-built snapshots — the
 * per-field tests under `column_field_differs` also act as a coverage
 * check on `COLUMN_FIELDS`: if a member is missing from the iteration
 * set, the corresponding field-drift test produces zero diffs and fails.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import {
	assert_schema_snapshots_equal,
	diff_schema_snapshots,
	format_schema_diffs,
	assert_migration_trackers_equal,
	diff_migration_trackers
} from '#lib/testing/schema_parity.ts';
import type {
	ColumnSnapshot,
	MigrationTracker,
	SchemaSnapshot,
	TableSnapshot
} from '#lib/testing/schema_introspect.ts';

const create_column = (overrides: Partial<ColumnSnapshot> = {}): ColumnSnapshot => ({
	data_type: 'text',
	udt_name: 'text',
	is_nullable: false,
	column_default: null,
	is_identity: false,
	collation_name: null,
	...overrides
});

const create_table = (overrides: Partial<TableSnapshot> = {}): TableSnapshot => ({
	columns: {},
	indexes: [],
	constraints: [],
	...overrides
});

const create_snapshot = (overrides: Partial<SchemaSnapshot> = {}): SchemaSnapshot => ({
	tables: {},
	sequences: {},
	enums: {},
	...overrides
});

describe('diff_schema_snapshots', () => {
	test('empty snapshots produce no diff', () => {
		const diffs = diff_schema_snapshots(create_snapshot(), create_snapshot());
		assert.deepStrictEqual(diffs, []);
	});

	test('matching snapshots produce no diff', () => {
		const snap = create_snapshot({
			tables: { foo: create_table({ columns: { id: create_column() } }) },
			sequences: { foo_id_seq: { data_type: 'bigint' } }
		});
		const diffs = diff_schema_snapshots(snap, snap);
		assert.deepStrictEqual(diffs, []);
	});

	test('table_only_in (both sides)', () => {
		const diffs = diff_schema_snapshots(
			create_snapshot({ tables: { foo: create_table() } }),
			create_snapshot({ tables: { bar: create_table() } })
		);
		assert.deepStrictEqual(diffs, [
			{ kind: 'table_only_in', where: 'b', table: 'bar' },
			{ kind: 'table_only_in', where: 'a', table: 'foo' }
		]);
	});

	test('column_only_in (both sides)', () => {
		const diffs = diff_schema_snapshots(
			create_snapshot({ tables: { foo: create_table({ columns: { a: create_column() } }) } }),
			create_snapshot({ tables: { foo: create_table({ columns: { b: create_column() } }) } })
		);
		assert.deepStrictEqual(diffs, [
			{ kind: 'column_only_in', where: 'a', table: 'foo', column: 'a' },
			{ kind: 'column_only_in', where: 'b', table: 'foo', column: 'b' }
		]);
	});

	// Per-field column diffs — also acts as an exhaustiveness check on
	// COLUMN_FIELDS. A member missing from the iteration set produces zero
	// diffs and fails the corresponding test below.
	test('column_field_differs: data_type', () => {
		const diffs = diff_schema_snapshots(
			create_snapshot({
				tables: { t: create_table({ columns: { c: create_column({ data_type: 'integer' }) } }) }
			}),
			create_snapshot({
				tables: { t: create_table({ columns: { c: create_column({ data_type: 'bigint' }) } }) }
			})
		);
		assert.strictEqual(diffs.length, 1);
		assert.deepStrictEqual(diffs[0], {
			kind: 'column_field_differs',
			table: 't',
			column: 'c',
			field: 'data_type',
			a: 'integer',
			b: 'bigint'
		});
	});

	test('column_field_differs: udt_name (catches SERIAL vs BIGSERIAL)', () => {
		const diffs = diff_schema_snapshots(
			create_snapshot({
				tables: { t: create_table({ columns: { c: create_column({ udt_name: 'int4' }) } }) }
			}),
			create_snapshot({
				tables: { t: create_table({ columns: { c: create_column({ udt_name: 'int8' }) } }) }
			})
		);
		assert.strictEqual(diffs.length, 1);
		assert.strictEqual(diffs[0]?.kind, 'column_field_differs');
		assert.strictEqual(diffs[0]!.kind === 'column_field_differs' && diffs[0].field, 'udt_name');
	});

	test('column_field_differs: is_nullable', () => {
		const diffs = diff_schema_snapshots(
			create_snapshot({
				tables: { t: create_table({ columns: { c: create_column({ is_nullable: true }) } }) }
			}),
			create_snapshot({
				tables: { t: create_table({ columns: { c: create_column({ is_nullable: false }) } }) }
			})
		);
		assert.strictEqual(diffs.length, 1);
		assert.strictEqual(diffs[0]?.kind, 'column_field_differs');
		assert.strictEqual(diffs[0]!.kind === 'column_field_differs' && diffs[0].field, 'is_nullable');
	});

	test('column_field_differs: column_default', () => {
		const diffs = diff_schema_snapshots(
			create_snapshot({
				tables: { t: create_table({ columns: { c: create_column({ column_default: null }) } }) }
			}),
			create_snapshot({
				tables: { t: create_table({ columns: { c: create_column({ column_default: 'NOW()' }) } }) }
			})
		);
		assert.strictEqual(diffs.length, 1);
		assert.strictEqual(diffs[0]?.kind, 'column_field_differs');
		assert.strictEqual(
			diffs[0]!.kind === 'column_field_differs' && diffs[0].field,
			'column_default'
		);
	});

	test('column_field_differs: is_identity', () => {
		const diffs = diff_schema_snapshots(
			create_snapshot({
				tables: { t: create_table({ columns: { c: create_column({ is_identity: false }) } }) }
			}),
			create_snapshot({
				tables: { t: create_table({ columns: { c: create_column({ is_identity: true }) } }) }
			})
		);
		assert.strictEqual(diffs.length, 1);
		assert.strictEqual(diffs[0]?.kind, 'column_field_differs');
		assert.strictEqual(diffs[0]!.kind === 'column_field_differs' && diffs[0].field, 'is_identity');
	});

	test('column_field_differs: collation_name', () => {
		const diffs = diff_schema_snapshots(
			create_snapshot({
				tables: { t: create_table({ columns: { c: create_column({ collation_name: 'C' }) } }) }
			}),
			create_snapshot({
				tables: { t: create_table({ columns: { c: create_column({ collation_name: null }) } }) }
			})
		);
		assert.strictEqual(diffs.length, 1);
		assert.strictEqual(
			diffs[0]!.kind === 'column_field_differs' && diffs[0].field,
			'collation_name'
		);
	});

	test('index_only_in (both sides)', () => {
		const a_only_idx = { name: 'idx_a', definition: 'CREATE INDEX idx_a ON t (x)' };
		const b_only_idx = { name: 'idx_b', definition: 'CREATE INDEX idx_b ON t (y)' };
		const diffs = diff_schema_snapshots(
			create_snapshot({ tables: { t: create_table({ indexes: [a_only_idx] }) } }),
			create_snapshot({ tables: { t: create_table({ indexes: [b_only_idx] }) } })
		);
		assert.deepStrictEqual(diffs, [
			{ kind: 'index_only_in', where: 'a', table: 't', index: 'idx_a' },
			{ kind: 'index_only_in', where: 'b', table: 't', index: 'idx_b' }
		]);
	});

	test('index_definition_differs', () => {
		const diffs = diff_schema_snapshots(
			create_snapshot({
				tables: {
					t: create_table({ indexes: [{ name: 'idx', definition: 'CREATE INDEX idx ON t (x)' }] })
				}
			}),
			create_snapshot({
				tables: {
					t: create_table({ indexes: [{ name: 'idx', definition: 'CREATE INDEX idx ON t (y)' }] })
				}
			})
		);
		assert.deepStrictEqual(diffs, [
			{
				kind: 'index_definition_differs',
				table: 't',
				index: 'idx',
				a: 'CREATE INDEX idx ON t (x)',
				b: 'CREATE INDEX idx ON t (y)'
			}
		]);
	});

	test('constraint_only_in (both sides)', () => {
		const a_only = { name: 'pk_a', type: 'PRIMARY KEY', definition: 'PRIMARY KEY (a)' };
		const b_only = { name: 'pk_b', type: 'PRIMARY KEY', definition: 'PRIMARY KEY (b)' };
		const diffs = diff_schema_snapshots(
			create_snapshot({ tables: { t: create_table({ constraints: [a_only] }) } }),
			create_snapshot({ tables: { t: create_table({ constraints: [b_only] }) } })
		);
		assert.deepStrictEqual(diffs, [
			{ kind: 'constraint_only_in', where: 'a', table: 't', constraint: 'pk_a' },
			{ kind: 'constraint_only_in', where: 'b', table: 't', constraint: 'pk_b' }
		]);
	});

	test('constraint_differs by type', () => {
		const diffs = diff_schema_snapshots(
			create_snapshot({
				tables: {
					t: create_table({
						constraints: [{ name: 'c', type: 'PRIMARY KEY', definition: 'PRIMARY KEY (x)' }]
					})
				}
			}),
			create_snapshot({
				tables: {
					t: create_table({
						constraints: [{ name: 'c', type: 'UNIQUE', definition: 'UNIQUE (x)' }]
					})
				}
			})
		);
		assert.strictEqual(diffs.length, 1);
		assert.strictEqual(diffs[0]?.kind, 'constraint_differs');
	});

	test('constraint_differs by definition', () => {
		const diffs = diff_schema_snapshots(
			create_snapshot({
				tables: {
					t: create_table({
						constraints: [{ name: 'c', type: 'CHECK', definition: 'CHECK (x > 0)' }]
					})
				}
			}),
			create_snapshot({
				tables: {
					t: create_table({
						constraints: [{ name: 'c', type: 'CHECK', definition: 'CHECK (x >= 0)' }]
					})
				}
			})
		);
		assert.strictEqual(diffs.length, 1);
		assert.strictEqual(diffs[0]?.kind, 'constraint_differs');
	});

	test('sequence_only_in (both sides)', () => {
		const diffs = diff_schema_snapshots(
			create_snapshot({ sequences: { seq_a: { data_type: 'bigint' } } }),
			create_snapshot({ sequences: { seq_b: { data_type: 'bigint' } } })
		);
		assert.deepStrictEqual(diffs, [
			{ kind: 'sequence_only_in', where: 'a', sequence: 'seq_a' },
			{ kind: 'sequence_only_in', where: 'b', sequence: 'seq_b' }
		]);
	});

	test('sequence_data_type_differs (catches SERIAL vs BIGSERIAL on the sequence)', () => {
		const diffs = diff_schema_snapshots(
			create_snapshot({ sequences: { seq: { data_type: 'integer' } } }),
			create_snapshot({ sequences: { seq: { data_type: 'bigint' } } })
		);
		assert.deepStrictEqual(diffs, [
			{ kind: 'sequence_data_type_differs', sequence: 'seq', a: 'integer', b: 'bigint' }
		]);
	});

	test('enum_only_in (both sides)', () => {
		const diffs = diff_schema_snapshots(
			create_snapshot({ enums: { enum_a: { labels: ['x'] } } }),
			create_snapshot({ enums: { enum_b: { labels: ['y'] } } })
		);
		assert.deepStrictEqual(diffs, [
			{ kind: 'enum_only_in', where: 'a', enum_name: 'enum_a' },
			{ kind: 'enum_only_in', where: 'b', enum_name: 'enum_b' }
		]);
	});

	test('enum_labels_differ (added/removed label — catches cell_visibility drift)', () => {
		const diffs = diff_schema_snapshots(
			create_snapshot({ enums: { cell_visibility: { labels: ['private', 'public'] } } }),
			create_snapshot({
				enums: { cell_visibility: { labels: ['private', 'public', 'restricted'] } }
			})
		);
		assert.deepStrictEqual(diffs, [
			{
				kind: 'enum_labels_differ',
				enum_name: 'cell_visibility',
				a: ['private', 'public'],
				b: ['private', 'public', 'restricted']
			}
		]);
	});

	test('enum_labels_differ (reorder — label order is significant)', () => {
		const diffs = diff_schema_snapshots(
			create_snapshot({ enums: { e: { labels: ['a', 'b'] } } }),
			create_snapshot({ enums: { e: { labels: ['b', 'a'] } } })
		);
		assert.strictEqual(diffs.length, 1);
		assert.strictEqual(diffs[0]?.kind, 'enum_labels_differ');
	});

	test('matching enum labels produce no diff', () => {
		const snap = create_snapshot({ enums: { cell_visibility: { labels: ['private', 'public'] } } });
		assert.deepStrictEqual(diff_schema_snapshots(snap, snap), []);
	});

	test('multi-field column drift emits one diff per field', () => {
		const diffs = diff_schema_snapshots(
			create_snapshot({
				tables: {
					t: create_table({
						columns: {
							c: create_column({
								data_type: 'integer',
								udt_name: 'int4',
								is_nullable: false
							})
						}
					})
				}
			}),
			create_snapshot({
				tables: {
					t: create_table({
						columns: {
							c: create_column({
								data_type: 'bigint',
								udt_name: 'int8',
								is_nullable: true
							})
						}
					})
				}
			})
		);
		assert.strictEqual(diffs.length, 3);
		const fields = diffs
			.filter((d) => d.kind === 'column_field_differs')

			.map((d) => (d.kind === 'column_field_differs' ? d.field : null));
		// eslint-disable-next-line @typescript-eslint/require-array-sort-compare
		assert.deepStrictEqual(fields.sort(), ['data_type', 'is_nullable', 'udt_name']);
	});

	test('diffs emit in documented order: tables → sequences', () => {
		// Mixed drift across tables + sequences + multiple tables to verify the
		// sub-orderings (tables sorted, sub-diffs grouped per table).
		const a = create_snapshot({
			tables: {
				zebra: create_table({ columns: { id: create_column() } }),
				alpha: create_table({ columns: { x: create_column({ data_type: 'text' }) } })
			},
			sequences: { seq_z: { data_type: 'bigint' } }
		});
		const b = create_snapshot({
			tables: {
				alpha: create_table({ columns: { x: create_column({ data_type: 'integer' }) } }),
				bravo: create_table({ columns: { y: create_column() } })
			},
			sequences: { seq_a: { data_type: 'bigint' } }
		});
		const diff_kinds = diff_schema_snapshots(a, b).map((d) => d.kind);
		// Tables in sorted order: alpha (column_field_differs), bravo (table_only_in),
		// then zebra (table_only_in). Sequences last.
		assert.strictEqual(diff_kinds[0], 'column_field_differs'); // alpha
		assert.strictEqual(diff_kinds[1], 'table_only_in'); // bravo
		assert.strictEqual(diff_kinds[2], 'table_only_in'); // zebra
		// Sequences appear after the tables block.
		assert.ok(diff_kinds.lastIndexOf('sequence_only_in') > diff_kinds.indexOf('table_only_in'));
	});
});

describe('diff_schema_snapshots over names an object inherits', () => {
	const name = 'constructor';

	test('a table on one side is table_only_in', () => {
		const other = create_snapshot({ tables: { [name]: create_table() } });
		assert.deepStrictEqual(diff_schema_snapshots(create_snapshot(), other), [
			{ kind: 'table_only_in', where: 'b', table: name }
		]);
		assert.deepStrictEqual(diff_schema_snapshots(other, create_snapshot()), [
			{ kind: 'table_only_in', where: 'a', table: name }
		]);
	});

	test('a column on one side is column_only_in', () => {
		const bare = create_snapshot({ tables: { t: create_table() } });
		const other = create_snapshot({
			tables: { t: create_table({ columns: { [name]: create_column() } }) }
		});
		assert.deepStrictEqual(diff_schema_snapshots(bare, other), [
			{ kind: 'column_only_in', where: 'b', table: 't', column: name }
		]);
	});

	test('a sequence on one side is sequence_only_in', () => {
		const other = create_snapshot({ sequences: { [name]: { data_type: 'bigint' } } });
		assert.deepStrictEqual(diff_schema_snapshots(create_snapshot(), other), [
			{ kind: 'sequence_only_in', where: 'b', sequence: name }
		]);
	});

	test('an enum on one side is enum_only_in', () => {
		const other = create_snapshot({ enums: { [name]: { labels: ['a'] } } });
		assert.deepStrictEqual(diff_schema_snapshots(create_snapshot(), other), [
			{ kind: 'enum_only_in', where: 'b', enum_name: name }
		]);
	});
});

describe('format_schema_diffs', () => {
	test('empty diffs render an empty string', () => {
		assert.strictEqual(format_schema_diffs([]), '');
	});

	test('default labels are a / b', () => {
		const rendered = format_schema_diffs([
			{ kind: 'table_only_in', where: 'a', table: 'foo' },
			{ kind: 'table_only_in', where: 'b', table: 'bar' }
		]);
		assert.match(rendered, /only in a/);
		assert.match(rendered, /only in b/);
	});

	test('custom labels flow through', () => {
		const rendered = format_schema_diffs(
			[{ kind: 'sequence_data_type_differs', sequence: 'seq', a: 'integer', b: 'bigint' }],
			{ a: 'ts', b: 'rust' }
		);
		assert.match(rendered, /ts=integer/);
		assert.match(rendered, /rust=bigint/);
	});

	test('renders a representative drift mix', () => {
		const rendered = format_schema_diffs(
			[
				{ kind: 'table_only_in', where: 'a', table: 'foo' },
				{
					kind: 'column_field_differs',
					table: 't',
					column: 'seq',
					field: 'udt_name',
					a: 'int4',
					b: 'int8'
				},
				{
					kind: 'index_definition_differs',
					table: 't',
					index: 'idx',
					a: 'CREATE INDEX idx ON t (x)',
					b: 'CREATE INDEX idx ON t (y)'
				}
			],
			{ a: 'ts', b: 'rust' }
		);
		assert.match(rendered, /table foo only in ts/);
		assert.match(rendered, /t\.seq udt_name differs: ts="int4", rust="int8"/);
		assert.match(rendered, /index idx on t differs/);
	});

	test('renders enum drift with both label sets', () => {
		const rendered = format_schema_diffs(
			[
				{ kind: 'enum_only_in', where: 'b', enum_name: 'mood' },
				{
					kind: 'enum_labels_differ',
					enum_name: 'cell_visibility',
					a: ['private', 'public'],
					b: ['private', 'public', 'restricted']
				}
			],
			{ a: 'ts', b: 'rust' }
		);
		assert.match(rendered, /enum mood only in rust/);
		assert.match(rendered, /enum cell_visibility labels differ/);
		assert.match(rendered, /restricted/);
	});
});

describe('assert_schema_snapshots_equal', () => {
	test('no-op when snapshots match', () => {
		assert.doesNotThrow(() => assert_schema_snapshots_equal(create_snapshot(), create_snapshot()));
	});

	test('throws with both labels and the diff count', () => {
		try {
			assert_schema_snapshots_equal(
				create_snapshot({ tables: { foo: create_table() } }),
				create_snapshot(),
				{ a: 'ts', b: 'rust' }
			);
			assert.fail('expected throw');
		} catch (err) {
			assert.ok(err instanceof Error);
			assert.match(err.message, /1 diff\(s\) between ts and rust/);
			assert.match(err.message, /table foo only in ts/);
		}
	});
});

// The full spine tracker both twin spines must record byte-identically.
const spine_tracker: MigrationTracker = {
	entries: [
		{ namespace: 'fuz_auth', name: 'full_auth_schema', sequence: 0, checksum: 'a0' },
		{
			namespace: 'fuz_auth',
			name: 'role_grant_offer_and_scoped_role_grants',
			sequence: 1,
			checksum: 'a1'
		},
		{ namespace: 'fuz_cell', name: 'full_cell_schema', sequence: 0, checksum: 'c0' },
		{ namespace: 'fuz_facts', name: 'full_fact_schema', sequence: 0, checksum: 'f0' }
	]
};

describe('diff_migration_trackers', () => {
	test('identical trackers produce no diff', () => {
		assert.deepStrictEqual(diff_migration_trackers(spine_tracker, spine_tracker), []);
	});

	test('order-insensitive — keyed on (namespace, name), not array position', () => {
		const reordered: MigrationTracker = { entries: [...spine_tracker.entries].reverse() };
		assert.deepStrictEqual(diff_migration_trackers(spine_tracker, reordered), []);
	});

	// One spine names the cell migration `cell_v0`, the other `full_cell_schema`. The
	// schema is identical, but the `(namespace, name)` PK differs, so the row
	// appears `only_in` each side — a real interop break the snapshot gate
	// (which excludes `schema_version`) cannot see.
	test('a migration-name divergence surfaces as two row_only_in diffs', () => {
		const renamed: MigrationTracker = {
			entries: spine_tracker.entries.map((e) =>
				e.namespace === 'fuz_cell' ? { ...e, name: 'cell_v0' } : e
			)
		};
		// Sorted by (namespace, name): `cell_v0` (only in b) precedes
		// `full_cell_schema` (only in a) lexically.
		const diffs = diff_migration_trackers(spine_tracker, renamed);
		assert.deepStrictEqual(diffs, [
			{ kind: 'tracker_row_only_in', where: 'b', namespace: 'fuz_cell', name: 'cell_v0' },
			{ kind: 'tracker_row_only_in', where: 'a', namespace: 'fuz_cell', name: 'full_cell_schema' }
		]);
	});

	// The partitioning drift: one spine bundles the fact DDL into `fuz_cell`,
	// the other isolates it in `fuz_facts`. The isolating side has a row the
	// bundling side lacks.
	test('a missing namespace row surfaces as row_only_in', () => {
		const bundled: MigrationTracker = {
			entries: spine_tracker.entries.filter((e) => e.namespace !== 'fuz_facts')
		};
		const diffs = diff_migration_trackers(spine_tracker, bundled);
		assert.deepStrictEqual(diffs, [
			{
				kind: 'tracker_row_only_in',
				where: 'a',
				namespace: 'fuz_facts',
				name: 'full_fact_schema'
			}
		]);
	});

	test('a sequence divergence on a shared key surfaces as tracker_sequence_differs', () => {
		const shifted: MigrationTracker = {
			entries: spine_tracker.entries.map((e) =>
				e.namespace === 'fuz_auth' && e.name === 'role_grant_offer_and_scoped_role_grants'
					? { ...e, sequence: 2 }
					: e
			)
		};
		const diffs = diff_migration_trackers(spine_tracker, shifted);
		assert.deepStrictEqual(diffs, [
			{
				kind: 'tracker_sequence_differs',
				namespace: 'fuz_auth',
				name: 'role_grant_offer_and_scoped_role_grants',
				a: 1,
				b: 2
			}
		]);
	});
});

describe('diff_migration_trackers checksums', () => {
	const with_cell_checksum = (checksum: string | null): MigrationTracker => ({
		entries: spine_tracker.entries.map((e) => (e.namespace === 'fuz_cell' ? { ...e, checksum } : e))
	});

	test('two texts under one name surface as tracker_checksum_differs', () => {
		assert.deepStrictEqual(diff_migration_trackers(spine_tracker, with_cell_checksum('c1')), [
			{
				kind: 'tracker_checksum_differs',
				namespace: 'fuz_cell',
				name: 'full_cell_schema',
				a: 'c0',
				b: 'c1'
			}
		]);
	});

	test('a checksum one side never recorded differs too, and prints as (none)', () => {
		assert.throws(
			() =>
				assert_migration_trackers_equal(with_cell_checksum(null), spine_tracker, {
					a: 'ts',
					b: 'rust'
				}),
			'  migration fuz_cell/full_cell_schema checksum differs: ts=(none), rust=c0'
		);
	});
});

describe('assert_migration_trackers_equal', () => {
	test('no-op when trackers match', () => {
		assert.doesNotThrow(() => assert_migration_trackers_equal(spine_tracker, spine_tracker));
	});

	test('throws naming the divergent migration', () => {
		const renamed: MigrationTracker = {
			entries: spine_tracker.entries.map((e) =>
				e.namespace === 'fuz_facts' ? { ...e, name: 'facts_v0' } : e
			)
		};
		try {
			assert_migration_trackers_equal(spine_tracker, renamed, { a: 'ts', b: 'rust' });
			assert.fail('expected throw');
		} catch (err) {
			assert.ok(err instanceof Error);
			assert.match(err.message, /Migration-identity parity failed/);
			assert.match(err.message, /fuz_facts\/full_fact_schema only in ts/);
			assert.match(err.message, /fuz_facts\/facts_v0 only in rust/);
		}
	});
});
