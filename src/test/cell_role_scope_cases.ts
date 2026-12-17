/**
 * Role-scope matching for cell grants, as stated cases: each a caller holding
 * one role grant, one role-shaped cell grant on a private cell another actor
 * owns, and what the statement says the caller gets, written out by hand.
 *
 * The cases live in `cell_role_scope_cases.json`, a byte-identical copy of the
 * Rust `fuz_cell` crate's `src/cell_role_scope_cases.json`, so both spines run
 * one table (`cross_backend/conformance_twin_tables.ts` holds the copies
 * equal). This module reads and parses it.
 *
 * The pair check (`cell_pairs.ts`) holds each form to the model
 * (`cell_model.ts`), so a mistake the model shares with the forms passes it,
 * and a mistake planted in every form at once passes a comparison of one form
 * with another. These cases are the expectations neither can supply, written
 * out by hand rather than computed. One table runs against every
 * form stating the rule: the in-memory predicates
 * (`auth/cell_authorize.role_scope.test.ts`) and the SQL forms
 * (`db/cell_access_sql.role_scope.db.test.ts`).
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

import { readFileSync } from 'node:fs';
import * as s from '@fuzdev/fuz_schema/schema.ts';

/** A scope symbol: two distinct scopes, each reader mapping them to ids of its own. */
export const ScopeCaseSym = s.literals(['S', 'T']);
export type ScopeCaseSym = s.Infer<typeof ScopeCaseSym>;

/** The role grant the caller holds: a role at a scope, or globally (`null`). */
export const ScopeCaseHeld = s.object({
	role: s.string,
	scope: s.nullable(ScopeCaseSym)
});
export type ScopeCaseHeld = s.Infer<typeof ScopeCaseHeld>;

/** The role-shaped cell grant: a role at a scope, or at any scope (`null`). */
export const ScopeCaseGrant = s.object({
	level: s.literals(['viewer', 'editor']),
	role: s.string,
	scope: s.nullable(ScopeCaseSym)
});
export type ScopeCaseGrant = s.Infer<typeof ScopeCaseGrant>;

/** One stated case and what the caller gets. */
export const ScopeCase = s.object({
	name: s.string,
	held: ScopeCaseHeld,
	grant: ScopeCaseGrant,
	/** The cell's review marker: unreviewed, or a contribution's. */
	review: s.nullable(s.literals(['admitted', 'pending', 'rejected'])),
	/** Whether the grant names the caller: its role, at the held scope or any. */
	names_caller: s.boolean,
	view: s.boolean,
	edit: s.boolean
});
export type ScopeCase = s.Infer<typeof ScopeCase>;

/** The table file: what it holds, and its cases. */
export const ScopeCaseTable = s.object({
	about: s.string,
	cases: s.array(ScopeCase)
});
export type ScopeCaseTable = s.Infer<typeof ScopeCaseTable>;

/** The table, the TS copy of the twin. */
export const SCOPE_CASES_URL = new URL('./cell_role_scope_cases.json', import.meta.url);

export const SCOPE_CASES: ReadonlyArray<ScopeCase> = s.parse_or_throw(
	ScopeCaseTable,
	JSON.parse(readFileSync(SCOPE_CASES_URL, 'utf8'))
).cases;

// a loop over no case passes every test that reads the table
if (SCOPE_CASES.length === 0) throw new Error(`no stated case in ${SCOPE_CASES_URL.pathname}`);
