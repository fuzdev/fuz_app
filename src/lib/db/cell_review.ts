/**
 * The `cell.review_state` read rules, in SQL.
 *
 * `review_state` is `null` or one of the three markers below (the
 * `cell_review_state_known` CHECK), and `CellJson` refuses any other on the
 * wire. No verb writes it; each rule names the markers it admits.
 *
 * **Audience admission** — `cell_review_admits_audience` and
 * `cell_review_admits_audience_sql`: unreviewed (`null`) or `'admitted'`.
 * A cell's effective audience is its visibility (or grants) **and** its
 * admission, so the public arm and the viewer-level grant arm of the view
 * rule (`db/cell_access_sql.ts`) require it, as does `query_cell_list`'s
 * `shared_with` shape. The owner and global-admin arms don't: an author keeps
 * reading and editing their own pending or rejected contribution, and an
 * admin reads everything. The pure form is what `cell_grant_create` refuses a
 * grant on: a contribution with no audience gets none.
 *
 * **Editor admission** — `cell_review_admits_editor_sql`: unreviewed,
 * `'admitted'` or `'pending'` — every marker but `'rejected'`. An `editor`
 * grant admits its holder to edit (`cell_access_sql`) and to read (the view
 * rule) while the cell's marker is one of these, so an editor
 * works on a gated contribution before it is decided; a rejected one is the
 * author's and the admins' alone.
 *
 * **Stewardship** — `cell_review_is_stewardable_sql`: exactly `'pending'` or
 * `'rejected'`, the states in which a reviewer of the governing root reads a
 * contribution its audience can't (the steward arm, `cell_steward_sql` in `db/cell_access_sql.ts`).
 *
 * Each rule is written once here, over the same literal constants; every
 * query composes them rather than restating the rule. Twin of the Rust
 * `fuz_cell::cell_review`.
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
 * unreviewed, `'admitted'` or `'pending'`; `'rejected'` does not — over the
 * cell alias `alias` (a parenthesized boolean expression).
 *
 * @param alias - the `cell` table alias in the enclosing query
 * @returns the SQL predicate
 */
export const cell_review_admits_editor_sql = (alias: string): string =>
	`(${alias}.review_state IS NULL OR ${alias}.review_state IN ('${CELL_REVIEW_ADMITTED}', '${CELL_REVIEW_PENDING}'))`;

/**
 * Whether a cell's `review_state` marker is one its governing root's reviewer
 * stewards — exactly `'pending'` or `'rejected'` — over the cell alias `alias`.
 *
 * @param alias - the `cell` table alias in the enclosing query
 * @returns the SQL predicate
 */
export const cell_review_is_stewardable_sql = (alias: string): string =>
	`${alias}.review_state IN ('${CELL_REVIEW_PENDING}', '${CELL_REVIEW_REJECTED}')`;
