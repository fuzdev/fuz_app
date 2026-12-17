/**
 * The pair check of the in-memory cell predicates: each form held to the model
 * of the cell rules (`../cell_model.ts`) over the pair domain
 * (`../cell_pairs.ts`).
 *
 * - `can_view_cell`, `can_edit_cell` and `can_manage_cell`, as one answer of
 *   three tiers, against the model's level: over every caller with at most one
 *   held role grant and every list of at most two cell grants, and every
 *   caller holding two role grants with at most one cell grant; and on every
 *   case manage implies edit implies view.
 * - `root_reviewer`, against the model's reviewer, over every root and every
 *   caller with at most two held grants.
 * - `can_steward_cell`, against the model's steward rule, over every root,
 *   contribution and such caller.
 *
 * Beside them, one check across two forms: `root_reviewer` answers
 * `'manager'` exactly when `can_manage_cell` holds on the root, since a root's
 * manager is "a global admin or its owner" (`docs/security.md` §
 * Authorization, "A moderator reviews, never manages").
 *
 * Every pair runs in both orders, since a fault that lets the first grant
 * decide shows in one order only. Each pair check must also meet a pair whose
 * two singles differ in the form's own answers (`assert_pair_witnessed`), so a
 * readout of its answers that answers alike everywhere fails there too.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import {
	can_edit_cell,
	can_manage_cell,
	can_steward_cell,
	can_view_cell,
	root_reviewer
} from '#lib/auth/cell_authorize.ts';
import { create_role_registry } from '#lib/auth/role_schema.ts';
import { create_scope_kind_registry } from '#lib/auth/scope_kind_schema.ts';
import { create_cell_scope_kind } from '#lib/auth/grant_scope.ts';
import type { RequestContext } from '#lib/auth/request_context.ts';
import type { CellRow } from '#lib/db/cell_queries.ts';
import type { CellGrantRow } from '#lib/db/cell_grant_queries.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';
import {
	create_test_account,
	create_test_actor,
	create_test_role_grant
} from '#lib/testing/entities.ts';

import {
	assert_no_pair_failures,
	assert_pair_witnessed,
	pair_held_witness_eligible,
	pair_access_label,
	pair_caller_label,
	pair_cell_label,
	pair_compare_access,
	pair_compare_bool,
	pair_compare_reviewer,
	pair_contribution_label,
	pair_grant_label,
	pair_grant_pairs,
	pair_grants_label,
	pair_held_halves,
	pair_held_pair_callers,
	pair_root_label,
	pair_single_callers,
	pair_tier_violation,
	PAIR_ACCESS_HELD,
	PAIR_CELLS,
	PAIR_CONTRIBUTIONS,
	PAIR_GRANTS,
	PAIR_GRANT_LISTS_AT_MOST_ONE,
	PAIR_MODERATOR_ROLE,
	PAIR_REVIEW_HELD,
	PAIR_ROOTS,
	type PairAccess,
	type PairActorSym,
	type PairCaller,
	type PairCell,
	type PairContribution,
	type PairFailure,
	type PairGrant,
	type PairHeld,
	type PairReviewer,
	type PairRoot,
	type PairSym
} from '../cell_pairs.ts';
import {
	model_access,
	model_access_includes,
	model_root_reviewer,
	model_stewards
} from '../cell_model.ts';

// --- the adapters: a case into the predicates' types, and its label read back

const SYM_ID: Record<PairSym, Uuid> = {
	A: '0a000000-0000-4000-8000-00000000000a' as Uuid,
	O: '0b000000-0000-4000-8000-00000000000b' as Uuid,
	S: '05000000-0000-4000-8000-000000000005' as Uuid,
	T: '07000000-0000-4000-8000-000000000007' as Uuid,
	R: '0e000000-0000-4000-8000-00000000000e' as Uuid,
	X: '0f000000-0000-4000-8000-00000000000f' as Uuid
};
const ID_SYM: Map<string, PairSym> = new Map(
	Object.entries(SYM_ID).map(([sym, id]) => [id, sym as PairSym])
);
const CELL_ID = '0c000000-0000-4000-8000-00000000000c' as Uuid;

const sym_id = (sym: PairSym | null): Uuid | null => (sym === null ? null : SYM_ID[sym]);

/** The symbol an id stands for, `?` for one the adapters never mint. */
const id_sym = (id: string | null): string => (id === null ? 'null' : (ID_SYM.get(id) ?? '?'));

const read_sym = (id: string | null): PairSym | null => {
	const sym = id_sym(id);
	return sym === 'null' ? null : (sym as PairSym);
};

/** An actor symbol; another symbol reads back too, so the label check catches it. */
const read_actor_sym = (id: string | null): PairActorSym | null =>
	read_sym(id) as PairActorSym | null;

/** A moderator role at the cell-backed `space` kind, and plain `member`. */
const roles = create_role_registry(
	[
		{ name: PAIR_MODERATOR_ROLE, scope_authority: 'moderator', applicable_scope_kinds: ['space'] },
		{ name: 'member', applicable_scope_kinds: ['space'] }
	],
	{ scope_kinds: create_scope_kind_registry({ space: create_cell_scope_kind('space') }) }
);

const to_context = (caller: PairCaller): RequestContext | null => {
	if (caller.kind === 'anonymous') return null;
	const account = create_test_account({ id: '0d000000-0000-4000-8000-00000000000d' });
	if (caller.kind === 'account') return { account, actor: null, role_grants: [] };
	const actor_id = SYM_ID.A;
	return {
		account,
		actor: create_test_actor({ id: actor_id }),
		role_grants: caller.held.map((h, i) =>
			create_test_role_grant({
				id: `01000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
				actor_id,
				role: h.role,
				scope_kind: h.scope === null ? null : 'space',
				scope_id: sym_id(h.scope)
			})
		)
	};
};

const read_context = (ctx: RequestContext | null): string => {
	if (ctx === null) return 'anonymous';
	if (ctx.actor === null) return pair_caller_label({ kind: 'account', held: [] });
	const held: Array<PairHeld> = ctx.role_grants.map((g) => ({
		role: g.role,
		scope: read_sym(g.scope_id)
	}));
	return id_sym(ctx.actor.id) === 'A'
		? pair_caller_label({ kind: 'actor', held })
		: `actor(${id_sym(ctx.actor.id)})`;
};

const to_cell_row = (overrides: Partial<CellRow>): CellRow => ({
	id: CELL_ID,
	data: {},
	kind: null,
	visibility: 'private',
	path: null,
	refs: null,
	parent_id: null,
	root_id: null,
	review_state: null,
	revision: 0,
	policy: null,
	created_at: '2026-01-01T00:00:00Z',
	updated_at: null,
	deleted_at: null,
	created_by: null,
	updated_by: null,
	grant_count: 0,
	...overrides
});

const to_cell = (cell: PairCell): CellRow =>
	to_cell_row({
		visibility: cell.visibility,
		review_state: cell.review,
		created_by: sym_id(cell.created_by)
	});

const read_cell = (row: CellRow): string =>
	pair_cell_label({
		created_by: read_actor_sym(row.created_by),
		visibility: row.visibility,
		review: row.review_state as PairCell['review']
	});

const to_grant = (g: PairGrant): CellGrantRow => ({
	id: `02000000-0000-4000-8000-${String(PAIR_GRANTS.indexOf(g)).padStart(12, '0')}` as Uuid,
	cell_id: CELL_ID,
	level: g.level,
	actor_id: sym_id(g.actor),
	role: g.role,
	scope_id: sym_id(g.scope),
	granted_by: null,
	created_at: '2026-01-01T00:00:00Z'
});

const read_grant = (row: CellGrantRow): string =>
	pair_grant_label({
		level: row.level,
		actor: read_actor_sym(row.actor_id),
		role: row.role,
		scope: read_sym(row.scope_id)
	});

const to_root = (root: PairRoot): CellRow =>
	to_cell_row({
		id: SYM_ID.R,
		visibility: 'public',
		created_by: sym_id(root.created_by),
		deleted_at: root.live ? null : '2026-01-02T00:00:00Z'
	});

const read_root = (row: CellRow): string =>
	id_sym(row.id) === 'R'
		? pair_root_label({ created_by: read_actor_sym(row.created_by), live: row.deleted_at === null })
		: `root(${id_sym(row.id)})`;

const to_contribution = (c: PairContribution): CellRow =>
	to_cell_row({
		visibility: c.visibility,
		review_state: c.review,
		created_by: SYM_ID.O,
		root_id: sym_id(c.root),
		parent_id: sym_id(c.root)
	});

const read_contribution = (row: CellRow): string =>
	id_sym(row.created_by) === 'O'
		? pair_contribution_label({
				root: read_sym(row.root_id) as PairContribution['root'],
				review: row.review_state as PairContribution['review'],
				visibility: row.visibility
			})
		: `contrib(by ${id_sym(row.created_by)})`;

/**
 * Builds each value once per case object, after checking that reading its
 * label back off what was built gives the case's own label — so an adapter
 * that drops or misplaces a field the predicates read fails here. The read
 * back covers those fields only: a role grant's `scope_kind`, which no
 * predicate reads, is set but not read back. An adapter that builds every
 * case right but reads the answers wrong is the witness floor's to catch.
 */
const create_built = <T, B>(
	build: (value: T) => B,
	read: (built: B) => string,
	label: (value: T) => string
): ((value: T) => B) => {
	const cache: Map<T, B> = new Map();
	return (value) => {
		let built = cache.get(value);
		if (built === undefined) {
			built = build(value);
			assert.strictEqual(read(built), label(value), 'the adapter read back another case');
			cache.set(value, built);
		}
		return built;
	};
};

const built_context = create_built(to_context, read_context, pair_caller_label);
const built_cell = create_built(to_cell, read_cell, pair_cell_label);
const built_grant = create_built(to_grant, read_grant, pair_grant_label);
const built_root = create_built(to_root, read_root, pair_root_label);
const built_contribution = create_built(
	to_contribution,
	read_contribution,
	pair_contribution_label
);

// --- the forms, each answering a case

const access_of = (
	caller: PairCaller,
	cell: PairCell,
	grants: ReadonlyArray<PairGrant>
): PairAccess => {
	const auth = built_context(caller);
	const row = built_cell(cell);
	const grant_rows = grants.map(built_grant);
	assert.strictEqual(
		`[${grant_rows.map(read_grant).join('+')}]`,
		pair_grants_label(grants),
		'the adapter read back other grants'
	);
	return {
		view: can_view_cell(auth, row, grant_rows),
		edit: can_edit_cell(auth, row, grant_rows),
		manage: can_manage_cell(auth, row)
	};
};

const reviewer_of = (caller: PairCaller, root: PairRoot): PairReviewer =>
	root_reviewer(built_context(caller), built_root(root), roles) ?? 'none';

const steward_of = (caller: PairCaller, root: PairRoot, contribution: PairContribution): boolean =>
	can_steward_cell(
		built_context(caller),
		built_contribution(contribution),
		built_root(root),
		roles
	);

// --- the domain

const ACCESS_SINGLE_CALLERS = pair_single_callers(PAIR_ACCESS_HELD);
const ACCESS_PAIR_CALLERS = pair_held_pair_callers(PAIR_ACCESS_HELD);
const REVIEW_SINGLE_CALLERS = pair_single_callers(PAIR_REVIEW_HELD);
const REVIEW_PAIR_CALLERS = pair_held_pair_callers(PAIR_REVIEW_HELD);
const REVIEW_CALLERS = [...REVIEW_SINGLE_CALLERS, ...REVIEW_PAIR_CALLERS];
const GRANT_PAIRS = pair_grant_pairs(true);

const access_case = (
	caller: PairCaller,
	cell: PairCell,
	grants: ReadonlyArray<PairGrant>
): string => `${pair_caller_label(caller)} ${pair_cell_label(cell)} ${pair_grants_label(grants)}`;

const FORM_ACCESS = 'can_view_cell/can_edit_cell/can_manage_cell';

/** The model's level as the three tiers the predicates answer. */
const model_tiers = (
	caller: PairCaller,
	cell: PairCell,
	grants: ReadonlyArray<PairGrant>
): PairAccess => {
	const level = model_access(caller, cell, grants);
	return {
		view: model_access_includes(level, 'view'),
		edit: model_access_includes(level, 'edit'),
		manage: model_access_includes(level, 'manage')
	};
};

/** Records a failure when the predicates depart from the model on a case. */
const check_access = (
	failures: Array<PairFailure>,
	check: string,
	caller: PairCaller,
	cell: PairCell,
	grants: ReadonlyArray<PairGrant>
): void => {
	const got = access_of(caller, cell, grants);
	const want = model_tiers(caller, cell, grants);
	const direction = pair_compare_access(got, want);
	if (direction === null) return;
	failures.push({
		form: FORM_ACCESS,
		check,
		direction,
		case: access_case(caller, cell, grants),
		got: pair_access_label(got),
		want: pair_access_label(want),
		grants: grants.length + caller.held.length,
		caller
	});
};

describe('the in-memory cell predicates against the model', () => {
	test('access: every caller of at most one held grant, every list of at most two cell grants', () => {
		const failures: Array<PairFailure> = [];
		let checked = 0;
		let witnesses = 0;
		for (const caller of ACCESS_SINGLE_CALLERS) {
			for (const cell of PAIR_CELLS) {
				for (const grants of PAIR_GRANT_LISTS_AT_MOST_ONE) {
					checked++;
					check_access(failures, 'single', caller, cell, grants);
				}
				for (const [a, b] of GRANT_PAIRS) {
					checked++;
					const singles_differ =
						pair_compare_access(access_of(caller, cell, [a]), access_of(caller, cell, [b])) !==
						null;
					if (singles_differ) witnesses++;
					check_access(failures, 'grant pair', caller, cell, [a, b]);
				}
			}
		}
		assert_no_pair_failures(failures, checked);
		assert_pair_witnessed(FORM_ACCESS, 'grant pair', witnesses);
	});

	test('access: every caller holding two role grants, every list of at most one cell grant', () => {
		const failures: Array<PairFailure> = [];
		let checked = 0;
		let witnesses = 0;
		for (const cell of PAIR_CELLS) {
			for (const grants of PAIR_GRANT_LISTS_AT_MOST_ONE) {
				for (const caller of ACCESS_PAIR_CALLERS) {
					checked++;
					const [c1, c2] = pair_held_halves(caller, ACCESS_SINGLE_CALLERS);
					if (
						pair_compare_access(access_of(c1, cell, grants), access_of(c2, cell, grants)) !==
							null &&
						pair_held_witness_eligible(c1, c2)
					) {
						witnesses++;
					}
					check_access(failures, 'held pair', caller, cell, grants);
				}
			}
		}
		assert_no_pair_failures(failures, checked);
		assert_pair_witnessed(FORM_ACCESS, 'held pair', witnesses);
	});

	test('access: manage implies edit implies view, on every case', () => {
		const failures: Array<PairFailure> = [];
		let checked = 0;
		const check = (caller: PairCaller, cell: PairCell, grants: ReadonlyArray<PairGrant>): void => {
			checked++;
			const got = access_of(caller, cell, grants);
			const violation = pair_tier_violation(got);
			if (violation === null) return;
			failures.push({
				form: FORM_ACCESS,
				check: 'tier order',
				direction: 'tier',
				case: access_case(caller, cell, grants),
				got: pair_access_label(got),
				want: `not ${violation}`,
				grants: grants.length + caller.held.length,
				caller
			});
		};
		for (const cell of PAIR_CELLS) {
			for (const caller of ACCESS_SINGLE_CALLERS) {
				for (const grants of PAIR_GRANT_LISTS_AT_MOST_ONE) check(caller, cell, grants);
				for (const pair of GRANT_PAIRS) check(caller, cell, pair);
			}
			for (const caller of ACCESS_PAIR_CALLERS) {
				for (const grants of PAIR_GRANT_LISTS_AT_MOST_ONE) check(caller, cell, grants);
			}
		}
		assert_no_pair_failures(failures, checked);
	});

	test('root_reviewer: every root, every caller of at most two held grants', () => {
		const failures: Array<PairFailure> = [];
		let checked = 0;
		let witnesses = 0;
		for (const root of PAIR_ROOTS) {
			for (const caller of REVIEW_CALLERS) {
				checked++;
				if (caller.held.length === 2) {
					const [c1, c2] = pair_held_halves(caller, REVIEW_SINGLE_CALLERS);
					if (
						reviewer_of(c1, root) !== reviewer_of(c2, root) &&
						pair_held_witness_eligible(c1, c2)
					) {
						witnesses++;
					}
				}
				const got = reviewer_of(caller, root);
				const want = model_root_reviewer(caller, root, 'R');
				const direction = pair_compare_reviewer(got, want);
				if (direction === null) continue;
				failures.push({
					form: 'root_reviewer',
					check: caller.held.length === 2 ? 'held pair' : 'single',
					direction,
					case: `${pair_caller_label(caller)} ${pair_root_label(root)}`,
					got,
					want,
					grants: caller.held.length,
					caller
				});
			}
		}
		assert_no_pair_failures(failures, checked);
		assert_pair_witnessed('root_reviewer', 'held pair', witnesses);
	});

	test('can_steward_cell: every root and contribution, every caller of at most two held grants', () => {
		const failures: Array<PairFailure> = [];
		let checked = 0;
		let witnesses = 0;
		for (const root of PAIR_ROOTS) {
			for (const contribution of PAIR_CONTRIBUTIONS) {
				for (const caller of REVIEW_CALLERS) {
					checked++;
					if (caller.held.length === 2) {
						const [c1, c2] = pair_held_halves(caller, REVIEW_SINGLE_CALLERS);
						if (
							steward_of(c1, root, contribution) !== steward_of(c2, root, contribution) &&
							pair_held_witness_eligible(c1, c2)
						) {
							witnesses++;
						}
					}
					const got = steward_of(caller, root, contribution);
					// the predicate is handed `R` as the root, so it governs only what is under `R`
					const want = model_stewards(caller, contribution, { R: root });
					const direction = pair_compare_bool(got, want);
					if (direction === null) continue;
					failures.push({
						form: 'can_steward_cell',
						check: caller.held.length === 2 ? 'held pair' : 'single',
						direction,
						case: `${pair_caller_label(caller)} ${pair_root_label(root)} ${pair_contribution_label(contribution)}`,
						got: String(got),
						want: String(want),
						grants: caller.held.length,
						caller
					});
				}
			}
		}
		assert_no_pair_failures(failures, checked);
		assert_pair_witnessed('can_steward_cell', 'held pair', witnesses);
	});

	test('root_reviewer: manager exactly when can_manage_cell holds on the root', () => {
		const failures: Array<PairFailure> = [];
		let checked = 0;
		const seen = { manager: 0, other: 0 };
		for (const root of PAIR_ROOTS) {
			for (const caller of REVIEW_CALLERS) {
				checked++;
				const manages = can_manage_cell(built_context(caller), built_root(root));
				seen[manages ? 'manager' : 'other']++;
				const is_manager = reviewer_of(caller, root) === 'manager';
				const direction = pair_compare_bool(is_manager, manages);
				if (direction === null) continue;
				failures.push({
					form: 'root_reviewer',
					check: 'manager is can_manage_cell',
					direction,
					case: `${pair_caller_label(caller)} ${pair_root_label(root)}`,
					got: is_manager ? 'manager' : 'not manager',
					want: manages ? 'manager' : 'not manager',
					grants: caller.held.length,
					caller
				});
			}
		}
		assert_no_pair_failures(failures, checked);
		// both answers met, so a readout answering alike everywhere fails here
		assert.ok(seen.manager > 0 && seen.other > 0, 'the domain meets managers and others');
	});
});
