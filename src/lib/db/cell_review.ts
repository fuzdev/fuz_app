/**
 * The `cell.review_state` read rules, in pure and SQL form side by side.
 *
 * `review_state` is `null` or one of the three markers below (the
 * `cell_review_state_known` CHECK): the contribution authorizer's verdict and
 * `cell_review` write nothing else, and `CellJson` refuses any other on the
 * wire. Each rule names the markers it admits. The marker is a cached
 * outcome: `cell_review` records a `cell_review_decision` row and
 * writes what `cell_review_outcome` (or the authorizer's
 * `review_outcome`) computes from the cell's decisions.
 *
 * **Audience admission** — `cell_review_admits_audience` and
 * `cell_review_admits_audience_sql`: unreviewed (`null`) or `'admitted'`.
 * A cell's effective audience is its visibility (or grants) **and** its
 * admission, so the public arm and the viewer-level grant arm of
 * `can_view_cell` require it, as do the matching arms of `query_cell_list`
 * (general and `shared_with` shapes). The owner and global-admin arms don't:
 * an author keeps reading and editing their own pending or rejected
 * contribution, and an admin reads everything.
 *
 * **Editor admission** — `cell_review_admits_editor` and
 * `cell_review_admits_editor_sql`: unreviewed, `'admitted'` or
 * `'pending'` — every marker but `'rejected'`. An `editor` grant admits its
 * holder to edit (`can_edit_cell`) and to read (`can_view_cell`, the SQL
 * view predicate) while the cell's marker is one of these, so an editor
 * works on a gated contribution before it is decided; a rejected one is the
 * author's and the admins' alone.
 *
 * **Stewardship** — `cell_review_is_stewardable` and
 * `cell_review_is_stewardable_sql`: exactly `'pending'` or `'rejected'`, the
 * states in which a reviewer of the governing root reads a contribution its
 * audience can't (`can_steward_cell`).
 *
 * The pure and SQL forms are written once each here, next to each other, over
 * the same literal constants; every predicate and query composes them rather
 * than restating the rule. Twin of the Rust `fuz_cell::cell_review`.
 *
 * @module
 */

/** `cell.review_state` for a gated contribution awaiting a decision. */
export const CELL_REVIEW_PENDING = 'pending';

/** `cell.review_state` for a contribution admitted to its audience. */
export const CELL_REVIEW_ADMITTED = 'admitted';

/** `cell.review_state` for a rejected contribution. */
export const CELL_REVIEW_REJECTED = 'rejected';

/**
 * Whether a cell's `review_state` marker admits it to an audience beyond its
 * owner — unreviewed (`null`) or `'admitted'`; `'pending'` and `'rejected'`
 * do not.
 *
 * @param review_state - the cell's `review_state` column
 * @returns whether the public and viewer-grant read arms may admit the cell
 */
export const cell_review_admits_audience = (review_state: string | null): boolean =>
	review_state === null || review_state === CELL_REVIEW_ADMITTED;

/**
 * SQL form of `cell_review_admits_audience` over the cell alias `alias`
 * (a parenthesized boolean expression).
 *
 * @param alias - the `cell` table alias in the enclosing query
 * @returns the SQL predicate
 */
export const cell_review_admits_audience_sql = (alias: string): string =>
	`(${alias}.review_state IS NULL OR ${alias}.review_state = '${CELL_REVIEW_ADMITTED}')`;

/**
 * Whether a cell's `review_state` marker admits an `editor` grant's holder —
 * unreviewed, `'admitted'` or `'pending'`; `'rejected'` does not.
 *
 * @param review_state - the cell's `review_state` column
 * @returns whether the editor-grant arms of `can_edit_cell` and `can_view_cell` may admit the cell
 */
export const cell_review_admits_editor = (review_state: string | null): boolean =>
	review_state === null ||
	review_state === CELL_REVIEW_ADMITTED ||
	review_state === CELL_REVIEW_PENDING;

/**
 * SQL form of `cell_review_admits_editor` over the cell alias `alias` (a
 * parenthesized boolean expression).
 *
 * @param alias - the `cell` table alias in the enclosing query
 * @returns the SQL predicate
 */
export const cell_review_admits_editor_sql = (alias: string): string =>
	`(${alias}.review_state IS NULL OR ${alias}.review_state IN ('${CELL_REVIEW_ADMITTED}', '${CELL_REVIEW_PENDING}'))`;

/**
 * Whether a cell's `review_state` marker is one its governing root's reviewer
 * stewards — exactly `'pending'` or `'rejected'`.
 *
 * @param review_state - the cell's `review_state` column
 * @returns whether the steward read arm may admit the cell
 */
export const cell_review_is_stewardable = (review_state: string | null): boolean =>
	review_state === CELL_REVIEW_PENDING || review_state === CELL_REVIEW_REJECTED;

/**
 * SQL form of `cell_review_is_stewardable` over the cell alias `alias`.
 *
 * @param alias - the `cell` table alias in the enclosing query
 * @returns the SQL predicate
 */
export const cell_review_is_stewardable_sql = (alias: string): string =>
	`${alias}.review_state IN ('${CELL_REVIEW_PENDING}', '${CELL_REVIEW_REJECTED}')`;

/** A reviewer's verdict — the `cell_review_decision.verdict` values. */
export type CellReviewVerdictValue = 'admit' | 'reject';

/** A review outcome — a cell's marker, or what a proposal's decisions add up to. */
export type CellReviewOutcomeValue =
	typeof CELL_REVIEW_PENDING | typeof CELL_REVIEW_ADMITTED | typeof CELL_REVIEW_REJECTED;

/**
 * Whether `cell_review` may decide a contribution marked `current` with
 * `verdict`: any verdict on a `'pending'` one, and a `'reject'` on an
 * `'admitted'` one (the reviewer's takedown). A rejected or unreviewed cell
 * is never decided, and nothing admitted is admitted again.
 *
 * @param current - the contribution's `review_state`
 * @param verdict - the verdict asked for
 * @returns whether the decision is allowed
 */
export const cell_review_is_decidable = (
	current: string | null,
	verdict: CellReviewVerdictValue
): boolean =>
	current === CELL_REVIEW_PENDING || (verdict === 'reject' && current === CELL_REVIEW_ADMITTED);

/**
 * The spine's default review outcome over a target's decisions, oldest
 * first: the latest verdict decides — `'admit'` → `'admitted'`, `'reject'` →
 * `'rejected'` — and no decision is `'pending'`. The target is a cell's own
 * create review (its marker) or a proposal (`'admitted'` applies it,
 * `'rejected'` rejects it, `'pending'` leaves it open).
 *
 * The seam a multi-step policy replaces: a mounted
 * `CellContributionAuthorize.review_outcome` answers instead (two admits
 * needed, say). Twin of the Rust `cell_review_outcome`.
 *
 * @param decisions - the target's decisions, oldest first
 * @returns the outcome
 */
export const cell_review_outcome = (
	decisions: ReadonlyArray<{ readonly verdict: string }>
): CellReviewOutcomeValue => {
	const latest = decisions.at(-1);
	if (latest === undefined) return CELL_REVIEW_PENDING;
	return latest.verdict === 'admit' ? CELL_REVIEW_ADMITTED : CELL_REVIEW_REJECTED;
};
