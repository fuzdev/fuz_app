/**
 * Prefix-based actor search.
 *
 * Sibling to `auth/actor_lookup_queries.ts` — that resolves a batch of ids to
 * labels; this resolves a partial name to candidate actors. Same row
 * shape (`ActorLookupRow`) so the labels arc on the consumer side stays
 * uniform.
 *
 * Case-insensitive LIKE-prefix on `actor.name` backed by the
 * `idx_actor_name_lower` functional index. LIKE wildcards (`%`, `_`,
 * `\`) in the query string are escaped at the JS layer so the
 * prefix-only contract is enforceable — an unescaped `%xyz` would
 * widen the surface to full-LIKE and defeat the per-call cap as a
 * binding bound.
 *
 * ## Reach
 *
 * `ActorSearchReach` states whose actors a search may return, so no empty
 * array can stand for "everyone":
 *
 * - `all` — no `role_grant` join. The handler admits only an admin.
 * - `scopes` — actors holding an **active** role_grant on one of `scope_ids`.
 *   The handler uses it for an admin who names scopes.
 * - `held_scopes` — actors holding one on a scope where an active actor of
 *   `account_id` holds an active role_grant itself, narrowed to `scope_ids`
 *   when given. A scope the account holds nothing on contributes no row,
 *   whoever its members are, and with none held there are no rows.
 *
 * Active is `role_grant_active_sql` (`auth/role_grant_sql.ts`) on both the
 * searched actor's grant and the account's own: a revoked or expired grant
 * makes nobody visible and lends no reach. `held_scopes` checks the account's
 * grants in the search's own statement, so a revoke can't land between the
 * check and the read. A scope is matched by `scope_id` alone — any role, any
 * `scope_kind`.
 *
 * The `DISTINCT` on `actor.id` collapses the case where an actor holds
 * multiple matching role_grants in the supplied scope set into one row.
 *
 * Every reach returns only active actors of active accounts: a soft-deleted
 * actor, or any actor of a soft-deleted account, is never a search result.
 *
 * ## Info-leak posture (see `auth/actor_search_action_specs.ts` §audit)
 *
 * - Row shape **omits** `account_id` — the join is control-plane, not
 *   wire-visible. Identical to `auth/actor_lookup_queries.ts`.
 * - Hard-deleted actors (cascade-orphaned via `actor.account_id` FK)
 *   drop out silently.
 * - No `created_at` / `updated_at` projected (timing-oracle avoidance).
 * - The row never says which scope matched, and an unheld scope, an unknown
 *   scope and a held scope with no match answer alike: no rows.
 *
 * Caller bounds `limit` (the action-spec layer enforces
 * `ACTOR_SEARCH_LIMIT_MAX`); SQL clamps to that cap on the call site
 * before reaching this query.
 *
 * @module
 */

import type { Uuid } from '../primitive_schemas.ts';

import type { QueryDeps } from '../db/query_deps.ts';
import type { ActorLookupRow } from './actor_lookup_queries.ts';
import { role_grant_active_sql } from './role_grant_sql.ts';

/** Whose actors a search may return (module doc, "Reach"). */
export type ActorSearchReach =
	| { readonly kind: 'all' }
	| { readonly kind: 'scopes'; readonly scope_ids: ReadonlyArray<Uuid> }
	| {
			readonly kind: 'held_scopes';
			/** The searching account. */
			readonly account_id: Uuid;
			/** Narrows the held scopes to these; omitted is all of them. */
			readonly scope_ids?: ReadonlyArray<Uuid>;
	  };

/** Inputs for `query_actor_search`. */
export interface ActorSearchQueryInput {
	/** Case-insensitive prefix string. Must be non-empty (action layer enforces `min(1)`). */
	query: string;
	reach: ActorSearchReach;
	/** Maximum rows to return. The handler clamps to `ACTOR_SEARCH_LIMIT_MAX`. */
	limit: number;
}

/**
 * Escape LIKE wildcards in a user-supplied query string so the SQL
 * prefix-match cannot be widened by user input. The `\` escape char is
 * declared on the LIKE expression via `ESCAPE '\'`.
 */
const escape_like_pattern = (s: string): string => s.replace(/[\\%_]/g, '\\$&');

/**
 * Search actors by case-insensitive prefix on `actor.name`, within `reach`.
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
		       AND own_a.deleted_at IS NULL
		       AND own_act.deleted_at IS NULL
		       AND own_rg.scope_id IS NOT NULL
		       AND ${role_grant_active_sql('own_rg')}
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
		   AND ${role_grant_active_sql('rg')}
		 WHERE act.deleted_at IS NULL
		   AND a.deleted_at IS NULL
		   AND LOWER(act.name) LIKE $1 || '%' ESCAPE '\\'
		   AND ${in_reach.join(' AND ')}
		 ORDER BY display_name, id
		 LIMIT $2`,
		params
	);
};
