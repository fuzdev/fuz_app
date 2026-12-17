/**
 * The cell-authorization fault list: single planted mistakes in the shipped
 * forms of the cell rules, each one a way a form could be wrong.
 *
 * The list is what says a check works. A check that kills none of these
 * faults proves nothing about the rules, and a test may retire only once the
 * checks that replace it kill every fault it killed, run against the old
 * suites first. `cell_faults_run.ts` plants each fault in a copy of the repo
 * and records which test files fail, against the committed outcome
 * (`CELL_FAULTS_OUTCOME_URL`); `cell_faults.test.ts`, in the default gate,
 * holds every edit to its source text so the list can't rot unseen.
 *
 * Forms:
 *
 * - `mem` — the in-memory predicates: `auth/cell_authorize.ts` and the pure
 *   review rules in `db/cell_review.ts`.
 * - `sql` — the SQL forms and what binds them: `db/cell_access_sql.ts` (the
 *   view predicate, the level and the reviewer of a root), the list and
 *   steward SQL in `db/cell_queries.ts`, the proposal list,
 *   `query_cell_grants_for_caller_in_cells`, the SQL review rules, and
 *   `cell_viewer_from_auth` (the binding, though it lives beside the
 *   predicates).
 * - `wire` — the handler code that turns a decision into a response field or
 *   picks the rule a verb asks: the `can_edit` / `can_grant` projection in
 *   `auth/cell_actions.ts`, the `decided_by` and decision-list masks in
 *   `auth/cell_proposal_actions.ts`, which verbs read through the steward
 *   arm, the bundle's far-end filter (`auth/cell_relation_visibility.ts`), the
 *   grant revoke's self check and `still_admitted`, and the visibility
 *   write's manage check. No other form states these, so they never take
 *   part in a shared fault.
 * - `shared` — one mistake planted in every TS form that shares the rule
 *   at once (the Rust twins are never planted), the mistake each form's own suite can't see by comparing it to a
 *   sibling. `shares` names the single faults it plants together; they span
 *   `mem` and `sql`.
 *
 * `direction` is what the fault does to an answer: grants `too_much`, grants
 * `too_little`, or `either` (inverted, so some answers go each way). An
 * `equivalent` fault is expected to change no answer, with the reason written
 * before it runs: one that a test kills means the reasoning was wrong.
 *
 * Edits are applied in order, each to the file as the edits before it left
 * it, and each `find` must occur exactly once there. A `find` is the line it
 * changes, through its end, plus only what tells that line apart: an edit
 * near it doesn't break the fault, and one extending the line does.
 *
 * The SQL actor-guard faults (`sql_viewer_grant_actor_guard_dropped`,
 * `sql_editor_arm_actor_guard_dropped`, `sql_steward_actor_guard_dropped`,
 * `sql_shared_with_actor_guard_dropped`) are equivalent by construction:
 * role grants need an acting actor, so `CellViewer` (and `RequestContext`)
 * admit no actor-less caller holding roles, and with no actor bound the
 * guarded arms have no role grant to match (each fault's reason names what
 * else its arm reads).
 *
 * @module
 */

/** Which form of the cell rules a fault plants into. */
export type CellFaultForm = 'mem' | 'sql' | 'wire' | 'shared';

/** What a fault does to an answer. */
export type CellFaultDirection = 'too_much' | 'too_little' | 'either';

/** One text replacement in a file under `src/lib/`. */
export interface CellFaultEdit {
	/** The file, relative to `src/lib/`. */
	readonly file: string;
	/** The text replaced, which must occur exactly once. */
	readonly find: string;
	readonly replace: string;
}

/** A planted mistake. */
export interface CellFault {
	/** Unique across the list. */
	readonly name: string;
	readonly form: CellFaultForm;
	readonly direction: CellFaultDirection;
	readonly edits: ReadonlyArray<CellFaultEdit>;
	/** Why the edit changes no answer, when it is expected not to. */
	readonly equivalent?: string;
	/** For a `shared` fault, the single faults it plants together. */
	readonly shares?: ReadonlyArray<string>;
	/**
	 * The test files that must kill the fault, relative to `src/test/`: a
	 * fault counts as caught by a named check only when one of these fails,
	 * and another file failing doesn't count. Set on the faults a named check
	 * is known to kill. The runner records whatever kills each fault, and fails
	 * one these files don't kill, or kill only the other way from `direction`.
	 * Any one of the listed files killing it satisfies the list.
	 */
	readonly killed_by?: ReadonlyArray<string>;
}

const AZ = 'auth/cell_authorize.ts';
const RV = 'db/cell_review.ts';
const VS = 'db/cell_access_sql.ts';

/**
 * Why the SQL actor-guard faults change no answer: each guard's arm reads
 * the caller's role grants, and only an acting actor holds any.
 */
const EQUIVALENT_ACTOR_GUARD =
	'role grants need an acting actor: a `CellViewer` binds role grants only in its `actor` arm, so a viewer binding no actor holds none for the guarded arm to match';

/** Why `sql_steward_actor_guard_dropped` changes no answer: with no actor, the reviewer answers only the admin flag the view arm already admits. */
const EQUIVALENT_STEWARD_ACTOR_GUARD =
	'with no actor bound, `root_reviewer_sql` guards its owner test, its admin flag is bound only by the unrestricted viewer, which the view arm admits already, and role grants need an acting actor, so its moderator test finds no grant in `caller_role_grants`';

/** Why `sql_shared_with_actor_guard_dropped` changes no answer: its grant arms carry the inner guard. */
const EQUIVALENT_SHARED_WITH_ACTOR_GUARD =
	'role grants need an acting actor, so with no actor bound the role-shaped grant arm finds none, and the actor-shaped arm keeps its own `IS NOT NULL` guard (`cell_grant_admits_caller_sql`), so no grant admits';
const CQ = 'db/cell_queries.ts';
const GQ = 'db/cell_grant_queries.ts';
const PQ = 'db/cell_proposal_queries.ts';
const IQ = 'db/cell_item_queries.ts';
const FQ = 'db/cell_field_queries.ts';
const CA = 'auth/cell_actions.ts';
const PA = 'auth/cell_proposal_actions.ts';
const GA = 'auth/cell_grant_actions.ts';
const RVIS = 'auth/cell_relation_visibility.ts';

const ADMIN_GLOBAL = 'has_scoped_role(auth, ROLE_ADMIN, null)';
const VIEW_CTE =
	'SELECT role, scope_id FROM unnest(${roles}::text[], ${scope_ids}::uuid[]) AS p(role, scope_id)';
/**
 * The head of a `query_cell_list` SQL shape, down to its tombstone clause: the
 * two shapes open alike, so the builder's name is what tells them apart.
 */
const list_head = (builder: string): string =>
	`const ${builder} = (order_column: string, order_direction: string): string =>\n` +
	'\t`${CALLER_ROLE_GRANTS_CTE}\n' +
	"\t SELECT ${cell_row_projection('c')} FROM cell c\n" +
	'\t WHERE ($1::bool OR c.deleted_at IS NULL)';
/** `list_head` with the tombstone clause dropped, its parameter still typed. */
const list_head_live_dropped = (builder: string): string =>
	list_head(builder).replace(
		'WHERE ($1::bool OR c.deleted_at IS NULL)',
		'WHERE ($1::bool IS NOT NULL)'
	);

interface SingleFaultSpec {
	readonly name: string;
	readonly form: 'mem' | 'sql' | 'wire';
	readonly direction: CellFaultDirection;
	readonly file: string;
	readonly find: string;
	readonly replace: string;
	readonly equivalent?: string;
	readonly killed_by?: ReadonlyArray<string>;
}

const single = ({ file, find, replace, ...rest }: SingleFaultSpec): CellFault => ({
	...rest,
	edits: [{ file, find, replace }]
});

/** The pair check of the in-memory predicates, a named killer. */
const PAIRS_MEM = 'auth/cell_authorize.pairs.test.ts';
/** The pair check of the SQL forms, a named killer. */
const PAIRS_SQL = 'db/cell_access_sql.pairs.db.test.ts';
/** The stated role-scope cases in the in-memory predicates, a named killer. */
const SCOPE_MEM = 'auth/cell_authorize.role_scope.test.ts';
/** The cell-rules parity suite's in-process legs, a named killer. */
const RULES_PARITY = 'auth/cell_rules_parity.db.test.ts';
/** The stated role-scope cases in the SQL forms, a named killer. */
const SCOPE_SQL = 'db/cell_access_sql.role_scope.db.test.ts';

/** The single faults, each one edit in one form. */
export const CELL_FAULTS_SINGLE: ReadonlyArray<CellFault> = [
	// --- mem: grant_admits
	single({
		name: 'actor_continue_to_return_false',
		form: 'mem',
		direction: 'too_little',
		file: AZ,
		find: `if (auth.actor !== null && g.actor_id === auth.actor.id) return true;\n\t\t\tcontinue;`,
		replace: `if (auth.actor !== null && g.actor_id === auth.actor.id) return true;\n\t\t\treturn false;`
	}),
	single({
		name: 'level_skip_to_return_false',
		form: 'mem',
		direction: 'too_little',
		file: AZ,
		find: `if (required_level === 'editor' && g.level !== 'editor') continue;`,
		replace: `if (required_level === 'editor' && g.level !== 'editor') return false;`,
		killed_by: [PAIRS_MEM]
	}),
	single({
		name: 'level_filter_dropped',
		form: 'mem',
		direction: 'too_much',
		file: AZ,
		find: `if (required_level === 'editor' && g.level !== 'editor') continue;`,
		replace: ``
	}),
	single({
		name: 'role_miss_returns_false',
		form: 'mem',
		direction: 'too_little',
		file: AZ,
		find: `if (matched) return true;`,
		replace: `return matched;`,
		killed_by: [PAIRS_MEM]
	}),
	single({
		name: 'last_grant_wins',
		form: 'mem',
		direction: 'too_little',
		file: AZ,
		find: `if (grants === null) return false;\n\tfor (const g of grants) {`,
		replace: `if (grants === null) return false;\n\tfor (const g of grants.slice(-1)) {`
	}),
	single({
		name: 'first_held_role_only',
		form: 'mem',
		direction: 'too_little',
		file: AZ,
		find: `const matched = auth.role_grants.some(`,
		replace: `const matched = auth.role_grants.slice(0, 1).some(`
	}),
	single({
		name: 'last_held_role_only',
		form: 'mem',
		direction: 'too_little',
		file: AZ,
		find: `const matched = auth.role_grants.some(`,
		replace: `const matched = auth.role_grants.slice(-1).some(`
	}),
	single({
		name: 'scope_compare_dropped',
		form: 'mem',
		direction: 'too_much',
		file: AZ,
		find: `(p) => p.role === g.role && (g.scope_id === null || p.scope_id === g.scope_id)`,
		replace: `(p) => p.role === g.role`
	}),
	single({
		name: 'scope_compare_inverted',
		form: 'mem',
		direction: 'either',
		file: AZ,
		find: `p.scope_id === g.scope_id)`,
		replace: `p.scope_id !== g.scope_id)`
	}),
	single({
		name: 'null_cell_scope_only_global_holder',
		form: 'mem',
		direction: 'too_little',
		file: AZ,
		find: `(g.scope_id === null || p.scope_id === g.scope_id)`,
		replace: `((g.scope_id === null && p.scope_id === null) || p.scope_id === g.scope_id)`
	}),
	single({
		name: 'null_held_scope_matches_any',
		form: 'mem',
		direction: 'too_much',
		file: AZ,
		find: `(g.scope_id === null || p.scope_id === g.scope_id)`,
		replace: `(g.scope_id === null || p.scope_id === null || p.scope_id === g.scope_id)`
	}),
	single({
		name: 'role_compare_dropped',
		form: 'mem',
		direction: 'too_much',
		file: AZ,
		find: `(p) => p.role === g.role && (g.scope_id`,
		replace: `(p) => (g.scope_id`
	}),
	single({
		name: 'role_scope_cross_paired',
		form: 'mem',
		direction: 'too_much',
		file: AZ,
		find: `const matched = auth.role_grants.some(\n\t\t\t(p) => p.role === g.role && (g.scope_id === null || p.scope_id === g.scope_id)\n\t\t);`,
		replace: `const matched =\n\t\t\tauth.role_grants.some((p) => p.role === g.role) &&\n\t\t\t(g.scope_id === null || auth.role_grants.some((p) => p.scope_id === g.scope_id));`
	}),
	single({
		name: 'role_arm_dropped',
		form: 'mem',
		direction: 'too_little',
		file: AZ,
		find: `if (matched) return true;`,
		replace: ``
	}),
	single({
		name: 'actor_compare_dropped',
		form: 'mem',
		direction: 'too_much',
		file: AZ,
		find: `if (auth.actor !== null && g.actor_id === auth.actor.id) return true;`,
		replace: `if (auth.actor !== null) return true;`
	}),
	single({
		name: 'actor_arm_dropped',
		form: 'mem',
		direction: 'too_little',
		file: AZ,
		find: `\t\t\tif (auth.actor !== null && g.actor_id === auth.actor.id) return true;\n`,
		replace: ``
	}),
	single({
		name: 'actor_null_guard_dropped',
		form: 'mem',
		direction: 'too_much',
		file: AZ,
		find: `if (auth.actor !== null && g.actor_id === auth.actor.id) return true;`,
		replace: `if (g.actor_id === auth.actor?.id) return true;`,
		equivalent: '`g.actor_id` is non-null on this branch, and `undefined` never equals it'
	}),
	// --- mem: the tiers
	single({
		name: 'edit_level_from_other_grant',
		form: 'mem',
		direction: 'too_much',
		file: AZ,
		find: `if (grant_admits(auth, grants, 'editor')) return true;`,
		replace: `if (grants !== null && grants.some((g) => g.level === 'editor') && grant_admits(auth, grants, 'viewer')) return true;`,
		killed_by: [PAIRS_MEM]
	}),
	single({
		name: 'view_pending_level_from_other_grant',
		form: 'mem',
		direction: 'too_much',
		file: AZ,
		find: `return auth !== null && grant_admits(auth, grants, 'editor');`,
		replace: `return auth !== null && grants !== null && grants.some((g) => g.level === 'editor') && grant_admits(auth, grants, 'viewer');`
	}),
	single({
		name: 'view_scoped_admin_counts',
		form: 'mem',
		direction: 'too_much',
		file: AZ,
		find: `if (auth && ${ADMIN_GLOBAL}) return true;`,
		replace: `if (auth && auth.role_grants.some((p) => p.role === ROLE_ADMIN)) return true;`
	}),
	single({
		name: 'edit_scoped_admin_counts',
		form: 'mem',
		direction: 'too_much',
		file: AZ,
		find: `if (!auth) return false;\n\tif (${ADMIN_GLOBAL}) return true;\n\tif (cell.created_by === null)`,
		replace: `if (!auth) return false;\n\tif (auth.role_grants.some((p) => p.role === ROLE_ADMIN)) return true;\n\tif (cell.created_by === null)`
	}),
	single({
		name: 'manage_scoped_admin_counts',
		form: 'mem',
		direction: 'too_much',
		file: AZ,
		find: `if (${ADMIN_GLOBAL}) return true;\n\treturn is_owner(auth, cell);`,
		replace: `if (auth.role_grants.some((p) => p.role === ROLE_ADMIN)) return true;\n\treturn is_owner(auth, cell);`
	}),
	single({
		name: 'view_admin_first_held_only',
		form: 'mem',
		direction: 'too_little',
		file: AZ,
		find: `if (auth && ${ADMIN_GLOBAL}) return true;`,
		replace: `if (auth && auth.role_grants[0]?.role === ROLE_ADMIN && auth.role_grants[0]?.scope_id === null) return true;`
	}),
	single({
		name: 'view_admin_dropped',
		form: 'mem',
		direction: 'too_little',
		file: AZ,
		find: `if (auth && ${ADMIN_GLOBAL}) return true;`,
		replace: ``
	}),
	single({
		name: 'edit_admin_dropped',
		form: 'mem',
		direction: 'too_little',
		file: AZ,
		find: `if (!auth) return false;\n\tif (${ADMIN_GLOBAL}) return true;\n\tif (cell.created_by === null)`,
		replace: `if (!auth) return false;\n\tif (cell.created_by === null)`
	}),
	single({
		name: 'manage_admin_dropped',
		form: 'mem',
		direction: 'too_little',
		file: AZ,
		find: `if (${ADMIN_GLOBAL}) return true;\n\treturn is_owner(auth, cell);`,
		replace: `return is_owner(auth, cell);`
	}),
	single({
		name: 'system_guard_dropped',
		form: 'mem',
		direction: 'too_much',
		file: AZ,
		find: `if (cell.created_by === null) return false; // explicit: NULL = admin-only`,
		replace: ``,
		killed_by: ['auth/cell_authorize.system_cell.test.ts', 'auth/cell_rules_parity.db.test.ts']
	}),
	single({
		name: 'system_guard_before_admin',
		form: 'mem',
		direction: 'too_little',
		file: AZ,
		find: `if (${ADMIN_GLOBAL}) return true;\n\tif (cell.created_by === null) return false; // explicit: NULL = admin-only`,
		replace: `if (cell.created_by === null) return false;\n\tif (${ADMIN_GLOBAL}) return true;`
	}),
	single({
		name: 'owner_null_guard_dropped',
		form: 'mem',
		direction: 'too_much',
		file: AZ,
		find: `auth.actor !== null && cell.created_by !== null && cell.created_by === auth.actor.id`,
		replace: `auth.actor !== null && cell.created_by === auth.actor.id`,
		equivalent: 'an actor id is never null, so a null `created_by` never equals it'
	}),
	single({
		name: 'owner_actor_guard_loosened',
		form: 'mem',
		direction: 'too_much',
		file: AZ,
		find: `auth.actor !== null && cell.created_by !== null && cell.created_by === auth.actor.id`,
		replace: `cell.created_by !== null && cell.created_by === auth.actor?.id`,
		equivalent: '`undefined` never equals a uuid'
	}),
	single({
		name: 'owner_compare_dropped',
		form: 'mem',
		direction: 'too_much',
		file: AZ,
		find: `cell.created_by !== null && cell.created_by === auth.actor.id`,
		replace: `cell.created_by !== null`
	}),
	single({
		name: 'view_owner_dropped',
		form: 'mem',
		direction: 'too_little',
		file: AZ,
		find: `if (auth && is_owner(auth, cell)) return true;`,
		replace: ``
	}),
	single({
		name: 'edit_owner_dropped',
		form: 'mem',
		direction: 'too_little',
		file: AZ,
		find: `\tif (is_owner(auth, cell)) return true;\n`,
		replace: ``
	}),
	single({
		name: 'manage_owner_dropped',
		form: 'mem',
		direction: 'too_little',
		file: AZ,
		find: `return is_owner(auth, cell);`,
		replace: `return false;`
	}),
	single({
		name: 'edit_review_gate_dropped',
		form: 'mem',
		direction: 'too_much',
		file: AZ,
		find: `if (!cell_review_admits_editor(cell.review_state)) return false;`,
		replace: ``
	}),
	single({
		name: 'edit_grant_arm_dropped',
		form: 'mem',
		direction: 'too_little',
		file: AZ,
		find: `\tif (grant_admits(auth, grants, 'editor')) return true;\n`,
		replace: ``
	}),
	single({
		name: 'edit_level_widened_to_viewer',
		form: 'mem',
		direction: 'too_much',
		file: AZ,
		find: `if (grant_admits(auth, grants, 'editor')) return true;`,
		replace: `if (grant_admits(auth, grants, 'viewer')) return true;`
	}),
	single({
		name: 'view_public_outside_review_gate',
		form: 'mem',
		direction: 'too_much',
		file: AZ,
		find: `if (cell_review_admits_audience(cell.review_state)) {\n\t\tif (cell.visibility === 'public') return true;`,
		replace: `if (cell.visibility === 'public') return true;\n\tif (cell_review_admits_audience(cell.review_state)) {`
	}),
	single({
		name: 'view_audience_gate_dropped',
		form: 'mem',
		direction: 'too_much',
		file: AZ,
		find: `if (cell_review_admits_audience(cell.review_state)) {`,
		replace: `if (cell.review_state !== '-') {`
	}),
	single({
		name: 'view_public_dropped',
		form: 'mem',
		direction: 'too_little',
		file: AZ,
		find: `if (cell.visibility === 'public') return true;`,
		replace: ``
	}),
	single({
		name: 'view_editor_pending_arm_dropped',
		form: 'mem',
		direction: 'too_little',
		file: AZ,
		find: `return auth !== null && grant_admits(auth, grants, 'editor');`,
		replace: `return false;`
	}),
	single({
		name: 'view_editor_review_gate_dropped',
		form: 'mem',
		direction: 'too_much',
		file: AZ,
		find: `if (cell_review_admits_editor(cell.review_state)) {`,
		replace: `{`
	}),
	single({
		name: 'view_viewer_grant_gives_nothing',
		form: 'mem',
		direction: 'too_little',
		file: AZ,
		find: `if (auth && grant_admits(auth, grants, 'viewer')) return true;`,
		replace: `if (auth && grant_admits(auth, grants, 'editor')) return true;`
	}),
	// --- mem: the review rules
	single({
		name: 'review_editor_admits_rejected',
		form: 'mem',
		direction: 'too_much',
		file: RV,
		find: `CELL_REVIEW_ADMITTED ||\n\treview_state === CELL_REVIEW_PENDING;`,
		replace: `CELL_REVIEW_ADMITTED ||\n\treview_state === CELL_REVIEW_PENDING || review_state === CELL_REVIEW_REJECTED;`
	}),
	single({
		name: 'review_editor_drops_pending',
		form: 'mem',
		direction: 'too_little',
		file: RV,
		find: `review_state === CELL_REVIEW_ADMITTED ||\n\treview_state === CELL_REVIEW_PENDING;`,
		replace: `review_state === CELL_REVIEW_ADMITTED;`
	}),
	single({
		name: 'review_audience_admits_pending',
		form: 'mem',
		direction: 'too_much',
		file: RV,
		find: `review_state === null || review_state === CELL_REVIEW_ADMITTED;`,
		replace: `review_state === null || review_state === CELL_REVIEW_ADMITTED || review_state === CELL_REVIEW_PENDING;`
	}),
	single({
		name: 'review_audience_drops_admitted',
		form: 'mem',
		direction: 'too_little',
		file: RV,
		find: `review_state === null || review_state === CELL_REVIEW_ADMITTED;`,
		replace: `review_state === null;`
	}),
	single({
		name: 'steward_admits_admitted',
		form: 'mem',
		direction: 'too_much',
		file: RV,
		find: `review_state === CELL_REVIEW_PENDING || review_state === CELL_REVIEW_REJECTED;`,
		replace: `review_state === CELL_REVIEW_PENDING || review_state === CELL_REVIEW_REJECTED || review_state === CELL_REVIEW_ADMITTED;`
	}),
	single({
		name: 'steward_drops_rejected',
		form: 'mem',
		direction: 'too_little',
		file: RV,
		find: `review_state === CELL_REVIEW_PENDING || review_state === CELL_REVIEW_REJECTED;`,
		replace: `review_state === CELL_REVIEW_PENDING;`
	}),
	// --- mem: root_reviewer and can_steward_cell
	single({
		name: 'rr_global_moderator_counts',
		form: 'mem',
		direction: 'too_much',
		file: AZ,
		find: `has_any_scoped_role(auth, roles.moderator_roles, root.id)`,
		replace: `(has_any_scoped_role(auth, roles.moderator_roles, root.id) || has_any_scoped_role(auth, roles.moderator_roles, null))`
	}),
	single({
		name: 'rr_moderator_is_manager',
		form: 'mem',
		direction: 'too_much',
		file: AZ,
		find: `return 'moderator';`,
		replace: `return 'manager';`
	}),
	single({
		name: 'rr_moderator_arm_dropped',
		form: 'mem',
		direction: 'too_little',
		file: AZ,
		find: `return 'moderator';`,
		replace: `return null;`
	}),
	single({
		name: 'rr_manager_arm_dropped',
		form: 'mem',
		direction: 'too_little',
		file: AZ,
		find: `if (can_manage_cell(auth, root)) return 'manager';`,
		replace: ``
	}),
	single({
		name: 'rr_owner_manager_dropped',
		form: 'mem',
		direction: 'too_little',
		file: AZ,
		find: `if (can_manage_cell(auth, root)) return 'manager';`,
		replace: `if (${ADMIN_GLOBAL}) return 'manager';`
	}),
	single({
		name: 'rr_moderator_tombstone_dropped',
		form: 'mem',
		direction: 'too_much',
		file: AZ,
		find: `if (root.deleted_at === null && has_any_scoped_role(`,
		replace: `if (has_any_scoped_role(`
	}),
	single({
		name: 'rr_moderator_first_held_only',
		form: 'mem',
		direction: 'too_little',
		file: AZ,
		find: `has_any_scoped_role(auth, roles.moderator_roles, root.id)`,
		replace: `has_any_scoped_role({ ...auth, role_grants: auth.role_grants.slice(0, 1) }, roles.moderator_roles, root.id)`
	}),
	single({
		name: 'rr_moderator_last_held_only',
		form: 'mem',
		direction: 'too_little',
		file: AZ,
		find: `has_any_scoped_role(auth, roles.moderator_roles, root.id)`,
		replace: `has_any_scoped_role({ ...auth, role_grants: auth.role_grants.slice(-1) }, roles.moderator_roles, root.id)`,
		killed_by: [PAIRS_MEM]
	}),
	single({
		name: 'rr_scoped_admin_manager',
		form: 'mem',
		direction: 'too_much',
		file: AZ,
		find: `if (can_manage_cell(auth, root)) return 'manager';`,
		replace: `if (can_manage_cell(auth, root) || auth.role_grants.some((p) => p.role === ROLE_ADMIN && p.scope_id === root.id)) return 'manager';`,
		killed_by: ['auth/cell_authorize.scoped_admin.test.ts', PAIRS_MEM]
	}),
	single({
		name: 'steward_root_match_dropped',
		form: 'mem',
		direction: 'too_much',
		file: AZ,
		find: `\tcell.root_id === root.id &&\n`,
		replace: ``
	}),
	single({
		name: 'steward_tombstone_dropped',
		form: 'mem',
		direction: 'too_much',
		file: AZ,
		find: `root.deleted_at === null &&\n\troot_reviewer(`,
		replace: `root_reviewer(`
	}),
	single({
		name: 'steward_reviewer_check_dropped',
		form: 'mem',
		direction: 'too_much',
		file: AZ,
		find: `root.deleted_at === null &&\n\troot_reviewer(auth, root, roles) !== null;`,
		replace: `root.deleted_at === null;`
	}),

	// --- sql: the grant-admits predicate and its CTE
	single({
		name: 'sql_scope_compare_dropped',
		form: 'sql',
		direction: 'too_much',
		file: VS,
		find: `\n\t           AND (\${g_alias}.scope_id IS NULL OR p.scope_id IS NOT DISTINCT FROM \${g_alias}.scope_id)`,
		replace: ``
	}),
	single({
		name: 'sql_scope_compare_inverted',
		form: 'sql',
		direction: 'either',
		file: VS,
		find: `p.scope_id IS NOT DISTINCT FROM \${g_alias}.scope_id`,
		replace: `p.scope_id IS DISTINCT FROM \${g_alias}.scope_id`
	}),
	single({
		name: 'sql_null_cell_scope_only_global',
		form: 'sql',
		direction: 'too_little',
		file: VS,
		find: `AND (\${g_alias}.scope_id IS NULL OR p.scope_id IS NOT DISTINCT FROM \${g_alias}.scope_id)`,
		replace: `AND (p.scope_id IS NOT DISTINCT FROM \${g_alias}.scope_id)`
	}),
	single({
		name: 'sql_distinct_to_equals',
		form: 'sql',
		direction: 'too_little',
		file: VS,
		find: `p.scope_id IS NOT DISTINCT FROM \${g_alias}.scope_id`,
		replace: `p.scope_id = \${g_alias}.scope_id`,
		equivalent:
			'a NULL grant scope is taken by the first disjunct, and a NULL held scope against a non-NULL grant scope is false either way'
	}),
	single({
		name: 'sql_null_held_scope_matches_any',
		form: 'sql',
		direction: 'too_much',
		file: VS,
		find: `p.scope_id IS NOT DISTINCT FROM \${g_alias}.scope_id`,
		replace: `(p.scope_id IS NULL OR p.scope_id = \${g_alias}.scope_id)`
	}),
	single({
		name: 'sql_role_compare_dropped',
		form: 'sql',
		direction: 'too_much',
		file: VS,
		find: `WHERE p.role = \${g_alias}.role`,
		replace: `WHERE TRUE`
	}),
	single({
		name: 'sql_role_scope_cross_paired',
		form: 'sql',
		direction: 'too_much',
		file: VS,
		find: `AND EXISTS (\n\t         SELECT 1 FROM caller_role_grants p\n\t         WHERE p.role = \${g_alias}.role\n\t           AND (\${g_alias}.scope_id IS NULL OR p.scope_id IS NOT DISTINCT FROM \${g_alias}.scope_id)\n\t       )`,
		replace: `AND EXISTS (SELECT 1 FROM caller_role_grants p WHERE p.role = \${g_alias}.role)\n\t       AND (\${g_alias}.scope_id IS NULL OR EXISTS (SELECT 1 FROM caller_role_grants p WHERE p.scope_id = \${g_alias}.scope_id))`
	}),
	single({
		name: 'sql_role_arm_dropped',
		form: 'sql',
		direction: 'too_little',
		file: VS,
		find: `\${g_alias}.role IS NOT NULL\n`,
		replace: `FALSE\n`
	}),
	single({
		name: 'sql_cte_unnest_cross_product',
		form: 'sql',
		direction: 'too_much',
		file: VS,
		find: VIEW_CTE,
		replace: `SELECT role, scope_id FROM unnest(\${roles}::text[]) AS r(role), unnest(\${scope_ids}::uuid[]) AS s(scope_id)`
	}),
	single({
		name: 'sql_cte_limit_1',
		form: 'sql',
		direction: 'too_little',
		file: VS,
		find: VIEW_CTE,
		replace: `${VIEW_CTE} LIMIT 1`
	}),
	single({
		name: 'sql_cte_last_only',
		form: 'sql',
		direction: 'too_little',
		file: VS,
		find: VIEW_CTE,
		replace: VIEW_CTE.replace(
			'AS p(role, scope_id)',
			'WITH ORDINALITY AS p(role, scope_id, n) ORDER BY n DESC LIMIT 1'
		)
	}),
	single({
		name: 'sql_actor_null_guard_dropped',
		form: 'sql',
		direction: 'too_much',
		file: VS,
		find: `(\${actor_id}::uuid IS NOT NULL AND \${g_alias}.actor_id = \${actor_id})`,
		replace: `(\${g_alias}.actor_id = \${actor_id})`,
		equivalent: '`NULL = x` is NULL, not true'
	}),
	single({
		name: 'sql_actor_arm_dropped',
		form: 'sql',
		direction: 'too_little',
		file: VS,
		find: `(\${actor_id}::uuid IS NOT NULL AND \${g_alias}.actor_id = \${actor_id})`,
		replace: `(\${actor_id}::uuid IS NOT NULL AND FALSE)`
	}),
	// --- sql: the view predicate
	single({
		name: 'sql_admin_arm_dropped',
		form: 'sql',
		direction: 'too_little',
		file: VS,
		find: `\${is_admin}::bool\n`,
		replace: `(\${is_admin}::bool AND FALSE)\n`
	}),
	single({
		name: 'sql_owner_arm_dropped',
		form: 'sql',
		direction: 'too_little',
		file: VS,
		find: `OR (\${actor_id}::uuid IS NOT NULL AND \${c_alias}.created_by = \${actor_id})`,
		replace: `OR FALSE`
	}),
	single({
		name: 'sql_owner_actor_guard_dropped',
		form: 'sql',
		direction: 'too_much',
		file: VS,
		find: `OR (\${actor_id}::uuid IS NOT NULL AND \${c_alias}.created_by = \${actor_id})`,
		replace: `OR (\${c_alias}.created_by = \${actor_id})`,
		equivalent: '`NULL = x` is NULL, not true'
	}),
	single({
		name: 'sql_public_arm_dropped',
		form: 'sql',
		direction: 'too_little',
		file: VS,
		find: `\${c_alias}.visibility = 'public'\n`,
		replace: `FALSE\n`
	}),
	single({
		name: 'sql_public_outside_review_gate',
		form: 'sql',
		direction: 'too_much',
		file: VS,
		find: `OR (\${cell_review_admits_audience_sql(c_alias)} AND (\n\t       \${c_alias}.visibility = 'public'\n\t       OR`,
		replace: `OR \${c_alias}.visibility = 'public'\n\t     OR (\${cell_review_admits_audience_sql(c_alias)} AND (\n\t       FALSE\n\t       OR`
	}),
	single({
		name: 'sql_viewer_grant_arm_dropped',
		form: 'sql',
		direction: 'too_little',
		file: VS,
		find: `WHERE g.cell_id = \${c_alias}.id AND \${cell_grant_admits_caller_sql('g', actor_id)}`,
		replace: `WHERE FALSE`
	}),
	single({
		name: 'sql_editor_level_from_other_grant',
		form: 'sql',
		direction: 'too_much',
		file: VS,
		find: `WHERE g.cell_id = \${c_alias}.id AND g.level = 'editor'\n`,
		replace: `WHERE g.cell_id = \${c_alias}.id AND EXISTS (SELECT 1 FROM cell_grant g2 WHERE g2.cell_id = \${c_alias}.id AND g2.level = 'editor')\n`,
		killed_by: [PAIRS_SQL]
	}),
	single({
		name: 'sql_editor_arm_any_level',
		form: 'sql',
		direction: 'too_much',
		file: VS,
		find: `WHERE g.cell_id = \${c_alias}.id AND g.level = 'editor'\n`,
		replace: `WHERE g.cell_id = \${c_alias}.id\n`
	}),
	single({
		name: 'sql_editor_arm_dropped',
		form: 'sql',
		direction: 'too_little',
		file: VS,
		find: `OR (\${cell_review_admits_editor_sql(c_alias)} AND \${actor_id}::uuid IS NOT NULL AND EXISTS (`,
		replace: `OR (FALSE AND \${actor_id}::uuid IS NOT NULL AND EXISTS (`
	}),
	single({
		name: 'sql_viewer_grant_actor_guard_dropped',
		form: 'sql',
		direction: 'too_much',
		file: VS,
		find: `OR (\${actor_id}::uuid IS NOT NULL AND EXISTS (`,
		replace: `OR (TRUE AND EXISTS (`,
		equivalent: EQUIVALENT_ACTOR_GUARD
	}),
	single({
		name: 'sql_editor_arm_actor_guard_dropped',
		form: 'sql',
		direction: 'too_much',
		file: VS,
		find: `AND \${actor_id}::uuid IS NOT NULL AND EXISTS (`,
		replace: `AND TRUE AND EXISTS (`,
		equivalent: EQUIVALENT_ACTOR_GUARD
	}),
	// --- sql: the level, `cell_access_sql`
	single({
		name: 'sql_access_admin_dropped',
		form: 'sql',
		direction: 'too_little',
		file: VS,
		find: `WHEN \${is_admin}::bool THEN 'manage'`,
		replace: `WHEN FALSE THEN 'manage'`
	}),
	single({
		name: 'sql_access_owner_dropped',
		form: 'sql',
		direction: 'too_little',
		file: VS,
		find: `WHEN \${actor_id}::uuid IS NOT NULL AND \${c_alias}.created_by = \${actor_id} THEN 'manage'`,
		replace: `WHEN FALSE THEN 'manage'`
	}),
	single({
		name: 'sql_access_owner_edits_only',
		form: 'sql',
		direction: 'too_little',
		file: VS,
		find: `WHEN \${actor_id}::uuid IS NOT NULL AND \${c_alias}.created_by = \${actor_id} THEN 'manage'`,
		replace: `WHEN \${actor_id}::uuid IS NOT NULL AND \${c_alias}.created_by = \${actor_id} THEN 'edit'`
	}),
	single({
		name: 'sql_access_editor_manages',
		form: 'sql',
		direction: 'too_much',
		file: VS,
		find: `\t       ) THEN 'edit'`,
		replace: `\t       ) THEN 'manage'`
	}),
	single({
		name: 'sql_access_edit_owned_guard_dropped',
		form: 'sql',
		direction: 'too_much',
		file: VS,
		find: `WHEN \${c_alias}.created_by IS NOT NULL\n`,
		replace: `WHEN TRUE\n`
	}),
	single({
		name: 'sql_access_edit_review_gate_dropped',
		form: 'sql',
		direction: 'too_much',
		file: VS,
		find: `\t       AND \${cell_review_admits_editor_sql(c_alias)}\n\t       AND EXISTS (\n`,
		replace: `\t       AND EXISTS (\n`
	}),
	single({
		name: 'sql_access_edit_any_level',
		form: 'sql',
		direction: 'too_much',
		file: VS,
		find: `WHERE e.cell_id = \${c_alias}.id AND e.level = 'editor'`,
		replace: `WHERE e.cell_id = \${c_alias}.id`
	}),
	single({
		name: 'sql_access_edit_level_from_other_grant',
		form: 'sql',
		direction: 'too_much',
		file: VS,
		find: `WHERE e.cell_id = \${c_alias}.id AND e.level = 'editor'`,
		replace: `WHERE e.cell_id = \${c_alias}.id AND EXISTS (SELECT 1 FROM cell_grant e2 WHERE e2.cell_id = e.cell_id AND e2.level = 'editor')`
	}),
	single({
		name: 'sql_access_edit_arm_dropped',
		form: 'sql',
		direction: 'too_little',
		file: VS,
		find: `\t       ) THEN 'edit'`,
		replace: `\t       ) AND FALSE THEN 'edit'`
	}),
	single({
		name: 'sql_access_view_arm_dropped',
		form: 'sql',
		direction: 'too_little',
		file: VS,
		find: `WHEN \${can_view_cell_sql(c_alias, params)} THEN 'view'`,
		replace: `WHEN FALSE THEN 'view'`
	}),
	single({
		name: 'sql_access_view_before_edit',
		form: 'sql',
		direction: 'too_little',
		file: VS,
		find: `\t     WHEN \${c_alias}.created_by IS NOT NULL\n\t       AND \${cell_review_admits_editor_sql(c_alias)}\n\t       AND EXISTS (\n\t         SELECT 1 FROM cell_grant e\n\t         WHERE e.cell_id = \${c_alias}.id AND e.level = 'editor'\n\t           AND \${cell_grant_admits_caller_sql('e', actor_id)}\n\t       ) THEN 'edit'\n\t     WHEN \${can_view_cell_sql(c_alias, params)} THEN 'view'\n`,
		replace: `\t     WHEN \${can_view_cell_sql(c_alias, params)} THEN 'view'\n\t     WHEN \${c_alias}.created_by IS NOT NULL\n\t       AND \${cell_review_admits_editor_sql(c_alias)}\n\t       AND EXISTS (\n\t         SELECT 1 FROM cell_grant e\n\t         WHERE e.cell_id = \${c_alias}.id AND e.level = 'editor'\n\t           AND \${cell_grant_admits_caller_sql('e', actor_id)}\n\t       ) THEN 'edit'\n`
	}),
	// --- sql: the review rules
	single({
		name: 'sql_editor_admits_rejected',
		form: 'sql',
		direction: 'too_much',
		file: RV,
		find: `IN ('\${CELL_REVIEW_ADMITTED}', '\${CELL_REVIEW_PENDING}'))\``,
		replace: `IN ('\${CELL_REVIEW_ADMITTED}', '\${CELL_REVIEW_PENDING}', '\${CELL_REVIEW_REJECTED}'))\``
	}),
	single({
		name: 'sql_editor_drops_pending',
		form: 'sql',
		direction: 'too_little',
		file: RV,
		find: `IN ('\${CELL_REVIEW_ADMITTED}', '\${CELL_REVIEW_PENDING}'))\``,
		replace: `IN ('\${CELL_REVIEW_ADMITTED}'))\``
	}),
	single({
		name: 'sql_audience_admits_pending',
		form: 'sql',
		direction: 'too_much',
		file: RV,
		find: `\${alias}.review_state = '\${CELL_REVIEW_ADMITTED}')\`;`,
		replace: `\${alias}.review_state IN ('\${CELL_REVIEW_ADMITTED}', '\${CELL_REVIEW_PENDING}'))\`;`
	}),
	single({
		name: 'sql_audience_drops_admitted',
		form: 'sql',
		direction: 'too_little',
		file: RV,
		find: `\${alias}.review_state IS NULL OR \${alias}.review_state = '\${CELL_REVIEW_ADMITTED}')\`;`,
		replace: `\${alias}.review_state IS NULL)\`;`
	}),
	single({
		name: 'sql_steward_admits_admitted',
		form: 'sql',
		direction: 'too_much',
		file: RV,
		find: `\`\${alias}.review_state IN ('\${CELL_REVIEW_PENDING}', '\${CELL_REVIEW_REJECTED}')\`;`,
		replace: `\`\${alias}.review_state IN ('\${CELL_REVIEW_PENDING}', '\${CELL_REVIEW_REJECTED}', '\${CELL_REVIEW_ADMITTED}')\`;`
	}),
	single({
		name: 'sql_steward_drops_rejected',
		form: 'sql',
		direction: 'too_little',
		file: RV,
		find: `\`\${alias}.review_state IN ('\${CELL_REVIEW_PENDING}', '\${CELL_REVIEW_REJECTED}')\`;`,
		replace: `\`\${alias}.review_state IN ('\${CELL_REVIEW_PENDING}')\`;`
	}),
	// --- sql: the viewer binding
	single({
		name: 'sql_viewer_scoped_admin',
		form: 'sql',
		direction: 'too_much',
		file: AZ,
		find: `is_admin: ${ADMIN_GLOBAL},`,
		replace: `is_admin: auth.role_grants.some((p) => p.role === ROLE_ADMIN),`
	}),
	single({
		name: 'sql_viewer_admin_dropped',
		form: 'sql',
		direction: 'too_little',
		file: AZ,
		find: `is_admin: ${ADMIN_GLOBAL},`,
		replace: `is_admin: false,`
	}),
	single({
		name: 'sql_viewer_actor_dropped',
		form: 'sql',
		direction: 'too_little',
		file: VS,
		find: `viewer.actor_id,`,
		replace: `null,`
	}),
	single({
		name: 'sql_viewer_role_grants_dropped',
		form: 'sql',
		direction: 'too_little',
		file: AZ,
		find: `role_grants: auth.role_grants\n`,
		replace: `role_grants: []\n`
	}),
	single({
		name: 'sql_viewer_scopes_reversed',
		form: 'sql',
		direction: 'either',
		file: VS,
		find: `viewer.role_grants.map((g) => g.scope_id)\n`,
		replace: `viewer.role_grants.map((g) => g.scope_id).reverse()\n`
	}),
	single({
		name: 'sql_viewer_anonymous_admin',
		form: 'sql',
		direction: 'too_much',
		file: AZ,
		find: `if (auth === null || auth.actor === null) return CELL_VIEWER_ANONYMOUS;`,
		replace: `if (auth === null || auth.actor === null) return { kind: 'unrestricted' };`
	}),
	single({
		name: 'sql_viewer_unrestricted_filters',
		form: 'sql',
		direction: 'too_little',
		file: VS,
		find: `return [true, null, [], []];`,
		replace: `return [false, null, [], []];`
	}),
	// --- sql: query_cell_list
	single({
		name: 'sql_field_targets_tombstone_dropped',
		form: 'sql',
		direction: 'too_much',
		file: FQ,
		find: `\t\t   AND t.deleted_at IS NULL\n`,
		replace: ``,
		killed_by: ['db/cell_access_sql.db.test.ts', 'auth/cell_rules_parity.db.test.ts']
	}),
	single({
		name: 'sql_field_sources_tombstone_dropped',
		form: 'sql',
		direction: 'too_much',
		file: FQ,
		find: `\t\t   AND s.deleted_at IS NULL\n`,
		replace: ``,
		killed_by: ['db/cell_access_sql.db.test.ts', 'auth/cell_rules_parity.db.test.ts']
	}),
	single({
		name: 'sql_item_children_tombstone_dropped',
		form: 'sql',
		direction: 'too_much',
		file: IQ,
		find: `WHERE i.parent_id = $1\n\t\t   AND c.deleted_at IS NULL\n`,
		replace: `WHERE i.parent_id = $1\n`,
		killed_by: ['db/cell_access_sql.db.test.ts', 'auth/cell_rules_parity.db.test.ts']
	}),
	single({
		name: 'sql_item_parents_tombstone_dropped',
		form: 'sql',
		direction: 'too_much',
		file: IQ,
		find: `\t\t   AND p.deleted_at IS NULL\n`,
		replace: ``,
		killed_by: ['db/cell_access_sql.db.test.ts', 'auth/cell_rules_parity.db.test.ts']
	}),
	single({
		name: 'sql_list_tombstone_dropped',
		form: 'sql',
		direction: 'too_much',
		file: CQ,
		find: list_head('build_general_sql'),
		replace: list_head_live_dropped('build_general_sql'),
		killed_by: ['db/cell_access_sql.db.test.ts', 'auth/cell_rules_parity.db.test.ts']
	}),
	single({
		name: 'sql_steward_arm_dropped',
		form: 'sql',
		direction: 'too_little',
		file: CQ,
		find: `OR ($7::uuid IS NOT NULL AND c.root_id IS NOT NULL AND`,
		replace: `OR (FALSE AND c.root_id IS NOT NULL AND`
	}),
	single({
		name: 'sql_steward_actor_guard_dropped',
		form: 'sql',
		direction: 'too_much',
		file: CQ,
		find: `OR ($7::uuid IS NOT NULL AND c.root_id IS NOT NULL AND`,
		replace: `OR (c.root_id IS NOT NULL AND`,
		equivalent: EQUIVALENT_STEWARD_ACTOR_GUARD
	}),
	single({
		name: 'sql_steward_root_match_dropped',
		form: 'sql',
		direction: 'too_much',
		file: CQ,
		find: `WHERE r.id = c.root_id AND r.deleted_at IS NULL`,
		replace: `WHERE r.deleted_at IS NULL`
	}),
	single({
		name: 'sql_steward_root_tombstone_dropped',
		form: 'sql',
		direction: 'too_much',
		file: CQ,
		find: `WHERE r.id = c.root_id AND r.deleted_at IS NULL`,
		replace: `WHERE r.id = c.root_id`
	}),
	single({
		name: 'sql_steward_reviewer_dropped',
		form: 'sql',
		direction: 'too_little',
		file: CQ,
		find: `AND \${root_reviewer_sql('r', { is_admin: '$6', actor_id: '$7' }, '$16')} IS NOT NULL`,
		replace: `AND (\${root_reviewer_sql('r', { is_admin: '$6', actor_id: '$7' }, '$16')} IS NOT NULL AND FALSE)`
	}),
	single({
		name: 'sql_steward_reviewer_ignored',
		form: 'sql',
		direction: 'too_much',
		file: CQ,
		find: `AND \${root_reviewer_sql('r', { is_admin: '$6', actor_id: '$7' }, '$16')} IS NOT NULL`,
		replace: `AND (\${root_reviewer_sql('r', { is_admin: '$6', actor_id: '$7' }, '$16')} IS NOT NULL OR TRUE)`
	}),
	single({
		name: 'sql_shared_with_owner_guard_dropped',
		form: 'sql',
		direction: 'too_much',
		file: CQ,
		find: `\t   AND c.created_by IS DISTINCT FROM $7\n`,
		replace: ``,
		killed_by: ['db/cell_queries.shared_with.db.test.ts', 'auth/cell_rules_parity.db.test.ts']
	}),
	single({
		name: 'sql_shared_with_actor_guard_dropped',
		form: 'sql',
		direction: 'too_much',
		file: CQ,
		find: `\t   AND $7::uuid IS NOT NULL\n\t   AND c.created_by IS DISTINCT FROM $7\n`,
		replace: `\t   AND c.created_by IS DISTINCT FROM $7\n`,
		equivalent: EQUIVALENT_SHARED_WITH_ACTOR_GUARD
	}),
	single({
		name: 'sql_shared_with_tombstone_dropped',
		form: 'sql',
		direction: 'too_much',
		file: CQ,
		find: list_head('build_shared_with_sql'),
		replace: list_head_live_dropped('build_shared_with_sql'),
		killed_by: ['db/cell_access_sql.db.test.ts', 'auth/cell_rules_parity.db.test.ts']
	}),
	single({
		name: 'sql_shared_with_audience_gate_dropped',
		form: 'sql',
		direction: 'too_much',
		file: CQ,
		find: `(\${cell_review_admits_audience_sql('c')} AND c.id IN (`,
		replace: `(TRUE AND c.id IN (`
	}),
	single({
		name: 'sql_shared_with_editor_arm_dropped',
		form: 'sql',
		direction: 'too_little',
		file: CQ,
		find: `OR (\${cell_review_admits_editor_sql('c')} AND c.id IN (`,
		replace: `OR (FALSE AND c.id IN (`
	}),
	single({
		name: 'sql_shared_with_editor_level_dropped',
		form: 'sql',
		direction: 'too_much',
		file: CQ,
		find: `WHERE g.level = 'editor' AND \${cell_grant_admits_caller_sql('g', '$7')}`,
		replace: `WHERE \${cell_grant_admits_caller_sql('g', '$7')}`
	}),
	single({
		name: 'sql_shared_with_editor_level_from_other_grant',
		form: 'sql',
		direction: 'too_much',
		file: CQ,
		find: `WHERE g.level = 'editor' AND \${cell_grant_admits_caller_sql('g', '$7')}`,
		replace: `WHERE EXISTS (SELECT 1 FROM cell_grant g2 WHERE g2.cell_id = g.cell_id AND g2.level = 'editor') AND \${cell_grant_admits_caller_sql('g', '$7')}`,
		killed_by: [PAIRS_SQL]
	}),
	// --- sql: the deep-clone load and the relation lists, each embedding the view predicate
	single({
		name: 'sql_load_within_view_dropped',
		form: 'sql',
		direction: 'too_much',
		file: CQ,
		find: `WHERE c.deleted_at IS NULL AND \${can_view_cell_sql('c', { is_admin: '$3', actor_id: '$4' })}`,
		replace: `WHERE c.deleted_at IS NULL AND (\${can_view_cell_sql('c', { is_admin: '$3', actor_id: '$4' })} OR TRUE)`
	}),
	single({
		name: 'sql_load_within_tombstone_dropped',
		form: 'sql',
		direction: 'too_much',
		file: CQ,
		find: `WHERE c.deleted_at IS NULL AND \${can_view_cell_sql('c', { is_admin: '$3', actor_id: '$4' })}`,
		replace: `WHERE \${can_view_cell_sql('c', { is_admin: '$3', actor_id: '$4' })}`
	}),
	single({
		name: 'sql_item_move_view_dropped',
		form: 'sql',
		direction: 'too_much',
		file: IQ,
		find: `\t       AND \${can_view_cell_sql('c', { is_admin: '$4', actor_id: '$5' })}\n\t\t   )`,
		replace: `\t       AND (\${can_view_cell_sql('c', { is_admin: '$4', actor_id: '$5' })} OR TRUE)\n\t\t   )`,
		killed_by: [RULES_PARITY]
	}),
	single({
		name: 'sql_item_children_view_dropped',
		form: 'sql',
		direction: 'too_much',
		file: IQ,
		find: `AND \${can_view_cell_sql('c', { is_admin: '$4', actor_id: '$5' })}\n\t\t   AND ($3::text IS NULL OR i.position > $3)`,
		replace: `AND (\${can_view_cell_sql('c', { is_admin: '$4', actor_id: '$5' })} OR TRUE)\n\t\t   AND ($3::text IS NULL OR i.position > $3)`,
		killed_by: [RULES_PARITY]
	}),
	single({
		name: 'sql_item_parents_view_dropped',
		form: 'sql',
		direction: 'too_much',
		file: IQ,
		find: `AND \${can_view_cell_sql('p', { is_admin: '$3', actor_id: '$4' })}`,
		replace: `AND (\${can_view_cell_sql('p', { is_admin: '$3', actor_id: '$4' })} OR TRUE)`
	}),
	single({
		name: 'sql_field_targets_view_dropped',
		form: 'sql',
		direction: 'too_much',
		file: FQ,
		find: `AND \${can_view_cell_sql('t', { is_admin: '$4', actor_id: '$5' })}`,
		replace: `AND (\${can_view_cell_sql('t', { is_admin: '$4', actor_id: '$5' })} OR TRUE)`,
		killed_by: [RULES_PARITY]
	}),
	single({
		name: 'sql_field_sources_view_dropped',
		form: 'sql',
		direction: 'too_much',
		file: FQ,
		find: `AND \${can_view_cell_sql('s', { is_admin: '$3', actor_id: '$4' })}`,
		replace: `AND (\${can_view_cell_sql('s', { is_admin: '$3', actor_id: '$4' })} OR TRUE)`
	}),
	// --- sql: query_cell_proposal_list
	single({
		name: 'sql_proposal_admin_dropped',
		form: 'sql',
		direction: 'too_little',
		file: PQ,
		find: `AND ($5::bool OR p.created_by = $4::uuid OR EXISTS (`,
		replace: `AND (($5::bool AND FALSE) OR p.created_by = $4::uuid OR EXISTS (`
	}),
	single({
		name: 'sql_proposal_author_dropped',
		form: 'sql',
		direction: 'too_little',
		file: PQ,
		find: `AND ($5::bool OR p.created_by = $4::uuid OR EXISTS (`,
		replace: `AND ($5::bool OR EXISTS (`
	}),
	single({
		name: 'sql_proposal_root_tombstone_dropped',
		form: 'sql',
		direction: 'too_much',
		file: PQ,
		find: `WHERE r.id = p.root_id AND r.deleted_at IS NULL`,
		replace: `WHERE r.id = p.root_id`
	}),
	single({
		name: 'sql_proposal_root_match_dropped',
		form: 'sql',
		direction: 'too_much',
		file: PQ,
		find: `WHERE r.id = p.root_id AND r.deleted_at IS NULL`,
		replace: `WHERE r.deleted_at IS NULL`
	}),
	single({
		name: 'sql_proposal_cell_tombstone_dropped',
		form: 'sql',
		direction: 'too_much',
		file: PQ,
		find: `JOIN cell c ON c.id = p.cell_id AND c.deleted_at IS NULL`,
		replace: `JOIN cell c ON c.id = p.cell_id`
	}),
	single({
		name: 'sql_proposal_reviewer_dropped',
		form: 'sql',
		direction: 'too_little',
		file: PQ,
		find: `AND \${root_reviewer_sql('r', { is_admin: '$5', actor_id: '$4' }, '$10')} IS NOT NULL`,
		replace: `AND (\${root_reviewer_sql('r', { is_admin: '$5', actor_id: '$4' }, '$10')} IS NOT NULL AND FALSE)`
	}),
	// --- sql: the reviewer of a root, which the steward arm and the proposal list embed
	single({
		name: 'sql_reviewer_admin_dropped',
		form: 'sql',
		direction: 'too_little',
		file: VS,
		find: `WHEN \${is_admin}::bool OR (\${actor_id}::uuid IS NOT NULL AND \${r_alias}.created_by = \${actor_id}) THEN 'manager'`,
		replace: `WHEN (\${actor_id}::uuid IS NOT NULL AND \${r_alias}.created_by = \${actor_id}) THEN 'manager'`
	}),
	single({
		name: 'sql_reviewer_owner_dropped',
		form: 'sql',
		direction: 'too_little',
		file: VS,
		find: `WHEN \${is_admin}::bool OR (\${actor_id}::uuid IS NOT NULL AND \${r_alias}.created_by = \${actor_id}) THEN 'manager'`,
		replace: `WHEN \${is_admin}::bool THEN 'manager'`
	}),
	single({
		name: 'sql_reviewer_moderator_dropped',
		form: 'sql',
		direction: 'too_little',
		file: VS,
		find: `WHEN \${r_alias}.deleted_at IS NULL AND EXISTS (`,
		replace: `WHEN FALSE AND EXISTS (`
	}),
	single({
		name: 'sql_reviewer_moderator_tombstone_dropped',
		form: 'sql',
		direction: 'too_much',
		file: VS,
		find: `WHEN \${r_alias}.deleted_at IS NULL AND EXISTS (`,
		replace: `WHEN EXISTS (`
	}),
	single({
		name: 'sql_reviewer_global_moderator',
		form: 'sql',
		direction: 'too_much',
		file: VS,
		find: `AND m.scope_id = \${r_alias}.id`,
		replace: `AND (m.scope_id = \${r_alias}.id OR m.scope_id IS NULL)`
	}),
	single({
		name: 'sql_reviewer_any_scope',
		form: 'sql',
		direction: 'too_much',
		file: VS,
		find: `AND m.scope_id = \${r_alias}.id`,
		replace: `AND m.scope_id IS NOT NULL`
	}),
	single({
		name: 'sql_reviewer_any_role',
		form: 'sql',
		direction: 'too_much',
		file: VS,
		find: `WHERE m.role = ANY(\${moderator_roles}::text[])`,
		replace: `WHERE \${moderator_roles}::text[] IS NOT NULL`,
		killed_by: ['db/cell_proposal_queries.list.db.test.ts', 'auth/cell_rules_parity.db.test.ts']
	}),
	single({
		name: 'sql_reviewer_arms_swapped',
		form: 'sql',
		direction: 'too_little',
		file: VS,
		find: `\t     WHEN \${is_admin}::bool OR (\${actor_id}::uuid IS NOT NULL AND \${r_alias}.created_by = \${actor_id}) THEN 'manager'\n\t     WHEN \${r_alias}.deleted_at IS NULL AND EXISTS (\n\t       SELECT 1 FROM caller_role_grants m\n\t       WHERE m.role = ANY(\${moderator_roles}::text[]) AND m.scope_id = \${r_alias}.id\n\t     ) THEN 'moderator'\n`,
		replace: `\t     WHEN \${r_alias}.deleted_at IS NULL AND EXISTS (\n\t       SELECT 1 FROM caller_role_grants m\n\t       WHERE m.role = ANY(\${moderator_roles}::text[]) AND m.scope_id = \${r_alias}.id\n\t     ) THEN 'moderator'\n\t     WHEN \${is_admin}::bool OR (\${actor_id}::uuid IS NOT NULL AND \${r_alias}.created_by = \${actor_id}) THEN 'manager'\n`
	}),
	// --- sql: query_cell_grants_for_caller_in_cells
	single({
		name: 'sql_gfc_actor_only',
		form: 'sql',
		direction: 'too_little',
		file: GQ,
		find: `AND \${cell_grant_admits_caller_sql('g', '$2')}`,
		replace: `AND \${cell_grant_admits_caller_sql('g', '$2')} AND g.actor_id IS NOT NULL`
	}),

	// --- wire: what a response says the caller may do or see
	single({
		name: 'wire_can_grant_from_edit',
		form: 'wire',
		direction: 'too_much',
		file: CA,
		find: `const can_grant = can_manage_cell(auth, row);`,
		replace: `const can_grant = can_edit_cell(auth, row, grants);`
	}),
	single({
		name: 'wire_can_edit_from_view',
		form: 'wire',
		direction: 'too_much',
		file: CA,
		find: `const can_edit = can_edit_cell(auth, row, grants);`,
		replace: `const can_edit = can_view_cell(auth, row, grants);`
	}),
	single({
		name: 'wire_decided_by_shown_to_all',
		form: 'wire',
		direction: 'too_much',
		file: PA,
		find: `const show_decided_by = is_reviewer || is_admin;`,
		replace: `const show_decided_by = true;`
	}),
	single({
		name: 'wire_review_list_reads_all',
		form: 'wire',
		direction: 'too_much',
		file: PA,
		find: `const reads_all = is_reviewer || can_manage_cell(auth, cell);`,
		replace: `const reads_all = true;`
	}),
	// --- wire: the steward arm's reach, the far ends of edges, grant revoke, visibility
	single({
		name: 'wire_clone_admits_steward',
		form: 'wire',
		direction: 'too_much',
		file: CA,
		find: `const source = await require_viewable_cell(ctx, auth, input.source_id);`,
		replace:
			`const source = await query_cell_get(ctx, input.source_id);\n` +
			`\t\tif (!source) throw cell_not_found_error();\n` +
			`\t\tawait admit_viewable_or_stewarded_cell(ctx, auth, source, await query_cell_grant_list_for_cell(ctx, source.id), roles);`,
		killed_by: [RULES_PARITY]
	}),
	single({
		name: 'wire_create_parent_admits_steward',
		form: 'wire',
		direction: 'too_much',
		file: CA,
		find: `const parent = await require_viewable_cell(ctx, auth, parent_id);`,
		replace:
			`const parent = await query_cell_get(ctx, parent_id);\n` +
			`\t\t\tif (!parent) throw cell_not_found_error();\n` +
			`\t\t\tawait admit_viewable_or_stewarded_cell(ctx, auth, parent, await query_cell_grant_list_for_cell(ctx, parent.id), roles);`,
		killed_by: [RULES_PARITY]
	}),
	single({
		name: 'wire_get_steward_arm_dropped',
		form: 'wire',
		direction: 'too_little',
		file: CA,
		find: `await admit_viewable_or_stewarded_cell(ctx, auth, row, grants, roles);`,
		replace: `if (!can_view_cell(auth, row, grants)) throw cell_not_found_error();`,
		killed_by: [RULES_PARITY]
	}),
	single({
		name: 'wire_bundle_admits_pending_end',
		form: 'wire',
		direction: 'too_much',
		file: RVIS,
		find: `if (can_view_cell(auth, cell, grants)) visible.add(cell.id);`,
		replace: `if (can_view_cell(auth, cell, grants) || (auth !== null && cell.review_state === 'pending')) visible.add(cell.id);`,
		killed_by: [RULES_PARITY]
	}),
	single({
		name: 'wire_revoke_any_grantee',
		form: 'wire',
		direction: 'too_much',
		file: GA,
		find: `const is_self_actor_grant = grant.actor_id !== null && grant.actor_id === auth.actor.id;`,
		replace: `const is_self_actor_grant = grant.actor_id !== null && can_view_cell(auth, cell, await query_cell_grant_list_for_cell(ctx, cell.id));`,
		killed_by: [RULES_PARITY]
	}),
	single({
		name: 'wire_still_admitted_counts_steward',
		form: 'wire',
		direction: 'too_much',
		file: GA,
		// one edit, so the steward check comes in by a dynamic import
		find: `const still_admitted = can_view_cell(auth, cell, remaining);`,
		replace: `const still_admitted = can_view_cell(auth, cell, remaining) || (await (await import('./cell_steward.ts')).cell_steward_admits(ctx, auth, cell, roles));`,
		killed_by: [RULES_PARITY]
	}),
	single({
		name: 'wire_visibility_guard_dropped',
		form: 'wire',
		direction: 'too_much',
		file: CA,
		find: `input.visibility !== existing.visibility &&\n\t\t\t!can_manage_cell(auth, existing)`,
		replace: `input.visibility !== existing.visibility &&\n\t\t\tfalse`,
		killed_by: ['auth/cell_relations_parity.db.test.ts']
	})
];

interface SharedFaultSpec {
	readonly name: string;
	readonly direction: CellFaultDirection;
	readonly shares: ReadonlyArray<string>;
	readonly killed_by?: ReadonlyArray<string>;
}

/**
 * The rules more than one form states, each planted in all of them at once.
 * Names are `shared_` and the rule.
 */
const SHARED_FAULT_SPECS: ReadonlyArray<SharedFaultSpec> = [
	{
		name: 'shared_scope_compare_dropped',
		direction: 'too_much',
		shares: ['scope_compare_dropped', 'sql_scope_compare_dropped'],
		killed_by: [SCOPE_MEM, SCOPE_SQL]
	},
	{
		name: 'shared_scope_compare_inverted',
		direction: 'either',
		shares: ['scope_compare_inverted', 'sql_scope_compare_inverted'],
		killed_by: [SCOPE_MEM, SCOPE_SQL]
	},
	{
		name: 'shared_null_cell_scope_only_global',
		direction: 'too_little',
		shares: ['null_cell_scope_only_global_holder', 'sql_null_cell_scope_only_global'],
		killed_by: [SCOPE_MEM, SCOPE_SQL]
	},
	{
		name: 'shared_null_held_scope_matches_any',
		direction: 'too_much',
		shares: ['null_held_scope_matches_any', 'sql_null_held_scope_matches_any'],
		killed_by: [SCOPE_MEM, SCOPE_SQL]
	},
	{
		name: 'shared_role_compare_dropped',
		direction: 'too_much',
		shares: ['role_compare_dropped', 'sql_role_compare_dropped']
	},
	{
		name: 'shared_role_scope_cross_paired',
		direction: 'too_much',
		shares: ['role_scope_cross_paired', 'sql_role_scope_cross_paired'],
		killed_by: [PAIRS_MEM, PAIRS_SQL]
	},
	{
		name: 'shared_first_held_role_only',
		direction: 'too_little',
		shares: ['first_held_role_only', 'rr_moderator_first_held_only', 'sql_cte_limit_1']
	},
	{
		name: 'shared_last_held_role_only',
		direction: 'too_little',
		shares: ['last_held_role_only', 'rr_moderator_last_held_only', 'sql_cte_last_only']
	},
	{
		name: 'shared_role_arm_dropped',
		direction: 'too_little',
		shares: ['role_arm_dropped', 'sql_role_arm_dropped']
	},
	{
		name: 'shared_actor_arm_dropped',
		direction: 'too_little',
		shares: ['actor_arm_dropped', 'sql_actor_arm_dropped']
	},
	{
		name: 'shared_scoped_admin_counts',
		direction: 'too_much',
		shares: [
			'view_scoped_admin_counts',
			'edit_scoped_admin_counts',
			'manage_scoped_admin_counts',
			'sql_viewer_scoped_admin'
		]
	},
	{
		name: 'shared_editor_level_from_other_grant',
		direction: 'too_much',
		shares: [
			'edit_level_from_other_grant',
			'view_pending_level_from_other_grant',
			'sql_editor_level_from_other_grant',
			'sql_shared_with_editor_level_from_other_grant',
			'sql_access_edit_level_from_other_grant'
		]
	},
	{
		name: 'shared_public_outside_review_gate',
		direction: 'too_much',
		shares: ['view_public_outside_review_gate', 'sql_public_outside_review_gate']
	},
	{
		name: 'shared_editor_admits_rejected',
		direction: 'too_much',
		shares: ['review_editor_admits_rejected', 'sql_editor_admits_rejected']
	},
	{
		name: 'shared_editor_drops_pending',
		direction: 'too_little',
		shares: ['review_editor_drops_pending', 'sql_editor_drops_pending']
	},
	{
		name: 'shared_audience_admits_pending',
		direction: 'too_much',
		shares: ['review_audience_admits_pending', 'sql_audience_admits_pending']
	},
	{
		name: 'shared_audience_drops_admitted',
		direction: 'too_little',
		shares: ['review_audience_drops_admitted', 'sql_audience_drops_admitted']
	},
	{
		name: 'shared_steward_admits_admitted',
		direction: 'too_much',
		shares: ['steward_admits_admitted', 'sql_steward_admits_admitted']
	},
	{
		name: 'shared_steward_drops_rejected',
		direction: 'too_little',
		shares: ['steward_drops_rejected', 'sql_steward_drops_rejected']
	},
	{
		name: 'shared_global_moderator_counts',
		direction: 'too_much',
		shares: ['rr_global_moderator_counts', 'sql_reviewer_global_moderator']
	},
	{
		name: 'shared_moderator_dropped',
		direction: 'too_little',
		shares: ['rr_moderator_arm_dropped', 'sql_reviewer_moderator_dropped']
	},
	{
		name: 'shared_root_tombstone_dropped',
		direction: 'too_much',
		shares: [
			'rr_moderator_tombstone_dropped',
			'steward_tombstone_dropped',
			'sql_steward_root_tombstone_dropped',
			'sql_proposal_root_tombstone_dropped',
			'sql_reviewer_moderator_tombstone_dropped'
		]
	},
	{
		name: 'shared_root_owner_dropped',
		direction: 'too_little',
		shares: ['rr_owner_manager_dropped', 'sql_reviewer_owner_dropped']
	},
	{
		name: 'shared_system_guard_dropped',
		direction: 'too_much',
		shares: ['system_guard_dropped', 'sql_access_edit_owned_guard_dropped']
	},
	{
		name: 'shared_edit_review_gate_dropped',
		direction: 'too_much',
		shares: ['edit_review_gate_dropped', 'sql_access_edit_review_gate_dropped']
	},
	{
		name: 'shared_edit_level_widened',
		direction: 'too_much',
		shares: ['edit_level_widened_to_viewer', 'sql_access_edit_any_level']
	}
];

const singles_by_name = new Map(CELL_FAULTS_SINGLE.map((f) => [f.name, f]));

/** The shared faults: each a rule's single faults, planted together. */
export const CELL_FAULTS_SHARED: ReadonlyArray<CellFault> = SHARED_FAULT_SPECS.map((spec) => ({
	name: spec.name,
	form: 'shared',
	direction: spec.direction,
	shares: spec.shares,
	...(spec.killed_by && { killed_by: spec.killed_by }),
	edits: spec.shares.flatMap((name) => {
		const fault = singles_by_name.get(name);
		if (!fault) throw new Error(`shared fault ${spec.name}: no single fault named ${name}`);
		return fault.edits;
	})
}));

/** Every fault, the singles then the shared. */
export const CELL_FAULTS: ReadonlyArray<CellFault> = [...CELL_FAULTS_SINGLE, ...CELL_FAULTS_SHARED];

/**
 * The suites a fault is run against: every in-process suite that reaches a
 * cell rule.
 *
 * Each entry is a vitest file filter, a path relative to the repo that a
 * test file's path contains; `cell_faults.test.ts` holds each to some file.
 *
 * Left out of the default pass, since they run only cross-process: the shipped
 * `describe_cell_grant_steward_cross_tests`,
 * `describe_cell_moderator_cross_tests`, `describe_cell_proposal_cross_tests`,
 * `describe_cell_review_cross_tests`, `describe_cell_ref_admission_cross_tests`
 * (fuz_app's in-process ref admission cases are its own) and
 * `describe_fact_serving_cross_tests`, which `--cross` runs
 * (`CELL_FAULT_CROSS_SUITES`); and every backend but the TS spine on Node, the
 * Rust spine among them, which has its own forms.
 */
export const CELL_FAULT_SUITES: ReadonlyArray<string> = [
	'src/test/auth/cell',
	'src/test/db/cell',
	'src/test/cross_backend/conformance_participation.db.test.ts',
	'src/test/cross_backend/conformance_off_surface.db.test.ts',
	'src/test/cross_backend/conformance_cell_cases.test.ts',
	'src/test/server/serve_fact_route.db.test.ts',
	'src/test/testing/cross_backend/id_seeding.test.ts',
	'src/test/testing/cross_backend/test_cell_gated_create_authorize.test.ts'
];

/**
 * What `--cross` runs: the cell selection of the spine suites
 * (`cell_faults_run.ts`'s module doc), over a TS spine on Node spawned from
 * the copy, in the `CELL_FAULT_CROSS_PROJECT` vitest project.
 */
export const CELL_FAULT_CROSS_SUITES: ReadonlyArray<string> = [
	'src/test/cross_backend/spine_suites.cross.test.ts'
];

/** The vitest project `CELL_FAULT_CROSS_SUITES` run in. */
export const CELL_FAULT_CROSS_PROJECT = 'cross_backend_ts_node';

/**
 * The committed outcome of the last full run: each fault's killer files, per
 * pass, and the baselines' sizes. `npm run test:faults -- --cross --write`
 * records it; every run diffs its faults against it and fails on a
 * difference, and `cell_faults.test.ts` holds it to the list's names. It is
 * what retiring a test reads: the files that kill each fault today.
 */
export const CELL_FAULTS_OUTCOME_URL = new URL('./cell_faults.expected.json', import.meta.url);

/** A fault's recorded killer files, relative to `src/test/`, sorted. */
export interface CellFaultOutcomeEntry {
	readonly in_process: ReadonlyArray<string>;
	readonly cross: ReadonlyArray<string>;
}

/** The outcome file. */
export interface CellFaultOutcome {
	/**
	 * The tests each baseline ran: a run whose baseline runs fewer fails, a
	 * floor against a selection that shrank unnoticed.
	 */
	readonly baselines: { readonly in_process: number; readonly cross: number };
	readonly faults: Readonly<Record<string, CellFaultOutcomeEntry>>;
}
