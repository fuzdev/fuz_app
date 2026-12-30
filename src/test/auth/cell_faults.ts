/**
 * The cell-authorization fault list: single planted mistakes in the shipped
 * forms of the cell rules, each one a way a form could be wrong.
 *
 * The list is what says a check works. A check that kills none of these
 * faults proves nothing about the rules, and a test may retire only once the
 * checks that replace it kill every fault it killed, run against the old
 * suites first. `cell_faults_run.ts` plants each fault in a copy of the repo
 * and records which tests fail, against the committed outcome
 * (`CELL_FAULTS_OUTCOME_URL`), or replays the recorded killers alone;
 * `cell_faults.test.ts`, in the default gate,
 * holds every edit to its source text so the list can't rot unseen.
 *
 * Forms:
 *
 * - `sql` — the SQL forms and what binds them: `db/cell_access_sql.ts` (the
 *   view predicate, the level, the `shared_with: 'me'` rule, and
 *   `cell_caller_from_auth`, the binding), the list and one-read SQL in
 *   `db/cell_queries.ts` (`query_cell_for_caller`),
 *   `query_cell_grants_for_caller_in_cells`, and the byte bound of
 *   `query_cell_find`, which limits an answer's size rather than access.
 * - `wire` — the handler code that turns a decision into a response field or
 *   picks the rule a verb asks: `cell_access_edits` in
 *   `db/cell_access_sql.ts` (what the edit gates ask of a level), the
 *   `can_edit` / `can_grant` projection in `auth/cell_actions.ts`, a link write's
 *   far-end view check (`require_link_end_viewable` in
 *   `auth/cell_action_helpers.ts`), the grant revoke's self check and
 *   `still_admitted`, the visibility write's manage check, and two rules on
 *   something other than access: the content writes' `expected_revision` check
 *   (`lock_editable_cell`), and the lookup that finds a resent create or clone
 *   before the gates (`cell_nonce_is_used`). No other form states these, so
 *   they never take part in a shared fault.
 * - `shared` — one mistake planted in every SQL text that states the rule at
 *   once (the Rust twins are never planted), the mistake a comparison of one
 *   text with another can't see. `shares` names the single faults it plants
 *   together, at least two. Every rule is stated in one SQL text at present,
 *   so the list is empty.
 *
 * `direction` is what the fault does to an answer: grants `too_much`, grants
 * `too_little`, or `either` (inverted, so some answers go each way). An
 * `equivalent` fault is expected to change no answer, with the reason written
 * before it runs: one that a test kills means the reasoning was wrong.
 *
 * Edits are applied in order, each to the file as the edits before it left
 * it, and each `find` must occur exactly once there. A `find` is the line it
 * changes, through its end, plus only what tells that line apart: an edit
 * near it doesn't break the fault, and one extending the line does. A find
 * that starts in a comment plants nothing, so `cell_faults.test.ts` refuses
 * one there, and one stopping short of its line's end.
 *
 * The SQL actor-guard faults (`sql_grant_arm_actor_guard_dropped`,
 * `sql_shared_with_actor_guard_dropped`) are equivalent by construction:
 * role grants need an acting actor, so `CellCaller` (and `RequestContext`)
 * admit no actor-less caller holding roles, and with no actor bound the
 * guarded arms have no role grant to match (each fault's reason names what
 * else its arm reads).
 *
 * @module
 */

/** Which form of the cell rules a fault plants into. */
export type CellFaultForm = 'sql' | 'wire' | 'shared';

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

const VS = 'db/cell_access_sql.ts';

/**
 * Why the SQL actor-guard faults change no answer: each guard's arm reads
 * the caller's role grants, and only an acting actor holds any.
 */
const EQUIVALENT_ACTOR_GUARD =
	'role grants need an acting actor: a `CellCaller` binds role grants only in its `actor` arm, so a caller binding no actor holds none for the guarded arm to match';

/** Why `sql_shared_with_actor_guard_dropped` changes no answer: its grant arms carry the inner guard. */
const EQUIVALENT_SHARED_WITH_ACTOR_GUARD =
	'role grants need an acting actor, so with no actor bound the role-shaped grant arm finds none, and the actor-shaped arm keeps its own `IS NOT NULL` guard (`cell_grant_admits_caller_sql`), so no grant admits';
/** Why `sql_access_owner_actor_guard_dropped` changes no answer: SQL equality with NULL is never true. */
const EQUIVALENT_OWNER_ACTOR_GUARD =
	'with no actor bound the owner test reads `created_by = NULL`, which is NULL, never true, for every cell, a system cell included';
const CQ = 'db/cell_queries.ts';
const GQ = 'db/cell_grant_queries.ts';
const MQ = 'db/cell_item_queries.ts';
const FQ = 'db/cell_field_queries.ts';
const CA = 'auth/cell_actions.ts';
const GA = 'auth/cell_grant_actions.ts';
const AH = 'auth/cell_action_helpers.ts';

const ADMIN_GLOBAL = 'has_scoped_role(auth, ROLE_ADMIN, null)';
const VIEW_CTE =
	'SELECT role, scope_id FROM unnest(${roles}::text[], ${scope_ids}::uuid[]) AS p(role, scope_id)';
/**
 * The head of a `query_cell_find` SQL shape, down to its tombstone clause: the
 * two shapes open alike, so the builder's name is what tells them apart.
 */
const find_head = (builder: string): string =>
	`const ${builder} = (\n` +
	'\torder_by: CellFindOrderBy,\n' +
	'\torder_direction: FindPageDirection,\n' +
	'\thas_after: boolean\n' +
	'): string =>\n' +
	'\tfind_sql(\n' +
	'\t\torder_by,\n' +
	'\t\torder_direction,\n' +
	'\t\thas_after,\n' +
	'\t\t`($1::bool OR c.deleted_at IS NULL)';
/** `find_head` with the tombstone clause dropped, its parameter still typed. */
const find_head_live_dropped = (builder: string): string =>
	find_head(builder).replace('`($1::bool OR c.deleted_at IS NULL)', '`($1::bool IS NOT NULL)');

interface SingleFaultSpec {
	readonly name: string;
	readonly form: 'sql' | 'wire';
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

/** The pair check of the SQL forms, a named killer. */
const PAIRS_SQL = 'db/cell_access_sql.pairs.db.test.ts';
/** The stated cases of the one read, a named killer. */
const FOR_CALLER = 'db/cell_queries.for_caller.db.test.ts';
/** The cell-rules parity suite's in-process legs, a named killer. */
const RULES_PARITY = 'auth/cell_rules_parity.db.test.ts';
/** The cell-relations parity suite's in-process leg, a named killer. */
const RELATIONS_PARITY = 'auth/cell_relations_parity.db.test.ts';
/** The stated role-scope cases in the SQL forms, a named killer. */
const SCOPE_SQL = 'db/cell_access_sql.role_scope.db.test.ts';

/** The single faults, each one edit in one form. */
export const CELL_FAULTS_SINGLE: ReadonlyArray<CellFault> = [
	// --- sql: the grant-admits predicate and its CTE
	single({
		name: 'sql_scope_compare_dropped',
		form: 'sql',
		direction: 'too_much',
		file: VS,
		find: `\n\t           AND (\${g_alias}.scope_id IS NULL OR p.scope_id IS NOT DISTINCT FROM \${g_alias}.scope_id)`,
		replace: ``,
		killed_by: [SCOPE_SQL]
	}),
	single({
		name: 'sql_scope_compare_inverted',
		form: 'sql',
		direction: 'either',
		file: VS,
		find: `p.scope_id IS NOT DISTINCT FROM \${g_alias}.scope_id)`,
		replace: `p.scope_id IS DISTINCT FROM \${g_alias}.scope_id)`,
		killed_by: [SCOPE_SQL]
	}),
	single({
		name: 'sql_null_cell_scope_only_global',
		form: 'sql',
		direction: 'too_little',
		file: VS,
		find: `AND (\${g_alias}.scope_id IS NULL OR p.scope_id IS NOT DISTINCT FROM \${g_alias}.scope_id)`,
		replace: `AND (p.scope_id IS NOT DISTINCT FROM \${g_alias}.scope_id)`,
		killed_by: [SCOPE_SQL]
	}),
	single({
		name: 'sql_distinct_to_equals',
		form: 'sql',
		direction: 'too_little',
		file: VS,
		find: `p.scope_id IS NOT DISTINCT FROM \${g_alias}.scope_id)`,
		replace: `p.scope_id = \${g_alias}.scope_id)`,
		equivalent:
			'a NULL grant scope is taken by the first disjunct, and a NULL held scope against a non-NULL grant scope is false either way'
	}),
	single({
		name: 'sql_null_held_scope_matches_any',
		form: 'sql',
		direction: 'too_much',
		file: VS,
		find: `p.scope_id IS NOT DISTINCT FROM \${g_alias}.scope_id)`,
		replace: `(p.scope_id IS NULL OR p.scope_id = \${g_alias}.scope_id))`,
		killed_by: [SCOPE_SQL]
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
		replace: `AND EXISTS (SELECT 1 FROM caller_role_grants p WHERE p.role = \${g_alias}.role)\n\t       AND (\${g_alias}.scope_id IS NULL OR EXISTS (SELECT 1 FROM caller_role_grants p WHERE p.scope_id = \${g_alias}.scope_id))`,
		killed_by: [PAIRS_SQL]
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
		name: 'sql_grant_arm_dropped',
		form: 'sql',
		direction: 'too_little',
		file: VS,
		find: `WHERE g.cell_id = \${c_alias}.id AND \${cell_grant_admits_caller_sql('g', actor_id)}`,
		replace: `WHERE FALSE AND \${cell_grant_admits_caller_sql('g', actor_id)}`
	}),
	single({
		name: 'sql_grant_arm_actor_guard_dropped',
		form: 'sql',
		direction: 'too_much',
		file: VS,
		find: `OR (\${actor_id}::uuid IS NOT NULL AND EXISTS (`,
		replace: `OR (TRUE AND EXISTS (`,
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
		find: `\t     WHEN \${c_alias}.created_by IS NOT NULL\n\t       AND EXISTS (\n\t         SELECT 1 FROM cell_grant e\n\t         WHERE e.cell_id = \${c_alias}.id AND e.level = 'editor'\n\t           AND \${cell_grant_admits_caller_sql('e', actor_id)}\n\t       ) THEN 'edit'\n\t     WHEN \${can_view_cell_sql(c_alias, params)} THEN 'view'\n`,
		replace: `\t     WHEN \${can_view_cell_sql(c_alias, params)} THEN 'view'\n\t     WHEN \${c_alias}.created_by IS NOT NULL\n\t       AND EXISTS (\n\t         SELECT 1 FROM cell_grant e\n\t         WHERE e.cell_id = \${c_alias}.id AND e.level = 'editor'\n\t           AND \${cell_grant_admits_caller_sql('e', actor_id)}\n\t       ) THEN 'edit'\n`
	}),
	single({
		name: 'sql_access_admin_system_refused',
		form: 'sql',
		direction: 'too_little',
		file: VS,
		find: "WHEN ${is_admin}::bool THEN 'manage'",
		replace: "WHEN ${is_admin}::bool AND ${c_alias}.created_by IS NOT NULL THEN 'manage'",
		killed_by: [FOR_CALLER]
	}),
	single({
		name: 'sql_access_owner_actor_guard_dropped',
		form: 'sql',
		direction: 'too_much',
		file: VS,
		find: "WHEN ${actor_id}::uuid IS NOT NULL AND ${c_alias}.created_by = ${actor_id} THEN 'manage'",
		replace: "WHEN ${c_alias}.created_by = ${actor_id} THEN 'manage'",
		equivalent: EQUIVALENT_OWNER_ACTOR_GUARD
	}),
	single({
		name: 'sql_access_owner_compare_dropped',
		form: 'sql',
		direction: 'too_much',
		file: VS,
		find: "WHEN ${actor_id}::uuid IS NOT NULL AND ${c_alias}.created_by = ${actor_id} THEN 'manage'",
		replace:
			"WHEN ${actor_id}::uuid IS NOT NULL AND ${c_alias}.created_by IS NOT NULL THEN 'manage'"
	}),
	// --- sql: the one read, `query_cell_for_caller`
	single({
		name: 'sql_for_caller_tombstone_dropped',
		form: 'sql',
		direction: 'too_much',
		file: CQ,
		find: '\t\t WHERE c.id = $1 AND c.deleted_at IS NULL`;',
		replace: '\t\t WHERE c.id = $1`;',
		killed_by: [FOR_CALLER]
	}),
	// --- sql: the caller binding
	single({
		name: 'sql_caller_scoped_admin',
		form: 'sql',
		direction: 'too_much',
		file: VS,
		find: `is_admin: ${ADMIN_GLOBAL},`,
		replace: `is_admin: auth.role_grants.some((p) => p.role === ROLE_ADMIN),`
	}),
	single({
		name: 'sql_caller_admin_dropped',
		form: 'sql',
		direction: 'too_little',
		file: VS,
		find: `is_admin: ${ADMIN_GLOBAL},`,
		replace: `is_admin: false,`
	}),
	single({
		name: 'sql_caller_actor_dropped',
		form: 'sql',
		direction: 'too_little',
		file: VS,
		find: `caller.actor_id,`,
		replace: `null,`
	}),
	single({
		name: 'sql_caller_role_grants_dropped',
		form: 'sql',
		direction: 'too_little',
		file: VS,
		find: `role_grants: auth.role_grants\n`,
		replace: `role_grants: []\n`
	}),
	single({
		name: 'sql_caller_scopes_reversed',
		form: 'sql',
		direction: 'either',
		file: VS,
		find: `caller.role_grants.map((g) => g.scope_id)\n`,
		replace: `caller.role_grants.map((g) => g.scope_id).reverse()\n`
	}),
	single({
		name: 'sql_caller_anonymous_admin',
		form: 'sql',
		direction: 'too_much',
		file: VS,
		find: `\t\tcase 'anonymous':\n\t\t\treturn [false, null, [], []];`,
		replace: `\t\tcase 'anonymous':\n\t\t\treturn [true, null, [], []];`
	}),
	single({
		name: 'sql_caller_unrestricted_filters',
		form: 'sql',
		direction: 'too_little',
		file: VS,
		find: `return [true, null, [], []];`,
		replace: `return [false, null, [], []];`
	}),
	// --- sql: query_cell_find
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
		name: 'sql_item_forward_tombstone_dropped',
		form: 'sql',
		direction: 'too_much',
		file: MQ,
		find: `WHERE i.list_id = $1\n\t\t   AND c.deleted_at IS NULL\n`,
		replace: `WHERE i.list_id = $1\n`,
		killed_by: ['db/cell_access_sql.db.test.ts', 'auth/cell_rules_parity.db.test.ts']
	}),
	single({
		name: 'sql_item_reverse_tombstone_dropped',
		form: 'sql',
		direction: 'too_much',
		file: MQ,
		find: `\t\t   AND p.deleted_at IS NULL\n`,
		replace: ``,
		killed_by: ['db/cell_access_sql.db.test.ts', 'auth/cell_rules_parity.db.test.ts']
	}),
	single({
		name: 'sql_find_tombstone_dropped',
		form: 'sql',
		direction: 'too_much',
		file: CQ,
		find: find_head('build_general_sql'),
		replace: find_head_live_dropped('build_general_sql'),
		killed_by: ['db/cell_access_sql.db.test.ts', 'auth/cell_rules_parity.db.test.ts']
	}),
	single({
		name: 'sql_shared_with_owner_guard_dropped',
		form: 'sql',
		direction: 'too_much',
		file: VS,
		find: `\t     AND \${c_alias}.created_by IS DISTINCT FROM \${actor_id}\n`,
		replace: ``,
		killed_by: [
			'db/cell_queries.shared_with.db.test.ts',
			'auth/cell_rules_parity.db.test.ts',
			PAIRS_SQL
		]
	}),
	single({
		name: 'sql_shared_with_owner_guard_distinct_to_ne',
		form: 'sql',
		direction: 'too_little',
		file: VS,
		find: `\t     AND \${c_alias}.created_by IS DISTINCT FROM \${actor_id}\n`,
		replace: `\t     AND \${c_alias}.created_by <> \${actor_id}\n`,
		killed_by: [PAIRS_SQL]
	}),
	single({
		name: 'sql_shared_with_grant_join_dropped',
		form: 'sql',
		direction: 'too_much',
		file: VS,
		find: `\t       WHERE g.cell_id = \${c_alias}.id\n`,
		replace: `\t       WHERE TRUE\n`,
		killed_by: [PAIRS_SQL]
	}),
	single({
		name: 'sql_shared_with_admits_caller_dropped',
		form: 'sql',
		direction: 'too_much',
		file: VS,
		find: `\t       WHERE g.cell_id = \${c_alias}.id\n\t         AND \${cell_grant_admits_caller_sql('g', actor_id)}\n`,
		replace: `\t       WHERE g.cell_id = \${c_alias}.id\n\t         AND (\${cell_grant_admits_caller_sql('g', actor_id)} OR TRUE)\n`,
		killed_by: [PAIRS_SQL]
	}),
	single({
		name: 'sql_shared_with_actor_guard_dropped',
		form: 'sql',
		direction: 'too_much',
		file: VS,
		find: `\t     \${actor_id}::uuid IS NOT NULL\n\t     AND \${c_alias}.created_by IS DISTINCT FROM \${actor_id}\n`,
		replace: `\t     TRUE\n\t     AND \${c_alias}.created_by IS DISTINCT FROM \${actor_id}\n`,
		equivalent: EQUIVALENT_SHARED_WITH_ACTOR_GUARD
	}),
	single({
		name: 'sql_shared_with_tombstone_dropped',
		form: 'sql',
		direction: 'too_much',
		file: CQ,
		find: find_head('build_shared_with_sql'),
		replace: find_head_live_dropped('build_shared_with_sql'),
		killed_by: ['db/cell_access_sql.db.test.ts', 'auth/cell_rules_parity.db.test.ts']
	}),
	// both comparisons, so that a row past the bound is neither where the walk stops nor dropped
	single({
		name: 'sql_find_bytes_dropped',
		form: 'sql',
		direction: 'too_much',
		file: CQ,
		find: `\t   WHERE fit.bytes <= \${data_bytes_max}::bigint\n\t )\n\t SELECT \${projection}, next.id AS page_next_id\n\t FROM fit JOIN page ON page.n = fit.n JOIN cell c ON c.id = page.id\n\t LEFT JOIN page next ON next.n = fit.n + 1\n\t WHERE fit.n = 1 OR fit.bytes <= \${data_bytes_max}::bigint\n`,
		replace: `\t   WHERE (fit.bytes <= \${data_bytes_max}::bigint OR TRUE)\n\t )\n\t SELECT \${projection}, next.id AS page_next_id\n\t FROM fit JOIN page ON page.n = fit.n JOIN cell c ON c.id = page.id\n\t LEFT JOIN page next ON next.n = fit.n + 1\n\t WHERE (fit.bytes <= \${data_bytes_max}::bigint OR TRUE)\n`,
		killed_by: ['auth/cell_crud_parity.db.test.ts']
	}),
	// --- sql: the deep-clone load and the relation finds, each embedding the view predicate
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
		name: 'sql_load_in_order_view_dropped',
		form: 'sql',
		direction: 'too_much',
		file: CQ,
		find: "\t     AND ${can_view_cell_sql('c', params)}`,",
		replace: "\t     AND (${can_view_cell_sql('c', params)} OR TRUE)`,",
		killed_by: [PAIRS_SQL]
	}),
	single({
		name: 'sql_load_in_order_tombstone_dropped',
		form: 'sql',
		direction: 'too_much',
		file: CQ,
		find: "\t   WHERE c.deleted_at IS NULL\n\t     AND ${can_view_cell_sql('c', params)}`,",
		replace: "\t   WHERE ${can_view_cell_sql('c', params)}`,",
		killed_by: ['db/cell_access_sql.db.test.ts']
	}),
	single({
		name: 'sql_item_move_view_dropped',
		form: 'sql',
		direction: 'too_much',
		file: MQ,
		find: `\t       AND \${can_view_cell_sql('c', { is_admin: '$4', actor_id: '$5' })}\n\t\t   )`,
		replace: `\t       AND (\${can_view_cell_sql('c', { is_admin: '$4', actor_id: '$5' })} OR TRUE)\n\t\t   )`,
		killed_by: [RELATIONS_PARITY]
	}),
	single({
		name: 'sql_item_forward_view_dropped',
		form: 'sql',
		direction: 'too_much',
		file: MQ,
		find: `AND \${can_view_cell_sql('c', { is_admin: '$4', actor_id: '$5' })}\n\t\t   AND ($3::text IS NULL OR i.position > $3)`,
		replace: `AND (\${can_view_cell_sql('c', { is_admin: '$4', actor_id: '$5' })} OR TRUE)\n\t\t   AND ($3::text IS NULL OR i.position > $3)`,
		killed_by: [RELATIONS_PARITY]
	}),
	single({
		name: 'sql_item_reverse_view_dropped',
		form: 'sql',
		direction: 'too_much',
		file: MQ,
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
		killed_by: [RELATIONS_PARITY]
	}),
	single({
		name: 'sql_field_sources_view_dropped',
		form: 'sql',
		direction: 'too_much',
		file: FQ,
		find: `AND \${can_view_cell_sql('s', { is_admin: '$3', actor_id: '$4' })}`,
		replace: `AND (\${can_view_cell_sql('s', { is_admin: '$3', actor_id: '$4' })} OR TRUE)`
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
		find: "const can_grant = read.access === 'manage';",
		replace: "const can_grant = read.access === 'manage' || read.access === 'edit';"
	}),
	single({
		name: 'wire_access_edits_from_view',
		form: 'wire',
		direction: 'too_much',
		file: VS,
		find: "\taccess === 'edit' || access === 'manage';",
		replace: "\taccess !== 'none';"
	}),
	single({
		name: 'wire_can_edit_from_view',
		form: 'wire',
		direction: 'too_much',
		file: CA,
		find: 'const can_edit = cell_access_edits(read.access);',
		replace: "const can_edit = read.access !== 'none';"
	}),
	// --- wire: the far ends of edges, grant revoke, visibility
	single({
		name: 'wire_revoke_any_grantee',
		form: 'wire',
		direction: 'too_much',
		file: GA,
		find: `const is_self_actor_grant = grant.actor_id !== null && grant.actor_id === auth.actor.id;`,
		replace: "const is_self_actor_grant = grant.actor_id !== null && read.access !== 'none';",
		killed_by: [RULES_PARITY]
	}),
	single({
		name: 'wire_link_end_view_dropped',
		form: 'wire',
		direction: 'too_much',
		file: AH,
		find: "if (access === null || access === 'none') throw cell_not_found_error();",
		replace: 'if (access === null) throw cell_not_found_error();'
	}),
	single({
		name: 'wire_visibility_guard_dropped',
		form: 'wire',
		direction: 'too_much',
		file: CA,
		find: "input.visibility !== undefined && input.visibility !== cell.visibility && access !== 'manage';",
		replace: `input.visibility !== undefined && input.visibility !== cell.visibility && false;`,
		killed_by: ['auth/cell_relations_parity.db.test.ts']
	}),
	single({
		name: 'wire_expected_revision_dropped',
		form: 'wire',
		direction: 'too_much',
		file: AH,
		find: 'const revision_moved = expected_revision !== undefined && cell.revision !== expected_revision;',
		replace: 'const revision_moved = expected_revision !== undefined && false;',
		killed_by: ['auth/cell_crud_parity.db.test.ts', 'auth/cell_relations_parity.db.test.ts']
	}),
	single({
		name: 'wire_nonce_lookup_dropped',
		form: 'wire',
		direction: 'too_little',
		file: AH,
		find: '(await query_cell_get(deps, id, { include_deleted: true })) !== null;',
		replace: '(await query_cell_get(deps, id, { include_deleted: true })) !== null && false;',
		killed_by: ['auth/cell_crud_parity.db.test.ts', 'auth/cell_relations_parity.db.test.ts']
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
 * Names are `shared_` and the rule. None at present: every rule is stated in
 * one SQL text.
 */
const SHARED_FAULT_SPECS: ReadonlyArray<SharedFaultSpec> = [];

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
 * `describe_cell_ref_admission_cross_tests`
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
 * The committed outcome of the last full run: each fault's killer tests, per
 * pass, and the baselines' sizes by file. `npm run test:faults -- --cross --write`
 * records it; every run diffs its faults against it and fails on a
 * difference, and `cell_faults.test.ts` holds it to the list's names. It is
 * what retiring a test reads: the tests that kill each fault today, so a kill
 * moving to a test with nothing to do with the fault shows in the diff.
 */
export const CELL_FAULTS_OUTCOME_URL = new URL('./cell_faults.expected.json', import.meta.url);

/**
 * A fault's recorded killer tests, each `<file> > <full name>` with the file
 * relative to `src/test/`, sorted.
 */
export interface CellFaultOutcomeEntry {
	readonly in_process: ReadonlyArray<string>;
	readonly cross: ReadonlyArray<string>;
}

/** The outcome file. */
export interface CellFaultOutcome {
	/**
	 * The tests each baseline ran, by file relative to `src/test/`: a run whose
	 * baseline runs fewer of a file fails, a floor against a selection that
	 * shrank unnoticed, unless the file is named, retired (`--retiring`) or
	 * shrinking (`--shrinking`; `cell_faults_floor.ts`).
	 */
	readonly baselines: {
		readonly in_process: Readonly<Record<string, number>>;
		readonly cross: Readonly<Record<string, number>>;
	};
	readonly faults: Readonly<Record<string, CellFaultOutcomeEntry>>;
}
