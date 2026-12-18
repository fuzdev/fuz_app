/**
 * The contribution authorizer — the consumer's rule for who may contribute
 * what under a directory root, and whether it needs review — and
 * `cell_edit_needs_review`, the one place a content write asks it whether an
 * edit of an admitted contribution must be reviewed first.
 *
 * An admitted contribution's live content is what its reviewer admitted: a
 * content write that needs review never touches it, but is staged in the
 * caller's open proposal (`auth/cell_proposal_staging.ts`) for a reviewer
 * to admit or reject (`cell_proposal_review`). The decision to stage is the
 * authorizer's, asked with `op: 'edit'` as a create asks with
 * `op: 'create'`. Its optional `review_outcome` replaces the spine's
 * default rule for what a target's review decisions add up to
 * (`cell_review_outcome`). Twin of the Rust `fuz_cell_actions` contribution
 * authorizer.
 *
 * @module
 */

import type { ActionContext } from '../actions/action_types.ts';
import type { Uuid } from '../primitive_schemas.ts';
import { query_cell_for_viewer, query_cell_get, type CellRow } from '../db/cell_queries.ts';
import {
	CELL_REVIEW_ADMITTED,
	cell_review_outcome,
	type CellReviewOutcomeValue
} from '../db/cell_review.ts';
import type { CellReviewDecisionRow } from '../db/cell_review_decision_queries.ts';
import { has_scoped_role, type RequestActorContext } from './request_context.ts';
import { ROLE_ADMIN } from './role_schema.ts';
import { cell_viewer_from_auth } from './cell_authorize.ts';
import type { CellPolicy } from './cell_action_specs.ts';
import type { CellData } from './cell_data_schema.ts';

/**
 * What a contribution authorizer is asked about: `'create'` — a new cell
 * (`cell_create`, each cell `cell_clone` writes), or `'edit'` — a content
 * write to an existing one (`cell_update` with `data` or `path`, a field
 * write on it, an item write under it). Twin of the Rust `CellContributionOp`.
 */
export type CellContributionOp = 'create' | 'edit';

/**
 * Input to `CellContributionAuthorize.authorize` — the TS twin of the Rust
 * `CellContributionAuthorizeInput`. **Parent-aware**: it carries the directory
 * context (`parent_id` / the handler-resolved `root_id`) and the governing
 * root's `policy`, so the authorizer resolves the rule that applies. On an
 * edit every field describes the existing cell.
 */
export interface CellContributionAuthorizeInput {
	/** Whether the write creates a cell or edits one. */
	op: CellContributionOp;
	/** The cell's `kind` (the top-level `cell.kind` value); `null` for a typeless cell. On an edit, the cell's own (write-once). */
	kind: string | null;
	/** The cell `data` (kind-free — a `kind` key is rejected upstream): what a create writes, or what the cell holds once an edit lands (the patch's `data` on a `cell_update` carrying it, the row's otherwise). For content-aware policies (e.g. a pre-screen). */
	data: CellData;
	/** The immediate container. `null` = a root; otherwise a contribution under that parent. On an edit, the cell's own. */
	parent_id: Uuid | null;
	/** The immediate container's `kind` column, read by the handler with the parent — so an authorizer checks the parent → child edge (which kinds may sit under which) without a read of its own. `null` for a root and for a typeless parent. */
	parent_kind: string | null;
	/** The governing root of the directory subtree (`parent.root_id ?? parent.id`). `null` for a root. */
	root_id: Uuid | null;
	/** The governing root's contribution `policy` column — the handler reads the root in-tx and hands its policy over, so a directory-aware authorizer resolves `root_policy[kind]` **without a DB read of its own**. `null` for a root and for a root carrying no policy (the authorizer's floor governs). On a create, a missing or soft-deleted root answers `cell_not_found` before the authorizer runs; an edit under one is sent to review without asking. Never the root's `data`: an editor grant can rewrite `data`, so a policy read from it would be the editor's to loosen. */
	root_policy: CellPolicy | null;
}

/**
 * An authorizer's decision — the TS twin of the Rust `CellContributionVerdict`.
 * Folds the review outcome into the authority decision (one policy
 * resolution, not two).
 *
 * On a create, `{allow: false}` denies (the handler surfaces a 403
 * `cell_create_forbidden` for a viewable parent / a root creation), and
 * `{allow: true, review_required}` admits — `true` → born `'pending'` at
 * the author's visibility, `false` → born `'admitted'`.
 *
 * On an edit of an admitted contribution the verdict decides review only —
 * edit authority stays the edit rule's: `review_required: true` and
 * `{allow: false}` (fail closed) stage the write in a proposal,
 * `review_required: false` writes it directly.
 */
export type CellContributionVerdict = { allow: false } | { allow: true; review_required: boolean };

/**
 * Opt-in, parent-aware contribution authorizer — the TS twin of the Rust
 * `CellContributionAuthorize` trait, its members the trait's methods (the
 * optional ones its defaulted methods). Omitted = open create, every edit
 * direct, the default review outcome, and every non-null policy write
 * refused `ERROR_CELL_POLICY_UNSUPPORTED`.
 *
 * - `authorize` gates both roots (`parent_id = null`) and contributions on a
 *   create, and decides review on an edit (`input.op`); answers "may *this
 *   actor* write *this kind* here, and does a reviewer see it first?" as a
 *   `CellContributionVerdict`. A create asks after `validate_data` and after
 *   the handler resolves `root_id` and `root_policy` from the parent (an
 *   unviewable parent or a missing or soft-deleted root already 404-masks
 *   before this runs); an edit asks through `cell_edit_needs_review`, after
 *   the edit gate. `ctx` is the request's: every caller has side effects, so
 *   `ctx.db` is the request transaction, and an impl needing more than
 *   `root_policy` (a content pre-screen, say) reads through it. **Read-only**
 *   — the authorizer decides, it never writes; a write would commit or roll
 *   back with the request, and nothing enforces this but the impl.
 * - `validate_policy` accepts or refuses a root `policy` before it is written
 *   (a root's `cell_create`, `cell_policy_set`) — the shape `authorize` reads.
 *   It runs after the manage and root-only gates, so it decides validity, never
 *   authority: throw `jsonrpc_errors.invalid_params` with
 *   `ERROR_CELL_POLICY_INVALID` (or a reason of the consumer's), or a
 *   `SchemaError`, which the handler turns into `invalid_params`. **Omitted
 *   refuses every policy** (`ERROR_CELL_POLICY_UNSUPPORTED`, the Rust trait's
 *   default): an authorizer that reads no policy stores none.
 * - `review_outcome` computes what a review target's decisions add up to —
 *   `'pending'` (undecided; a proposal stays open), `'admitted'` or
 *   `'rejected'` — after each new decision, in the reviewing transaction,
 *   from the decisions at the target's **current** revision only (a
 *   decision on an earlier revision decided content since replaced).
 *   Omitted, the spine's default answers (`cell_review_outcome`: the
 *   latest verdict decides). The seam for a multi-step policy (two reviewers
 *   must admit, say). A rule that counts decisions (a quorum) counts
 *   distinct **accounts**, at the current revision — not actors: one
 *   account's two actors are one reviewer — so it resolves each `decided_by`
 *   actor's account through `ctx.db` (the reviewing transaction; the input
 *   carries actor ids). Read-only, as `authorize` is.
 */
export interface CellContributionAuthorize {
	authorize: (
		auth: RequestActorContext,
		input: CellContributionAuthorizeInput,
		ctx: ActionContext
	) => CellContributionVerdict | Promise<CellContributionVerdict>;
	validate_policy?: (policy: CellPolicy) => void;
	review_outcome?: (
		input: CellReviewOutcomeInput,
		ctx: ActionContext
	) => CellReviewOutcomeValue | Promise<CellReviewOutcomeValue>;
}

/**
 * What a review target is: a contribution's own create review
 * (`cell_review`), or a proposal (`cell_proposal_review`). Twin of the Rust
 * `CellReviewTarget`.
 */
export type CellReviewTarget = 'create' | 'proposal';

/**
 * Input to `CellContributionAuthorize.review_outcome` — the TS twin of the
 * Rust `CellReviewOutcomeInput`.
 */
export interface CellReviewOutcomeInput {
	/** What the decisions decide: a contribution's create review, or a proposal. */
	target: CellReviewTarget;
	/** The governing root's contribution `policy` (`null` = none), read in-tx. */
	root_policy: CellPolicy | null;
	/**
	 * The target's decisions at its current revision (the cell's for a create
	 * review, the proposal's for a proposal), oldest first, the new one last.
	 */
	decisions: ReadonlyArray<CellReviewDecisionRow>;
}

/**
 * Compute a review target's outcome after a new decision — the mounted
 * authorizer's `review_outcome`, else the spine default
 * (`cell_review_outcome`).
 *
 * @param ctx - the request context (`ctx.db` is the reviewing transaction)
 * @param authorize_contribution - the mounted authorizer, if any
 * @param input - the target, its root's policy and its decisions
 * @returns the outcome
 */
export const resolve_cell_review_outcome = async (
	ctx: ActionContext,
	authorize_contribution: CellContributionAuthorize | undefined,
	input: CellReviewOutcomeInput
): Promise<CellReviewOutcomeValue> =>
	authorize_contribution?.review_outcome
		? await authorize_contribution.review_outcome(input, ctx)
		: cell_review_outcome(input.decisions);

/**
 * Whether a content write by `auth` to an `'admitted'` contribution `cell`
 * must be reviewed first — staged in a proposal rather than written. Only
 * an admitted cell asks: a write on an unreviewed (`null`), `'pending'` or
 * `'rejected'` cell is direct (`false` without asking).
 *
 * In order:
 *
 * 1. a global admin → `false`;
 * 2. no authorizer mounted → `false` (the open create admits unreviewed);
 * 3. a missing or soft-deleted governing root → `true` (fail closed: there is
 *    no policy to ask);
 * 4. a manager of the governing root (its `CellAccess` is `'manage'`) → `false`;
 * 5. else the authorizer, `op: 'edit'`: `{allow: true, review_required}`
 *    → `review_required`, `{allow: false}` → `true` (fail closed — the
 *    verdict decides review only; edit authority is the edit rule's).
 *
 * The root and the parent are read in-tx, as a create reads them; the parent
 * is read whether live or not, for its write-once `kind`.
 *
 * @param ctx - the request context (`ctx.db` is the request transaction)
 * @param authorize_contribution - the mounted authorizer, if any
 * @param auth - the caller
 * @param cell - the cell the write targets, read under its row lock
 * @param data - the cell's `data` once the write lands
 * @returns whether the write is staged for review
 */
export const cell_edit_needs_review = async (
	ctx: ActionContext,
	authorize_contribution: CellContributionAuthorize | undefined,
	auth: RequestActorContext,
	cell: CellRow,
	data: CellData
): Promise<boolean> => {
	if (cell.review_state !== CELL_REVIEW_ADMITTED) return false;
	if (has_scoped_role(auth, ROLE_ADMIN, null)) return false;
	if (authorize_contribution === undefined) return false;
	// a reviewed cell is a contribution, so it has a root; none is a missing one
	const read =
		cell.root_id === null
			? null
			: await query_cell_for_viewer(ctx, cell_viewer_from_auth(auth), cell.root_id, null);
	if (!read) return true;
	const root = read.cell;
	if (read.access === 'manage') return false;
	let parent_kind: string | null = null;
	if (cell.parent_id === root.id) {
		parent_kind = root.kind;
	} else if (cell.parent_id !== null) {
		const parent = await query_cell_get(ctx, cell.parent_id, { include_deleted: true });
		parent_kind = parent?.kind ?? null;
	}
	const verdict = await authorize_contribution.authorize(
		auth,
		{
			op: 'edit',
			kind: cell.kind,
			data,
			parent_id: cell.parent_id,
			parent_kind,
			root_id: root.id,
			root_policy: root.policy
		},
		ctx
	);
	return !verdict.allow || verdict.review_required;
};
