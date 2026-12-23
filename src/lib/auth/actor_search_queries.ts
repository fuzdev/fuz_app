/**
 * The read behind `actor_search` (`auth/actor_search_action_specs.ts`), and whom it may reach.
 *
 * @module
 */

import type { Uuid } from '../primitive_schemas.ts';

import type { QueryDeps } from '../db/query_deps.ts';
import type { ActorLookupRow } from './actor_lookup_queries.ts';
import { role_grant_live_sql } from './role_grant_sql.ts';

/**
 * Whose actors a search may return. `kind` says it outright, so an empty `scope_ids` matches
 * no one and can't be read as everyone.
 *
 * - `all`: every actor.
 * - `scopes`: the actors holding an active role grant on one of `scope_ids`.
 * - `held_scopes`: the actors holding one on a scope where an active actor of `account_id`
 *   also holds one. The account's grants are checked in the search's own statement, so a revoke
 *   can't land between the check and the read.
 *
 * `all` and `scopes` are for an admin alone, which the query doesn't check.
 *
 * A scope is matched by `scope_id` alone, so a grant of any role counts, on either side.
 * Twin of the Rust `ActorSearchReach` (`fuz_auth/src/actor_search_queries.rs`).
 */
export type ActorSearchReach =
	| { readonly kind: 'all' }
	| { readonly kind: 'scopes'; readonly scope_ids: ReadonlyArray<Uuid> }
	| {
			readonly kind: 'held_scopes';
			readonly account_id: Uuid;
			/** Narrows the held scopes to these; omitted is all of them. */
			readonly scope_ids?: ReadonlyArray<Uuid>;
	  };

export interface ActorSearchQueryInput {
	/**
	 * The prefix, matched case-insensitively. `%` and `_` in it are literal, so don't escape
	 * them. An empty one matches every name: the action's schema refuses it, not the query.
	 */
	query: string;
	reach: ActorSearchReach;
	/** Most rows to return. Not capped here: the action's schema does it (`ACTOR_SEARCH_LIMIT_MAX`). */
	limit: number;
}

/**
 * Escape the `LIKE` wildcards `%` and `_`, and `\` itself, so a query can't widen its prefix
 * match. The `LIKE` must declare `ESCAPE '\'`.
 */
const escape_like_pattern = (s: string): string => s.replace(/[\\%_]/g, '\\$&');

/**
 * Search the names of live actors by prefix, within `reach`. A soft-deleted actor, or one of a
 * soft-deleted account, is never returned.
 *
 * One row an actor, ordered by name and then id. Names compare under the database's collation.
 */
export const query_actor_search = async (
	deps: QueryDeps,
	input: ActorSearchQueryInput
): Promise<Array<ActorLookupRow>> => {
	const { reach, limit } = input;
	const escaped_prefix = escape_like_pattern(input.query.toLowerCase());

	if (reach.kind === 'all') {
		return deps.db.query<ActorLookupRow>(
			`SELECT act.id, a.username, act.name AS display_name
			 FROM actor act
			 JOIN account a ON a.id = act.account_id
			 WHERE act.deleted_at IS NULL
			   AND a.deleted_at IS NULL
			   AND LOWER(act.name) LIKE $1 || '%' ESCAPE '\\'
			 ORDER BY display_name, id
			 LIMIT $2`,
			[escaped_prefix, limit]
		);
	}

	const params: Array<unknown> = [escaped_prefix, limit];
	// Which scopes the searched actor's grant may be on.
	const in_reach: Array<string> = [];
	if (reach.kind === 'held_scopes') {
		params.push(reach.account_id);
		in_reach.push(`rg.scope_id IN (
		     SELECT own_rg.scope_id
		     FROM role_grant own_rg
		     JOIN actor own_act ON own_act.id = own_rg.actor_id
		     JOIN account own_a ON own_a.id = own_act.account_id
		     WHERE own_a.id = $${params.length}
		       AND own_rg.scope_id IS NOT NULL
		       AND ${role_grant_live_sql('own_rg', 'own_act', 'own_a')}
		   )`);
	}
	if (reach.scope_ids !== undefined) {
		params.push(reach.scope_ids);
		in_reach.push(`rg.scope_id = ANY($${params.length})`);
	}

	// DISTINCT collapses actors holding multiple matching role_grants in the
	// scope set into one row. ORDER BY must reference SELECT-listed columns
	// under DISTINCT, so we sort by the `display_name` alias rather than
	// `LOWER(act.name)`.
	return deps.db.query<ActorLookupRow>(
		`SELECT DISTINCT act.id, a.username, act.name AS display_name
		 FROM actor act
		 JOIN account a ON a.id = act.account_id
		 JOIN role_grant rg ON rg.actor_id = act.id
		 WHERE ${role_grant_live_sql('rg', 'act', 'a')}
		   AND LOWER(act.name) LIKE $1 || '%' ESCAPE '\\'
		   AND ${in_reach.join(' AND ')}
		 ORDER BY display_name, id
		 LIMIT $2`,
		params
	);
};
