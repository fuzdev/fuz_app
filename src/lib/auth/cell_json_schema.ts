/**
 * The cell wire row, `CellJson`, and the schemas it is built from — a leaf
 * module, so the relation specs (`cell_member_action_specs.ts`,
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
 * Cell visibility — the coarse-grained access-control axis for a cell.
 * Sibling to `cell_grant` (the fine-grained allowlist of actor- /
 * role-shaped principals at `viewer` / `editor` levels). Together they
 * form the cell-layer access-control surface:
 *
 * - `cell.visibility = 'public'` admits everyone, including
 *   unauthenticated visitors. `cell_grant` rows still apply for edit-
 *   level admit; read is universal.
 * - `cell.visibility = 'private'` (default) restricts read to admin /
 *   owner (`created_by`) / `cell_grant`-admitted callers.
 *
 * Stored as a top-level PG enum column (`cell.visibility`) — NOT inside
 * `cell.data`, which is content metadata only. The view rule reads
 * the column directly.
 */
export const CellVisibility = literals(['private', 'public']);
export type CellVisibility = Infer<typeof CellVisibility>;

/**
 * Wire form for `cell.path`.
 *
 * At the spec level we only enforce that the value is a non-empty string
 * with a sane upper bound — the cell layer is generic and doesn't impose
 * a path grammar. App-side curation (well-known names like `/map/main`,
 * `/site/events`) is admin-driven. The bound is in UTF-16 code units.
 */
export const CELL_PATH_LENGTH_MAX = 256;

/**
 * Branded so the type system distinguishes a validated path from any other
 * string. Construct by parsing it (`parse(CellPath, s)`) at external
 * boundaries; the RPC dispatcher does this automatically when the wire schema (`CellCreateInput`,
 * `CellGetInput`, `CellUpdateInput`, `CellListInput`) is parsed at the entry
 * point. Frontend callers handing a raw string to `api.cell_*` cast at the
 * callsite (`as CellPath`) — the runtime check still runs server-side.
 */
export const CellPath = brand(bounded_string({ min: 1, max: CELL_PATH_LENGTH_MAX }), 'CellPath');
export type CellPath = Infer<typeof CellPath>;

/**
 * Maximum length of a cell `kind` on the wire, in UTF-16 code units (what
 * `String.length` measures; enforced by `bounded_string`) — on `cell_create`,
 * and on the `cell_list` filter. The cell layer imposes no grammar on `kind`; the bound
 * is there because the tag is copied into every audit row the cell's
 * mutations write. The same bound a cell field name carries
 * (`CELL_FIELD_NAME_REGEX`), the cell layer's other machine-readable tag,
 * and the same value as the Rust spine's `CELL_KIND_LENGTH_MAX`.
 */
export const CELL_KIND_LENGTH_MAX = 64;

/**
 * The largest `cell.revision` — the column is a PostgreSQL `integer`, so a
 * wire revision past it names none (twin of the Rust `CELL_REVISION_MAX`,
 * `i32::MAX`).
 */
export const CELL_REVISION_MAX = 2_147_483_647;

/**
 * A content revision on the wire — `cell.revision`, the content version: an
 * integer from `0` to `CELL_REVISION_MAX`. Twin of the Rust `CellRevision`.
 */
export const CellRevision = pipe(number, safe_integer, min_value(0), max_value(CELL_REVISION_MAX));
export type CellRevision = Infer<typeof CellRevision>;

/**
 * Wire form for a cell row. `data` is the typed-but-permissive `CellData`
 * shape (kind / label / summary typed-and-optional, additional fields
 * pass through). Per-kind shape validation is sub-API and handled by
 * the app's `validate_data` deps callback (see `auth/cell_actions.ts`).
 *
 * `visibility` is the access-control axis — a top-level column on the
 * row, not a field inside `data`. `cell_grant` and `visibility` are the
 * two ACL surfaces; both live as peers, not embedded in content.
 *
 * `path` is the global namespace axis (no tenant/hub scoping).
 *
 * Relations (`members`, `fields`) are NOT carried on the cell row — they
 * live in the `cell_member` / `cell_field` sibling tables. Bundled arrays
 * appear on `CellGetOutput`; other read verbs (`cell_list`) do not bundle.
 *
 * Two fields depend on the caller's level on the cell (`to_cell_json`):
 * `updated_by` is `null` to a caller below edit, and `grant_count` to one
 * below manage. Who last edited a cell is usually a grant's holder, and who
 * holds grants is the manager's to list; `created_by` stays, as the byline.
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
			'Content version — `0` at birth, `+ 1` on every applied content write (a `data` or `path` update, a field write on the cell, a member write under it); visibility and grant writes leave it.'
	}),
	created_by: nullable(Uuid),
	updated_by: meta(nullable(Uuid), {
		description:
			'The last editor, `null` until a first edit — and `null` to a caller below edit on the cell.'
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
