/**
 * Strict relation-read visibility filter.
 *
 * Forward relation reads must not surface edges whose target the caller cannot
 * view — otherwise an editor of a public parent could enumerate private
 * children by id, or a public cell could leak the existence of private linked
 * cells. This helper asks for the viewable ids among the targets in one query,
 * through the view rule's one SQL form (`can_view_cell_sql`), reading no
 * payload.
 *
 * @module
 */

import type { Uuid } from '../primitive_schemas.ts';

import type { QueryDeps } from '../db/query_deps.ts';
import type { RequestContext } from './request_context.ts';
import { cell_viewer_from_auth } from './cell_authorize.ts';
import {
	can_view_cell_sql,
	caller_role_grants_cte,
	cell_viewer_params
} from '../db/cell_access_sql.ts';

/**
 * Return the subset of `target_ids` the caller may view.
 *
 * Soft-deleted targets and ids with no matching cell are absent from the
 * result (treated as not-viewable). The steward arm doesn't apply: a bundle's
 * far end is no review queue (`auth/cell_steward.ts`).
 *
 * @param deps - query deps
 * @param auth - request context, or `null` for unauthenticated callers
 * @param target_ids - candidate cell ids (duplicates are harmless)
 * @returns the set of ids the caller may view
 */
export const filter_visible_target_ids = async (
	deps: QueryDeps,
	auth: RequestContext | null,
	target_ids: ReadonlyArray<Uuid>
): Promise<Set<Uuid>> => {
	if (target_ids.length === 0) return new Set();
	const rows = await deps.db.query<{ id: Uuid }>(
		`WITH ${caller_role_grants_cte('$4', '$5')}
		 SELECT c.id FROM cell c
		 WHERE c.id = ANY($1::uuid[]) AND c.deleted_at IS NULL
		   AND ${can_view_cell_sql('c', { is_admin: '$2', actor_id: '$3' })}`,
		[[...new Set(target_ids)], ...cell_viewer_params(cell_viewer_from_auth(auth))]
	);
	return new Set(rows.map((r) => r.id));
};
