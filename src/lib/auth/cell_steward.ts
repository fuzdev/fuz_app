/**
 * The steward read arm and the review authority.
 *
 * **The steward arm** is SQL, one text for the list and the one read
 * (`cell_steward_sql`, `db/cell_access_sql.ts`): the caller reviews the live
 * governing root of a pending or rejected contribution.
 * `query_cell_for_viewer_with_review` answers it as
 * `steward`, beside the caller's level and never part of it, since a steward
 * may lack view; a site consults it only once the level is `'none'`.
 *
 * **Where the steward arm applies** — the reads a reviewer works from:
 * `cell_get`, `cell_review`'s mask and its output, `cell_proposal_review`'s
 * output, `cell_review_list`, the cell-scoped fact route, and `cell_list`'s
 * general predicate (`query_cell_list`).
 *
 * **Who reviews** is `root_reviewer_sql` (`db/cell_access_sql.ts`): a manager
 * of the governing root (a global admin or its owner), or a moderator of it
 * (an active grant of a `scope_authority: 'moderator'` role scoped to the
 * root). A moderator reviews and reads as a steward but holds no manage
 * power, and is refused (`cell_review_own_contribution`) a decision on
 * anything its own account authored: a contribution, a proposal, or another
 * author's proposal on its contribution.
 *
 * **The review authority is wider and is not a read**: `cell_review_authority`
 * admits a reviewer of the governing root to the review verbs (`cell_review`,
 * `cell_proposal_review`, and what a reviewer sees of `cell_proposal_list` /
 * `cell_review_list`) on any contribution under it, whatever its
 * `review_state` — so a non-admin root owner or moderator can take down an
 * admitted contribution its author narrowed to private. The reads above keep
 * the steward rule (pending or rejected only).
 *
 * **Where it must not** — every other read keeps the view rule alone:
 * `cell_clone` (a steward copying a contribution out from under its
 * review), the parent check on `cell_create` (a steward contributing under
 * a pending post), the relation endpoint gates, `query_cell_visible_ids`
 * (the `cell_get` bundle), the field / item lists' SQL view filter
 * (`db/cell_access_sql.ts`) and `cell_item_move`'s slot filter, `cell_list`'s
 * `shared_with` semi-join (a grant footprint, not a review queue),
 * `cell_grant_revoke`'s `still_admitted` recompute, and the cell gates
 * (`auth/cell_action_helpers.ts`). Widening one of these is a decision, not a
 * sweep. Twin of the Rust `fuz_cell::cell_access_sql::cell_steward_sql` (these
 * lists) and `fuz_cell_actions`' `cell_review_authority` and
 * `reconfirm_review_authority`.
 *
 * @module
 */

import type { QueryDeps } from '../db/query_deps.ts';
import type { Uuid } from '../primitive_schemas.ts';
import { query_cell_for_viewer_with_review, type CellRow } from '../db/cell_queries.ts';
import type { RootReviewer } from '../db/cell_access_sql.ts';
import {
	role_revoked_refusal,
	type RequestActorContext,
	type RequestContext
} from './request_context.ts';
import type { RoleRegistry } from './role_schema.ts';
import { query_account_lock_live_parties } from './account_queries.ts';
import { query_scope_lock_shared } from './role_grant_queries.ts';
import { query_actor_authority_context } from './role_grant_offer_queries.ts';

/** What `cell_review_authority` answers: the live governing root, and whether the caller reviews under it. */
export interface CellReviewAuthority {
	/** The cell's governing root when it is live; `null` for a root, or a soft-deleted or missing root. */
	root: CellRow | null;
	/**
	 * How the caller reviews under `root` (`root_reviewer_sql`): `'manager'` for a
	 * global admin or the root's owner, `'moderator'` for a moderator of the
	 * root; `null` when the caller doesn't review there.
	 */
	reviewer: RootReviewer | null;
}

/**
 * The one root-authority check of the review verbs: whether, and how, `auth`
 * reviews contributions under `cell`'s governing root — `root_reviewer_sql` on
 * the live root, read with it in one query
 * (`query_cell_for_viewer_with_review`). Any contribution under it, whatever
 * its `review_state` or `visibility`: `cell_review` and the proposal verbs gate
 * on this, never on the read predicates, so a reviewer reaches a takedown of
 * an admitted contribution narrowed to private.
 *
 * @param deps - query deps
 * @param auth - the caller
 * @param cell - the contribution (or the proposal's cell)
 * @param roles - the role registry, for its `moderator_roles`
 * @returns the live root and how the caller reviews under it
 */
export const cell_review_authority = async (
	deps: QueryDeps,
	auth: RequestContext | null,
	cell: Pick<CellRow, 'root_id'>,
	roles: RoleRegistry
): Promise<CellReviewAuthority> => {
	if (cell.root_id === null) return { root: null, reviewer: null };
	const read = await query_cell_for_viewer_with_review(
		deps,
		auth,
		cell.root_id,
		roles.moderator_roles
	);
	return read === null
		? { root: null, reviewer: null }
		: { root: read.cell, reviewer: read.reviewer };
};

/**
 * Re-judge the review authority `cell_review_authority` admitted, under the
 * locks that order it against what can end it, before a review verb writes
 * anything: the governing root's scope lock shared (`query_scope_lock_shared`),
 * then the caller's account row `FOR SHARE` (`query_account_lock_live_parties`),
 * then the root and the caller's authority read afresh
 * (`query_actor_authority_context`) and the root's reviewer judged again for
 * that context (`query_cell_for_viewer_with_review`).
 *
 * The admission read the request's role snapshot and the root before any
 * lock, so a removal committing while the verb runs would otherwise let its
 * decision commit after it. Whatever ended the authority — a revoke, a
 * teardown, the caller's removal — the verb is refused as the pre-commit
 * reconfirm refuses, 403 `role_revoked` with its `role_snapshot_refused` row.
 * The pre-commit reconfirm (`confirm_role_grants_active`) holds the snapshot's grants, which covers a
 * revoke, but not what removes authority without revoking a grant: a teardown
 * of the root (`cell_delete` takes the scope lock exclusive before it
 * tombstones the root, and a root owner's authority is no grant) and a delete
 * of the caller's account (the tombstone, its grants left as they were). Each
 * of those takes a lock taken here first — the teardown the scope lock, a
 * delete or a purge or a revoke the account row — so one in flight is waited
 * for and then read, and one still to come waits for the verb to commit.
 *
 * Lock order: the scope lock first, holding no row (its rule,
 * `query_scope_lock_shared`); then the account, ahead of the cell, proposal and
 * decision rows the verb takes next and the grants the reconfirm takes last —
 * the class order, so neither a teardown, which takes no account row, nor a
 * removal, which takes the account first, waits on the verb holding something
 * it then needs. The root id comes from an unlocked read of `root_id`, which a
 * contribution keeps from its creation.
 *
 * Unlike the reconfirm, which skips a test harness's preset context, this reads
 * the database for any context: a preset naming grants no row backs (or an
 * account or actor with no row) is refused here.
 *
 * @param deps - query dependencies (the verb's transaction)
 * @param auth - the request context the verb was admitted on
 * @param root_id - the contribution's governing root
 * @param roles - the role registry, for its `moderator_roles`
 * @returns the live root and how the caller reviews under it now
 * @throws ThrownJsonrpcError `role_revoked_refusal` when the caller's account or actor is gone (no grant named), the root is gone, or the caller's current grants no longer make it a reviewer of the root — naming the snapshot's grants missing from its current ones, in id order
 */
export const reconfirm_review_authority = async (
	deps: QueryDeps,
	auth: RequestActorContext,
	root_id: Uuid,
	roles: RoleRegistry
): Promise<{ root: CellRow; reviewer: RootReviewer }> => {
	await query_scope_lock_shared(deps, root_id);
	const parties = await query_account_lock_live_parties(deps, { account_ids: [auth.account.id] });
	const current = parties.actor_is_live(auth.actor.id)
		? await query_actor_authority_context(deps, auth.actor.id)
		: null;
	if (!current) throw role_revoked_refusal(auth, []);
	const read = await query_cell_for_viewer_with_review(
		deps,
		current,
		root_id,
		roles.moderator_roles
	);
	const root = read?.cell;
	const reviewer = read?.reviewer;
	if (!root || !reviewer) {
		const standing = new Set(current.role_grants.map((g) => g.id));
		const ended = [...new Set(auth.role_grants.map((g) => g.id))]
			.filter((id) => !standing.has(id))
			.sort();
		throw role_revoked_refusal(auth, ended);
	}
	return { root, reviewer };
};
