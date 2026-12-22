/**
 * `create_db_fixture` — builds the four-driver test fixture (pglite, pg,
 * pglet-server, pglet-wasm) for a migration namespace list and binds
 * `describe_db` over it. Each fixture module (./db_fixture.ts for auth-only,
 * ./cell_db_fixture.ts for the full spine, ./fact_db_fixture.ts for facts
 * alone) calls this once at module load; importing a fixture therefore
 * constructs only that fixture's factories.
 *
 * @module
 */

import type { Db } from '#lib/db/db.ts';
import { run_migrations, type MigrationNamespace } from '#lib/db/migrate.ts';
import {
	create_default_db_factory,
	create_pglet_wasm_factory,
	create_pglite_factory,
	create_pg_factory,
	FUZ_TEST_POSTGRES_URL_ENV,
	log_db_factory_status,
	type DbFactory
} from '#lib/testing/db.ts';
import { create_describe_db, type DescribeDb } from '#lib/testing/describe_db.ts';
import { create_pglet_server_factory } from './db_pglet_server_factory.ts';
import { DB_DRIVER_NAMES, POSTGRES_ONLY_TAG, to_driver_tag } from './db_tags.ts';

/** The four-driver fixture `create_db_fixture` builds. */
export interface DbFixture {
	/**
	 * This fixture's schema on the run's default driver — pglet-wasm, or the
	 * driver `db_default.ts` installs. For the suites that take one
	 * database directly rather than through `describe_db`.
	 */
	default_db_factory: DbFactory;
	/**
	 * All four drivers — pglite, pg, pglet-server, pglet-wasm — in that order,
	 * each tagged `driver:<name>`.
	 */
	db_factories: Array<DbFactory>;
	/** `describe_db(name, fn)` bound to all four factories + the fixture's truncate list. */
	describe_db: DescribeDb;
	/** `create_describe_postgres_only` over the fixture's own truncate list. */
	describe_pg: DescribeDb;
	/**
	 * A `describe_db` over the fixture's pg factory alone, its suites tagged
	 * `driver:pg` and `postgres-only` — the one way a suite binds to PostgreSQL
	 * alone, so `--tags-filter '!postgres-only'` drops every such suite and a run
	 * of the four legs does the same work on each.
	 *
	 * @param truncate_tables - tables to truncate between tests (children first)
	 */
	create_describe_postgres_only: (truncate_tables: Array<string>) => DescribeDb;
}

/**
 * Tag a fixture leg `driver:<name>`, so `--tags-filter` can select its suites.
 *
 * @throws Error when the factory's name is not one of `DB_DRIVER_NAMES`, whose
 *   tags are the ones declared
 */
const tag_driver = (factory: DbFactory): DbFactory => {
	const driver = DB_DRIVER_NAMES.find((name) => name === factory.name);
	if (!driver) throw new Error(`no driver tag is declared for factory '${factory.name}'`);
	return { ...factory, tags: [to_driver_tag(driver)] };
};

/**
 * Build the four-driver fixture for a migration namespace list.
 *
 * pg auto-skips when `FUZ_TEST_POSTGRES_URL` is unset, and creates a database
 * of its own per `create()` named for `suite` when it is set; pglet-server skips when
 * `PGLET_SERVER_BIN` is (pglite and pglet-wasm always run). Every namespace's migrations are idempotent
 * (`CREATE TABLE IF NOT EXISTS`, guarded constraints), so re-running it is safe on
 * any driver.
 *
 * Every `create()` starts from this fixture's schema alone — pglite and
 * pglet-server reset the whole `public` schema first, pg creates a database,
 * and pglet-wasm forks a base migrated with this fixture's `init_schema` — so
 * the fixtures' different schemas never leak into each other — the suites that
 * assert over the *whole* schema (`auth/account_schema.db.test.ts`'s foreign
 * key inventory) depend on that.
 *
 * @param suite - names the fixture's PostgreSQL databases (`create_pg_factory`)
 * @param namespaces - migration namespaces to run, in order
 * @param truncate_tables - tables to truncate between tests (children first)
 * @returns the default-driver factory, the full four-driver list, the bound
 *   `describe_db`, the same over PostgreSQL alone, and its builder
 */
export const create_db_fixture = (
	suite: string,
	namespaces: Array<MigrationNamespace>,
	truncate_tables: Array<string>
): DbFixture => {
	const init_schema = async (db: Db): Promise<void> => {
		await run_migrations(db, namespaces);
	};
	const pg_factory = tag_driver(
		create_pg_factory(init_schema, process.env[FUZ_TEST_POSTGRES_URL_ENV], { suite })
	);
	const db_factories = [
		tag_driver(create_pglite_factory(init_schema)),
		pg_factory,
		tag_driver(create_pglet_server_factory(init_schema)),
		tag_driver(create_pglet_wasm_factory(init_schema))
	];
	log_db_factory_status(db_factories);
	const postgres_only_factory: DbFactory = {
		...pg_factory,
		tags: [to_driver_tag('pg'), POSTGRES_ONLY_TAG]
	};
	const create_describe_postgres_only: DbFixture['create_describe_postgres_only'] = (tables) =>
		create_describe_db(postgres_only_factory, tables);
	return {
		// the suites that take one database directly are not a leg of the matrix, so
		// they follow the run's default driver like every other `create_default_db_factory` site
		default_db_factory: create_default_db_factory(init_schema),
		db_factories,
		describe_db: create_describe_db(db_factories, truncate_tables),
		describe_pg: create_describe_postgres_only(truncate_tables),
		create_describe_postgres_only
	};
};
