import '../assert_dev_env.ts';

/**
 * Test `CellCreateAuthorize` policy mounted on **both** reference spines —
 * the TS spine binary's full mount (`full_spine_mount.ts`) and the Rust
 * `testing_spine_stub` — so the cross-backend `cell_gated_create` suite
 * proves the parent-aware create authorizer agrees TS↔Rust. The twin of the
 * Rust `TestCellGatedCreateAuthorize`, **directory model**.
 *
 * A **global** admin may create anything — a scoped `admin` row is no admin
 * here. For anyone else:
 *
 * - **Root creation** (`parent_id` null): `kind: 'space'` is admin-only
 *   (denied); every other parentless kind stays open, so the plain-create
 *   `cell_crud` / `cell_relations` suites are unaffected.
 * - **Under a `space` or a `post`** (the parent's `kind`): only the edges in
 *   `GATED_EDGES` are allowed, and only to an actor holding the global
 *   `PARTICIPATION_ROLE`; every other kind under them is denied.
 * - **Under any other parent**: open.
 *
 * The predicate is **pure**: the parent's kind arrives in the input (the
 * handler read it with the parent), so it reads no database.
 *
 * @module
 */

import { has_scoped_role } from '../../auth/request_context.ts';
import { ROLE_ADMIN } from '../../auth/role_schema.ts';
import type { CellCreateAuthorize } from '../../auth/cell_create_authorize.ts';
import { SPINE_PARTICIPANT_ROLE } from './spine_surface_constants.ts';

/** The admin-only root kind the test policy gates (talk's `space` analog). */
export const SPACE_CELL_KIND = 'space';

/**
 * The app-role the gated edges require (besides admin) — the `participant`
 * role both reference spines register. Mirrors the Rust policy's
 * `"participant"` literal.
 */
export const PARTICIPATION_ROLE = SPINE_PARTICIPANT_ROLE;

/**
 * The gated parent → child edges: under a `space`, a `post` or a `react`;
 * under a `post`, a `comment`. Mirrors the Rust policy's match.
 */
export const GATED_EDGES: Readonly<Record<string, ReadonlyArray<string>>> = {
	[SPACE_CELL_KIND]: ['post', 'react'],
	post: ['comment']
};

/**
 * The directory-model test authorizer — `authorize` is a **pure** function of
 * the input. Byte-equivalent with the Rust `TestCellGatedCreateAuthorize`.
 */
export const test_cell_gated_create_authorize: CellCreateAuthorize = {
	authorize: (auth, input) => {
		// the global grant only: a scoped `admin` row bypasses nothing
		if (has_scoped_role(auth, ROLE_ADMIN, null)) return { allow: true };
		if (input.parent_id === null) return { allow: input.kind !== SPACE_CELL_KIND };
		const parent_kind = input.parent_kind;
		if (parent_kind === null || !Object.hasOwn(GATED_EDGES, parent_kind)) return { allow: true };
		const allowed = GATED_EDGES[parent_kind]!;
		// the role names no scope, so only the global grant satisfies it
		return {
			allow:
				input.kind !== null &&
				allowed.includes(input.kind) &&
				has_scoped_role(auth, PARTICIPATION_ROLE, null)
		};
	}
};
