/**
 * The read behind `actor_lookup` (`auth/actor_lookup_action_specs.ts`).
 *
 * @module
 */

import type { Uuid } from '../primitive_schemas.ts';

import type { QueryDeps } from '../db/query_deps.ts';

/** A resolved actor, before the action trims or drops a blank `display_name`. */
export interface ActorLookupRow {
	id: Uuid;
	username: string;
	display_name: string | null;
}

/**
 * Resolve actor ids to their account's username and their own name, in no particular order.
 *
 * An actor that is gone or soft-deleted, or whose account is soft-deleted, is left out. A
 * repeated id gives one row.
 *
 * @param ids - not capped here: the action's schema does it (`ACTOR_LOOKUP_IDS_MAX`)
 */
export const query_actors_by_ids = async (
	deps: QueryDeps,
	ids: ReadonlyArray<Uuid>
): Promise<Array<ActorLookupRow>> => {
	if (ids.length === 0) return [];
	return deps.db.query<ActorLookupRow>(
		`SELECT act.id, a.username, act.name AS display_name
		 FROM actor act
		 JOIN account a ON a.id = act.account_id
		 WHERE act.id = ANY($1)
		   AND act.deleted_at IS NULL
		   AND a.deleted_at IS NULL`,
		[ids]
	);
};
