/**
 * The steward read arm and the review authority, with the governing-root load
 * both need.
 *
 * `can_steward_cell` (`auth/cell_authorize.ts`) is pure over
 * `(auth, cell, root)`; `cell_steward_admits` is the composition every steward
 * site runs after `can_view_cell` denies: it loads the governing root (active
 * rows only, so a soft-deleted root stewards nothing) and applies the
 * predicate. It short-circuits with no query unless the caller is
 * authenticated and the cell is a pending or rejected contribution.
 *
 * **Where the steward arm applies** — the reads a reviewer works from:
 * `cell_get`, `cell_review_list`, the cell-scoped fact route, and
 * `cell_list`'s general predicate (the SQL twin in `query_cell_list`).
 *
 * **The review authority is wider and is not a read**: `cell_review_authority`
 * admits a manager of the governing root to the review verbs (`cell_review`,
 * `cell_proposal_review`, and what a reviewer sees of `cell_proposal_list` /
 * `cell_review_list`) on any contribution under it, whatever its
 * `review_state` — so a non-admin root owner can take down an admitted
 * contribution its author narrowed to private. The reads above keep the
 * steward rule (pending or rejected only).
 *
 * **Where it must not** — every other read keeps `can_view_cell` alone:
 * `cell_clone` (a steward copying a contribution out from under its
 * review), the parent check on `cell_create` (a steward contributing under
 * a pending post), the relation endpoint gates, `filter_visible_target_ids`
 * (the `cell_get` bundle), the field / item lists' SQL view filter
 * (`db/cell_view_sql.ts`) and `cell_item_move`'s slot filter, `cell_list`'s
 * `shared_with` semi-join (a grant footprint, not a review queue), and
 * `cell_grant_revoke`'s `still_admitted` recompute. Widening one of these is a
 * decision, not a sweep. Twin of the Rust `fuz_cell::cell_steward`.
 *
 * @module
 */

import type { QueryDeps } from '../db/query_deps.ts';
import { query_cell_get, type CellRow } from '../db/cell_queries.ts';
import { cell_review_is_stewardable } from '../db/cell_review.ts';
import type { RequestContext } from './request_context.ts';
import { can_manage_cell, can_steward_cell } from './cell_authorize.ts';

/**
 * Whether `auth` stewards `cell` — loads the governing root and applies
 * `can_steward_cell`.
 *
 * Resolves `false` without a query for an unauthenticated caller, a root, or a
 * cell whose review isn't `'pending'` / `'rejected'`; a missing or
 * soft-deleted root is `false` too.
 *
 * @param deps - query deps
 * @param auth - request context, or `null` for unauthenticated callers
 * @param cell - the cell the caller couldn't otherwise view
 * @returns whether the steward arm admits the caller
 */
export const cell_steward_admits = async (
	deps: QueryDeps,
	auth: RequestContext | null,
	cell: CellRow
): Promise<boolean> => {
	if (auth === null || cell.root_id === null) return false;
	if (!cell_review_is_stewardable(cell.review_state)) return false;
	const root = await query_cell_get(deps, cell.root_id);
	if (!root) return false;
	return can_steward_cell(auth, cell, root);
};

/** What `cell_review_authority` answers: the live governing root, and whether the caller reviews under it. */
export interface CellReviewAuthority {
	/** The cell's governing root when it is live; `null` for a root, or a soft-deleted or missing root. */
	root: CellRow | null;
	/** Whether the caller manages `root` (`can_manage_cell`: a global admin or the root's owner). */
	is_reviewer: boolean;
}

/**
 * The one root-authority check of the review verbs: whether `auth` reviews
 * contributions under `cell`'s governing root — manages the live root
 * (`can_manage_cell`). Any contribution under it, whatever its
 * `review_state` or `visibility`: `cell_review` and the proposal verbs gate
 * on this, never on the read predicates, so a reviewer reaches a takedown of
 * an admitted contribution narrowed to private.
 *
 * @param deps - query deps
 * @param auth - the caller
 * @param cell - the contribution (or the proposal's cell)
 * @returns the live root and whether the caller reviews under it
 */
export const cell_review_authority = async (
	deps: QueryDeps,
	auth: RequestContext | null,
	cell: Pick<CellRow, 'root_id'>
): Promise<CellReviewAuthority> => {
	if (cell.root_id === null) return { root: null, is_reviewer: false };
	const root = await query_cell_get(deps, cell.root_id);
	return { root, is_reviewer: root !== null && auth !== null && can_manage_cell(auth, root) };
};
