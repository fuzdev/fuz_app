/**
 * The cell wire row, `CellJson`, and the schemas it is built from — a leaf
 * module, so the relation specs (`cell_item_action_specs.ts`,
 * `cell_field_action_specs.ts`), which `cell_action_specs.ts` aggregates, can
 * answer cells without a module cycle.
 *
 * @module
 */

import { meta } from '@fuzdev/fuz_schema/meta.ts';
import {
	array,
	brand,
	literals,
	max_value,
	min_value,
	nullable,
	number,
	object,
	pipe,
	safe_integer,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';

import { bounded_string, FactHashSchema, Timestamp, Uuid } from '../primitive_schemas.ts';
import type {} from '../schema_meta.ts';
import { CellData } from './cell_data_schema.ts';

/**
 * Who may read a cell. `'public'`: everyone, signed in or not. `'private'`, the
 * default: a global admin, the owner, and those a `cell_grant` admits. Neither value
 * lets anyone edit.
 *
 * A top-level column, not a field of `data`.
 */
export const CellVisibility = literals(['private', 'public']);
export type CellVisibility = Infer<typeof CellVisibility>;

/** The longest `cell.path`, in UTF-16 code units. */
export const CELL_PATH_LENGTH_MAX = 256;

/**
 * A cell's path, a lookup alias unique among live cells, such as `/map/main`: any
 * non-empty string up to `CELL_PATH_LENGTH_MAX`. The cell layer imposes no grammar,
 * and the verbs let only an admin write a path.
 *
 * Branded: get one with `parse_or_throw(CellPath, s)`. A client may cast instead, as the
 * server parses it again.
 */
export const CellPath = brand(bounded_string({ min: 1, max: CELL_PATH_LENGTH_MAX }), 'CellPath');
export type CellPath = Infer<typeof CellPath>;

/**
 * The longest cell `kind` on the wire, in UTF-16 code units. It is bounded because
 * audit rows copy it. The Rust spine's `CELL_KIND_LENGTH_MAX` has the same value.
 */
export const CELL_KIND_LENGTH_MAX = 64;

/** The largest `cell.revision`: the column is a PostgreSQL `integer`. */
export const CELL_REVISION_MAX = 2_147_483_647;

/** A cell's content version on the wire, `CellJson.revision`. `updated_at` moves with it. */
export const CellRevision = pipe(number, safe_integer, min_value(0), max_value(CELL_REVISION_MAX));
export type CellRevision = Infer<typeof CellRevision>;

/**
 * A cell on the wire. Its fields and items aren't on it: `cell_get` bundles them
 * (`CellGetOutput`), and the relation finds page them.
 *
 * `updated_by` is `null` to a caller below edit on the cell, and `grant_count` to one
 * below manage (`to_cell_json`).
 *
 * A content write moves `revision`, `updated_at` and `updated_by` together: a
 * `cell_update` with `data` or `path`, a field write on the cell, an item write under
 * it. A visibility change, a grant change and a delete move none of them.
 */
export const CellJson = object({
	id: Uuid,
	path: nullable(CellPath),
	data: CellData,
	kind: meta(nullable(bounded_string({ max: CELL_KIND_LENGTH_MAX })), {
		description:
			'Capability / identity tag — a write-once top-level column (peer to `visibility` / `path`), not a field inside `data`. `null` for a typeless cell. The discriminator a creation authorizer gates on; fixed at birth.'
	}),
	visibility: meta(CellVisibility, {
		description:
			"Access-control tag. `'public'` admits everyone (including unauthenticated visitors); `'private'` (default) admits admin / owner / `cell_grant`-admitted callers. Top-level column, not inside `data`."
	}),
	refs: nullable(array(FactHashSchema)),
	parent_id: meta(nullable(Uuid), {
		description:
			'Immediate container in the directory tree (the directory this cell lives in). `null` = a root (parentless). Set once at create, immutable in v1.'
	}),
	root_id: meta(nullable(Uuid), {
		description:
			'Governing root of the directory subtree, denormalized for flat-subtree queries (`root_id = parent.root_id ?? parent.id`). `null` for a root. Set once at create, immutable in v1.'
	}),
	revision: meta(CellRevision, {
		description:
			'Content version — `0` at birth, `+ 1` on every applied content write (a `data` or `path` update, a field write on the cell, an item write under it). `updated_at` moves with it, and `updated_by` when an actor made the write; visibility and grant writes leave all three.'
	}),
	created_by: nullable(Uuid),
	updated_by: meta(nullable(Uuid), {
		description:
			"The actor that last wrote the cell's content, a field or item write included; `null` until one does — and `null` to a caller below edit on the cell."
	}),
	created_at: Timestamp,
	updated_at: nullable(Timestamp),
	deleted_at: nullable(Timestamp),
	grant_count: meta(nullable(pipe(number, safe_integer, min_value(0))), {
		description:
			'Number of `cell_grant` rows naming this cell, surfacing "Shared with N" badges — `null` to a caller below manage on the cell. Derived in SQL via a correlated subquery on `idx_cell_grant_cell`.'
	})
});
export type CellJson = Infer<typeof CellJson>;
