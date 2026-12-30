/**
 * The tables both spines hold a copy of, shared by the byte compare against
 * the Rust checkout (`conformance_table_copies.cross.test.ts`) and the census
 * that needs no checkout (`conformance_table_census.test.ts`).
 *
 * @module
 */

import { CREDENTIAL_CONFORMANCE_URL } from '#lib/testing/cross_backend/credential_conformance.ts';
import { REQUEST_HEADER_CONFORMANCE_URL } from '#lib/testing/cross_backend/request_header_conformance.ts';
import { REQUEST_TARGET_CONFORMANCE_URL } from '#lib/testing/cross_backend/request_target_conformance.ts';

import { SCOPE_CASES_URL } from '../cell_role_scope_cases.ts';
import migration_sql_hashes from '../db/migration_sql_hashes.json' with { type: 'json' };
import { MIGRATION_SQL_SOURCES } from '../db/migration_sql_sources.ts';

/** A table with a Rust twin: the TS copy, and the Rust copy relative to the Cargo workspace. */
export interface TwinTable {
	readonly name: string;
	readonly ts_url: URL;
	readonly rust_path: string;
}

/**
 * Every table with a Rust twin, compared byte for byte against the Rust
 * checkout. A JSON table beside the cross-backend modules or under `src/test/`,
 * and any `.sql` file, joins here or names its exemption in the
 * census. The migrations' SQL files join by their entry in
 * `../db/migration_sql_hashes.json`.
 */
export const TWIN_TABLES: ReadonlyArray<TwinTable> = [
	{
		name: 'credential_conformance.json',
		ts_url: CREDENTIAL_CONFORMANCE_URL,
		rust_path: 'crates/fuz_testing/src/credential_conformance.json'
	},
	{
		name: 'request_header_conformance.json',
		ts_url: REQUEST_HEADER_CONFORMANCE_URL,
		rust_path: 'crates/fuz_http/src/request_header_conformance.json'
	},
	{
		name: 'request_target_conformance.json',
		ts_url: REQUEST_TARGET_CONFORMANCE_URL,
		rust_path: 'crates/fuz_http/src/request_target_conformance.json'
	},
	{
		name: 'x_accel_corpus.json',
		ts_url: new URL('../server/x_accel_corpus.json', import.meta.url),
		rust_path: 'crates/fuz_fact_serving/tests/fixtures/x_accel_corpus.json'
	},
	{
		name: 'cell_role_scope_cases.json',
		ts_url: SCOPE_CASES_URL,
		rust_path: 'crates/fuz_cell/src/cell_role_scope_cases.json'
	},
	{
		name: 'cell_derived_id_vectors.json',
		ts_url: new URL('../cell_derived_id_vectors.json', import.meta.url),
		rust_path: 'crates/fuz_cell/src/cell_derived_id_vectors.json'
	},
	{
		name: 'find_page_cursor_vectors.json',
		ts_url: new URL('../db/find_page_cursor_vectors.json', import.meta.url),
		rust_path: 'crates/fuz_db/src/find_page_cursor_vectors.json'
	},
	{
		name: 'db_invariants.sql',
		ts_url: new URL('../../lib/testing/db_invariants.sql', import.meta.url),
		rust_path: 'crates/fuz_testing/src/db_invariants.sql'
	},
	{
		name: 'cell_access_fragments.sql',
		ts_url: new URL('../db/cell_access_fragments.sql', import.meta.url),
		rust_path: 'crates/fuz_cell/src/cell_access_fragments.sql'
	},
	{
		name: 'migration_sql_hashes.json',
		ts_url: new URL('../db/migration_sql_hashes.json', import.meta.url),
		rust_path: 'crates/fuz_testing/src/migration_sql_hashes.json'
	},
	...Object.entries(migration_sql_hashes).flatMap(([namespace, hashes]) => {
		const source = MIGRATION_SQL_SOURCES.find((s) => s.namespace === namespace);
		if (!source)
			throw new Error(`migration_sql_hashes.json names no known namespace: ${namespace}`);
		return Object.keys(hashes).map((name) => ({
			name: `${namespace} ${name}.sql`,
			ts_url: new URL(`../../../${source.dir}/${name}.sql`, import.meta.url),
			rust_path: `${source.rust_dir}/${name}.sql`
		}));
	})
];
