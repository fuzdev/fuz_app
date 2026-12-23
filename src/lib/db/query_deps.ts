import type { Db } from './db.ts';

/**
 * The first argument of the `query_*` functions in the `*_queries.ts` modules. A
 * function that needs more takes a type that extends this, such as
 * `ApiTokenQueryDeps`.
 */
export interface QueryDeps {
	db: Db;
}
