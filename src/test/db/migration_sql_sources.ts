/**
 * Where the spine's migration SQL lives: one directory of `<name>.sql` files a
 * namespace, the module `migration_sql.gen.ts` writes from it, and the Rust
 * crate directory holding the byte-identical copies.
 *
 * @module
 */

/** One spine namespace's migration SQL. Paths are relative to their repo's root. */
export interface MigrationSqlSource {
	readonly namespace: string;
	/** The directory of `<name>.sql` files. */
	readonly dir: string;
	/** The generated module holding their texts. */
	readonly module: string;
	/** The const the generated module exports. */
	readonly export_name: string;
	/** The Rust copies' directory, relative to the Cargo workspace. */
	readonly rust_dir: string;
}

/** Every reserved namespace's source, in chain order. */
export const MIGRATION_SQL_SOURCES: ReadonlyArray<MigrationSqlSource> = [
	{
		namespace: 'fuz_auth',
		dir: 'src/lib/auth/migrations',
		module: 'src/lib/auth/auth_migration_sql.ts',
		export_name: 'AUTH_MIGRATION_SQL',
		rust_dir: 'crates/fuz_auth/src/migrations'
	},
	{
		namespace: 'fuz_cell',
		dir: 'src/lib/db/cell_migrations',
		module: 'src/lib/db/cell_migration_sql.ts',
		export_name: 'CELL_MIGRATION_SQL',
		rust_dir: 'crates/fuz_cell/src/migrations'
	},
	{
		namespace: 'fuz_facts',
		dir: 'src/lib/db/fact_migrations',
		module: 'src/lib/db/fact_migration_sql.ts',
		export_name: 'FACT_MIGRATION_SQL',
		rust_dir: 'crates/fuz_fact/src/migrations'
	}
];
