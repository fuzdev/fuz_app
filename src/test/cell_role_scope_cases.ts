/**
 * Role-scope matching for cell grants, as stated cases: each a caller holding
 * one role grant, one role-shaped cell grant on a private cell another actor
 * owns, and what the statement says the caller gets, written out by hand.
 *
 * The pair check (`cell_pairs.ts`) holds each form to its own singles, so a
 * form wrong the same way on every case passes it, and a mistake planted in
 * every form at once passes a comparison of one form with another. These
 * cases are the expectations neither can supply. One table runs against every
 * form stating the rule: the in-memory predicates
 * (`auth/cell_authorize.role_scope.test.ts`) and the SQL forms
 * (`db/cell_view_sql.role_scope.db.test.ts`).
 *
 * The rules, from `docs/security.md` § Authorization, "Who reaches a cell":
 *
 * - "One naming a role admits every actor holding an active grant of the role:
 *   at the scope the cell grant names, or at any scope when it names none."
 * - A global holder holds the role at no scope, so it doesn't match a cell
 *   grant naming one.
 * - A `viewer` grant gives view while the cell is unreviewed or `admitted`; an
 *   `editor` grant gives view while it is not `rejected`, and edit while it is
 *   not `rejected` and the cell is owned.
 *
 * The cell is private and owned by another actor, so the grant is the only arm
 * that can admit: no public arm, no owner arm, no admin.
 *
 * Imports nothing from `src/lib/`, so the expectations share no code with the
 * forms under test.
 *
 * @module
 */

/** A scope symbol: two distinct scopes. */
export type ScopeCaseSym = 'S' | 'T';

/** The role grant the caller holds: a role at a scope, or globally (`null`). */
export interface ScopeCaseHeld {
	readonly role: string;
	readonly scope: ScopeCaseSym | null;
}

/** The role-shaped cell grant: a role at a scope, or at any scope (`null`). */
export interface ScopeCaseGrant {
	readonly level: 'viewer' | 'editor';
	readonly role: string;
	readonly scope: ScopeCaseSym | null;
}

/** One stated case and what the caller gets. */
export interface ScopeCase {
	readonly name: string;
	readonly held: ScopeCaseHeld;
	readonly grant: ScopeCaseGrant;
	/** The cell's review marker: unreviewed, or a contribution's. */
	readonly review: null | 'admitted' | 'pending' | 'rejected';
	/** Whether the grant names the caller: its role, at the held scope or any. */
	readonly names_caller: boolean;
	readonly view: boolean;
	readonly edit: boolean;
}

/** The role the caller holds. */
export const SCOPE_CASE_ROLE = 'member';

/** A role the caller doesn't hold. */
export const SCOPE_CASE_OTHER_ROLE = 'other';

const R = SCOPE_CASE_ROLE;
const OTHER = SCOPE_CASE_OTHER_ROLE;

export const SCOPE_CASES: ReadonlyArray<ScopeCase> = [
	// held at S, grant at S: admits
	{
		name: 'held at S, viewer grant at S: view',
		held: { role: R, scope: 'S' },
		grant: { level: 'viewer', role: R, scope: 'S' },
		review: null,
		names_caller: true,
		view: true,
		edit: false
	},
	{
		name: 'held at S, editor grant at S: view and edit',
		held: { role: R, scope: 'S' },
		grant: { level: 'editor', role: R, scope: 'S' },
		review: null,
		names_caller: true,
		view: true,
		edit: true
	},
	// held at S, grant at T: doesn't
	{
		name: 'held at S, viewer grant at T: nothing',
		held: { role: R, scope: 'S' },
		grant: { level: 'viewer', role: R, scope: 'T' },
		review: null,
		names_caller: false,
		view: false,
		edit: false
	},
	{
		name: 'held at S, editor grant at T: nothing',
		held: { role: R, scope: 'S' },
		grant: { level: 'editor', role: R, scope: 'T' },
		review: null,
		names_caller: false,
		view: false,
		edit: false
	},
	// held at S, grant at any scope: admits
	{
		name: 'held at S, viewer grant at any scope: view',
		held: { role: R, scope: 'S' },
		grant: { level: 'viewer', role: R, scope: null },
		review: null,
		names_caller: true,
		view: true,
		edit: false
	},
	{
		name: 'held at S, editor grant at any scope: view and edit',
		held: { role: R, scope: 'S' },
		grant: { level: 'editor', role: R, scope: null },
		review: null,
		names_caller: true,
		view: true,
		edit: true
	},
	// held globally, grant at S: doesn't
	{
		name: 'held globally, viewer grant at S: nothing',
		held: { role: R, scope: null },
		grant: { level: 'viewer', role: R, scope: 'S' },
		review: null,
		names_caller: false,
		view: false,
		edit: false
	},
	{
		name: 'held globally, editor grant at S: nothing',
		held: { role: R, scope: null },
		grant: { level: 'editor', role: R, scope: 'S' },
		review: null,
		names_caller: false,
		view: false,
		edit: false
	},
	// held globally, grant at any scope: admits
	{
		name: 'held globally, viewer grant at any scope: view',
		held: { role: R, scope: null },
		grant: { level: 'viewer', role: R, scope: null },
		review: null,
		names_caller: true,
		view: true,
		edit: false
	},
	{
		name: 'held globally, editor grant at any scope: view and edit',
		held: { role: R, scope: null },
		grant: { level: 'editor', role: R, scope: null },
		review: null,
		names_caller: true,
		view: true,
		edit: true
	},
	// held at S, a grant of another role: doesn't
	{
		name: 'held at S, viewer grant of another role at S: nothing',
		held: { role: R, scope: 'S' },
		grant: { level: 'viewer', role: OTHER, scope: 'S' },
		review: null,
		names_caller: false,
		view: false,
		edit: false
	},
	{
		name: 'held at S, editor grant of another role at S: nothing',
		held: { role: R, scope: 'S' },
		grant: { level: 'editor', role: OTHER, scope: 'S' },
		review: null,
		names_caller: false,
		view: false,
		edit: false
	},
	{
		name: 'held globally, editor grant of another role at any scope: nothing',
		held: { role: R, scope: null },
		grant: { level: 'editor', role: OTHER, scope: null },
		review: null,
		names_caller: false,
		view: false,
		edit: false
	},
	{
		name: 'held at S, viewer grant of another role at any scope: nothing',
		held: { role: R, scope: 'S' },
		grant: { level: 'viewer', role: OTHER, scope: null },
		review: null,
		names_caller: false,
		view: false,
		edit: false
	},
	// an admitted contribution: as unreviewed
	{
		name: 'admitted, held at S, viewer grant at S: view',
		held: { role: R, scope: 'S' },
		grant: { level: 'viewer', role: R, scope: 'S' },
		review: 'admitted',
		names_caller: true,
		view: true,
		edit: false
	},
	// a rejected contribution: no grant reaches it
	{
		name: 'rejected, held at S, editor grant at S: nothing',
		held: { role: R, scope: 'S' },
		grant: { level: 'editor', role: R, scope: 'S' },
		review: 'rejected',
		names_caller: true,
		view: false,
		edit: false
	},
	// a pending contribution: the levels differ
	{
		name: 'pending, held at S, viewer grant at S: nothing',
		held: { role: R, scope: 'S' },
		grant: { level: 'viewer', role: R, scope: 'S' },
		review: 'pending',
		names_caller: true,
		view: false,
		edit: false
	},
	{
		name: 'pending, held at S, editor grant at S: view and edit',
		held: { role: R, scope: 'S' },
		grant: { level: 'editor', role: R, scope: 'S' },
		review: 'pending',
		names_caller: true,
		view: true,
		edit: true
	},
	{
		name: 'pending, held at S, editor grant at T: nothing',
		held: { role: R, scope: 'S' },
		grant: { level: 'editor', role: R, scope: 'T' },
		review: 'pending',
		names_caller: false,
		view: false,
		edit: false
	},
	{
		name: 'pending, held globally, editor grant at any scope: view and edit',
		held: { role: R, scope: null },
		grant: { level: 'editor', role: R, scope: null },
		review: 'pending',
		names_caller: true,
		view: true,
		edit: true
	}
];
