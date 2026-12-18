/**
 * The model of the cell rules the pair checks hold every form to: one rule per
 * row of `docs/security.md` § Authorization, "Who reaches a cell", over the
 * pair domain's symbols (`cell_pairs.ts`), and short rules for a root's
 * reviewer, the steward read and the proposal list. Two of those follow
 * today's code rather than the statement, which says a deleted root has no
 * reviewer: a root's manager reviews it whether or not it is live
 * (`model_root_reviewer`), and a global admin lists the proposals under a
 * deleted root (`model_lists_proposal`).
 *
 * A rule is a level, what it ranges over, and its conditions. The answer is
 * the best level of the rules that match, and a rule matches when **one**
 * witness meets **every** condition, so "the grant is an editor's" and "the
 * grant names the caller" are read off the same grant, and a held role and
 * its scope off the same held grant. A form that lets two grants each meet
 * half of a rule answers more than the model.
 *
 * Everything here is data and pure functions, importing nothing from
 * `src/lib/`: the model shares no code with the forms under test. It can still
 * share a mistake with them, which the stated cases are for.
 *
 * @module
 */

import {
	PAIR_MODERATOR_ROLE,
	type PairCaller,
	type PairCell,
	type PairContribution,
	type PairGrant,
	type PairHeld,
	type PairReviewer,
	type PairRoot
} from './cell_pairs.ts';

/** A caller's level on a cell, each including the ones before it. */
export type ModelAccess = 'none' | 'view' | 'edit' | 'manage';

const RANK: Record<ModelAccess, number> = { none: 0, view: 1, edit: 2, manage: 3 };

/** Whether `access` includes `at_least`. */
export const model_access_includes = (access: ModelAccess, at_least: ModelAccess): boolean =>
	RANK[access] >= RANK[at_least];

interface Case {
	readonly caller: PairCaller;
	readonly cell: PairCell;
	readonly grants: ReadonlyArray<PairGrant>;
}

/** The held role grant and the cell grant a rule reads, `null` where it reads none. */
interface Witness {
	readonly held: PairHeld | null;
	readonly grant: PairGrant | null;
}

type Condition = (c: Case, w: Witness) => boolean;

interface Rule {
	/** The row it states. */
	readonly row: string;
	readonly level: ModelAccess;
	/**
	 * Nothing, one held role grant, or one cell grant with at most one held
	 * role grant beside it (the one naming it, when it names a role).
	 */
	readonly range: 'nothing' | 'held' | 'grant';
	readonly when: ReadonlyArray<Condition>;
}

const witnesses = (c: Case, range: Rule['range']): Array<Witness> => {
	if (range === 'nothing') return [{ held: null, grant: null }];
	if (range === 'held') return c.caller.held.map((held) => ({ held, grant: null }));
	return c.grants.flatMap((grant) => [
		{ held: null, grant },
		...c.caller.held.map((held) => ({ held, grant }))
	]);
};

/** One witness meets every condition. */
const matches = (c: Case, rule: Rule): boolean =>
	witnesses(c, rule.range).some((w) => rule.when.every((cond) => cond(c, w)));

// --- the conditions

/** The global `admin` grant; one at a scope is not. */
const held_global_admin: Condition = (_c, w) =>
	w.held !== null && w.held.role === 'admin' && w.held.scope === null;

const owns_cell: Condition = (c) => c.caller.kind === 'actor' && c.cell.created_by === 'A';
const cell_owned: Condition = (c) => c.cell.created_by !== null;
const cell_public: Condition = (c) => c.cell.visibility === 'public';
/** Unreviewed or `admitted`. */
const audience_admitted: Condition = (c) => c.cell.review === null || c.cell.review === 'admitted';
const not_rejected: Condition = (c) => c.cell.review !== 'rejected';

const grant_level =
	(level: PairGrant['level']): Condition =>
	(_c, w) =>
		w.grant?.level === level;

/**
 * The grant names the caller: one naming an actor names that actor alone; one
 * naming a role names a holder of the role (the witness's held grant) at the
 * scope it names, or at any scope when it names none.
 */
const grant_names_caller: Condition = (c, w) => {
	const g = w.grant;
	if (g === null || c.caller.kind !== 'actor') return false;
	if (g.actor !== null) return g.actor === 'A';
	return w.held?.role === g.role && (g.scope === null || w.held.scope === g.scope);
};

/** "Who reaches a cell", row by row. */
const ACCESS_RULES: ReadonlyArray<Rule> = [
	{ row: 'a global admin', level: 'manage', range: 'held', when: [held_global_admin] },
	{ row: 'the owner', level: 'manage', range: 'nothing', when: [owns_cell] },
	{ row: 'a public cell', level: 'view', range: 'nothing', when: [cell_public, audience_admitted] },
	{
		row: 'a viewer grant',
		level: 'view',
		range: 'grant',
		when: [grant_level('viewer'), grant_names_caller, audience_admitted]
	},
	{
		row: 'an editor grant, view',
		level: 'view',
		range: 'grant',
		when: [grant_level('editor'), grant_names_caller, not_rejected]
	},
	{
		row: 'an editor grant, edit',
		level: 'edit',
		range: 'grant',
		when: [grant_level('editor'), grant_names_caller, not_rejected, cell_owned]
	}
];

/** The caller's level on a live cell carrying `grants`. */
export const model_access = (
	caller: PairCaller,
	cell: PairCell,
	grants: ReadonlyArray<PairGrant>
): ModelAccess =>
	ACCESS_RULES.filter((rule) => matches({ caller, cell, grants }, rule)).reduce<ModelAccess>(
		(top, rule) => (RANK[rule.level] > RANK[top] ? rule.level : top),
		'none'
	);

/** The grants on a cell that name the caller, whatever their level or the cell's review state. */
export const model_grants_naming = (
	caller: PairCaller,
	cell: PairCell,
	grants: ReadonlyArray<PairGrant>
): Array<PairGrant> =>
	grants.filter((grant) => {
		const c = { caller, cell, grants: [grant] };
		return witnesses(c, 'grant').some((w) => grant_names_caller(c, w));
	});

/**
 * `shared_with: 'me'`: a cell the caller doesn't own that a grant row lets it
 * view (no admin bypass, no public arm).
 */
export const model_shared_with = (
	caller: PairCaller,
	cell: PairCell,
	grants: ReadonlyArray<PairGrant>
): boolean =>
	cell.created_by !== 'A' &&
	ACCESS_RULES.some((rule) => rule.range === 'grant' && matches({ caller, cell, grants }, rule));

// --- the reviewer, the steward rule, the proposal list

export type ModelRootSym = 'R' | 'X';

/** The roots a form was given, by symbol: a root missing governs nothing. */
export type ModelRoots = Partial<Record<ModelRootSym, PairRoot>>;

/** Only a global admin manages a system cell. */
const SYSTEM_CELL: PairCell = { created_by: null, visibility: 'private', review: null };

/**
 * Who reviews the contributions under the root `at`: its manager (a global
 * admin or its owner) or, while it is live, a holder of the moderator role
 * scoped to it.
 *
 * The manager arm follows today's code, not `docs/security.md`: the statement
 * says a deleted root has no reviewer, but `root_reviewer_sql` still answers
 * `'manager'` there (the one read, `query_cell_for_viewer`, reads no deleted
 * root at all). When the reviewer rule
 * asks for a live root, this arm does too.
 */
export const model_root_reviewer = (
	caller: PairCaller,
	root: PairRoot,
	at: ModelRootSym
): PairReviewer => {
	const as_cell: PairCell = { ...SYSTEM_CELL, created_by: root.created_by };
	if (model_access(caller, as_cell, []) === 'manage') return 'manager';
	const moderates = caller.held.some((h) => h.role === PAIR_MODERATOR_ROLE && h.scope === at);
	return root.live && moderates ? 'moderator' : 'none';
};

/** A reviewer of a contribution's live governing root reads it while it is pending or rejected. */
export const model_stewards = (
	caller: PairCaller,
	contribution: PairContribution,
	roots: ModelRoots
): boolean => {
	const at = contribution.root;
	const root = at === null ? undefined : roots[at];
	return (
		at !== null &&
		root !== undefined &&
		root.live &&
		(contribution.review === 'pending' || contribution.review === 'rejected') &&
		model_root_reviewer(caller, root, at) !== 'none'
	);
};

/** A contribution as a cell: by `O`, with no grants. */
export const model_contribution_cell = (c: PairContribution): PairCell => ({
	created_by: 'O',
	visibility: c.visibility,
	review: c.review
});

/**
 * The proposal list shows a proposal on a live cell under the root `at` to a
 * global admin, its author, and a reviewer of the root while it is live.
 *
 * The admin arm follows today's code, not `docs/security.md`: a global admin
 * lists the proposals under a deleted root too, which the statement's "a
 * deleted root has no reviewer" doesn't allow. Making the reviewer rule ask
 * for a live root doesn't change it: this is the list's own admin arm, outside
 * the reviewer fragment.
 */
export const model_lists_proposal = (
	caller: PairCaller,
	author: 'A' | 'O',
	root: PairRoot,
	at: ModelRootSym
): boolean =>
	model_access(caller, SYSTEM_CELL, []) === 'manage' ||
	(caller.kind === 'actor' && author === 'A') ||
	(root.live && model_root_reviewer(caller, root, at) !== 'none');
