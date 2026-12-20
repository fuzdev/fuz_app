/**
 * The vitest tags the `db` project's suites carry, declared in `vite.config.ts`'s
 * `test.tags`: `driver:<name>` on each leg of the four-driver fixture
 * (`create_db_fixture.ts`), `postgres-only` on every suite that runs only on
 * PostgreSQL, and `pglet-gap` on every test that skips itself on pglet. A run
 * selects with `--tags-filter`: `npm run test:cross`'s `db_postgres` step runs
 * `driver:pg || postgres-only`, and a run that wants every leg doing the same
 * work passes `!postgres-only && !pglet-gap`.
 *
 * Vitest-free and import-light, so the vitest config can import it.
 *
 * @module
 */

/** The four-driver fixture's legs, by `DbFactory.name`. */
export const DB_DRIVER_NAMES = ['pglite', 'pg', 'pglet-server', 'pglet-wasm'] as const;

export type DbDriverName = (typeof DB_DRIVER_NAMES)[number];

/** The tag on a suite that runs only on PostgreSQL. */
export const POSTGRES_ONLY_TAG = 'postgres-only';

/**
 * The tag on a test that skips itself at runtime on pglet (a gap pglet has, or
 * one fixed only in a later release): it runs on the other legs, and a run
 * comparing legs drops it so each leg does the same work.
 */
export const PGLET_GAP_TAG = 'pglet-gap';

/** The tag on one leg of the four-driver fixture. */
export const to_driver_tag = (driver: DbDriverName): string => `driver:${driver}`;

/** The declarations `vite.config.ts` gives `test.tags`. */
export const DB_TEST_TAGS: Array<{ name: string; description: string }> = [
	...DB_DRIVER_NAMES.map((driver) => ({
		name: to_driver_tag(driver),
		description: `the ${driver} leg of the four-driver db fixture`
	})),
	{
		name: POSTGRES_ONLY_TAG,
		description:
			'runs only on PostgreSQL (FUZ_TEST_POSTGRES_URL): locks, concurrency and orderings the in-memory drivers cannot show'
	},
	{
		name: PGLET_GAP_TAG,
		description:
			'skips itself on pglet (a gap pglet has): runs on the other legs, and is excluded from runs comparing legs'
	}
];
