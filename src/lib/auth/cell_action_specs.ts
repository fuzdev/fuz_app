/**
 * Cell RPC action specs — the declarative contract for the generic cell
 * verbs. App vocabulary (galleries, posts, events) lives in
 * client-side helpers; the wire stays generic.
 *
 * @module
 */

import { meta } from '@fuzdev/fuz_schema/meta.ts';
import {
	array,
	boolean,
	integer,
	literal,
	max_length,
	max_value,
	min_value,
	nullable,
	number,
	object,
	literals,
	optional,
	pipe,
	record,
	with_default_fn,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';

import { ActingActor, bounded_string, FactHashSchema, Uuid } from '../primitive_schemas.ts';
import type {} from '../id_access.ts';
import type {} from '../schema_meta.ts';
import type { RequestResponseActionSpec } from '../actions/action_spec.ts';
import { ERROR_CURSOR_INVALID } from '../http/error_schemas.ts';
import { list_page_cursor_schema, type ListPageCursorGrammar } from '../db/list_page.ts';
import {
	all_cell_grant_action_specs,
	cell_grant_create_action_spec,
	cell_grant_revoke_action_spec,
	cell_grant_list_action_spec,
	CellGrantJson
} from './cell_grant_action_specs.ts';
import {
	all_cell_field_action_specs,
	cell_field_set_action_spec,
	cell_field_remove_action_spec,
	cell_field_list_action_spec,
	CellFieldJson
} from './cell_field_action_specs.ts';
import {
	all_cell_member_action_specs,
	cell_member_insert_action_spec,
	cell_member_move_action_spec,
	cell_member_remove_action_spec,
	cell_member_list_action_spec,
	CellMemberJson
} from './cell_member_action_specs.ts';
import {
	all_cell_audit_action_specs,
	cell_audit_list_action_spec
} from './cell_audit_action_specs.ts';
import { CellData } from './cell_data_schema.ts';
import { CELL_KIND_LENGTH_MAX, CellJson, CellPath, CellVisibility } from './cell_json_schema.ts';

// Re-exported so the codegen's `cell_specs.*` qualifier resolves them
// under the single cell-layer namespace. `cell_action_specs.ts` is the
// registry/aggregator module for the cell layer; the grant / field /
// member specs live in their own files for source-file separation but
// ride the same namespace.
export {
	cell_grant_create_action_spec,
	cell_grant_revoke_action_spec,
	cell_grant_list_action_spec
};
export { cell_field_set_action_spec, cell_field_remove_action_spec, cell_field_list_action_spec };
export {
	cell_member_insert_action_spec,
	cell_member_move_action_spec,
	cell_member_remove_action_spec,
	cell_member_list_action_spec
};
export { cell_audit_list_action_spec };

// -- Error reasons ----------------------------------------------------------

/**
 * Error reason — no live cell has the id or path, or the caller lacks the access the
 * verb needs. A viewer gets it on an edit verb, as a stranger does. `cell_create`
 * also answers it when the parent's root is deleted, and `cell_member_move` for a
 * slot that shows the caller no member.
 */
export const ERROR_CELL_NOT_FOUND = 'cell_not_found' as const;

/** Error reason — a caller who is not an admin supplied `path` (`CellCreateInput`, `CellUpdateInput`). */
export const ERROR_CELL_PATH_ADMIN_ONLY = 'cell_path_admin_only' as const;

/**
 * Error reason — a `path` write collided with an existing active cell's
 * path. A **409** `conflict`. A soft-deleted cell's path is free to reuse.
 */
export const ERROR_CELL_PATH_TAKEN = 'cell_path_taken' as const;

/**
 * Error reason — caller tried to change `cell.visibility` without the manage
 * tier (admin / owner). An editor-grant holder may edit `data`, and may resend
 * the visibility the cell already has.
 */
export const ERROR_CELL_VISIBILITY_MANAGE_ONLY = 'cell_visibility_manage_only' as const;

/** Error reason — input shape for `cell_get` lacked both `id` and `path`. */
export const ERROR_CELL_GET_REQUIRES_ID_OR_PATH = 'cell_get_requires_id_or_path' as const;

/**
 * Error reason — a `kind` key was supplied inside `data`. `kind` is a
 * top-level column (`cell.kind`), not content metadata; accepting it inside
 * `data` would create two sources of truth. Refused on create, update, and a
 * clone's patch.
 */
export const ERROR_CELL_KIND_IN_DATA = 'cell_kind_in_data' as const;

/**
 * Error reason — `cell_create` was given an empty-string `kind`. A typeless cell
 * has a `null` one.
 */
export const ERROR_CELL_KIND_EMPTY = 'cell_kind_empty' as const;

/**
 * Error reason — the mounted `CellCreateAuthorize` denied a create, at the root or
 * under a parent the caller can view. A **403** `forbidden`; a parent the caller
 * can't view is `ERROR_CELL_NOT_FOUND`. `cell_clone` answers it too: each cell it
 * writes is authorized as a parentless create.
 */
export const ERROR_CELL_CREATE_FORBIDDEN = 'cell_create_forbidden' as const;

/**
 * Error reason — a non-admin write's `data` introduces a fact ref the acting
 * actor does not hold. A **403** `forbidden`.
 *
 * A ref is new when the write's derived refs carry a hash its base doesn't —
 * nothing on `cell_create`, the cell's current refs on `cell_update`, the
 * source row's refs on each row `cell_clone` writes — and held when the acting
 * actor has put the fact's bytes (a `fact_holder` row). The answer reads holder
 * rows only, so it is the same for a fact that is stored and one that isn't.
 * The gate is `auth/cell_ref_admission.ts`.
 */
export const ERROR_CELL_REF_NOT_HELD = 'cell_ref_not_held' as const;

/**
 * Error reason — `cell_clone` would copy more than one call may. A **400**.
 *
 * Past `CELL_RELATIONS_BUNDLE_LIMIT` fields or members, or
 * `CELL_CLONE_DATA_BYTES_MAX` of `data`, the patched root's included. Only what
 * the caller may view is counted, so the answer says nothing of hidden members.
 */
export const ERROR_CELL_CLONE_TOO_LARGE = 'cell_clone_too_large' as const;

/**
 * Error reason — a `cell_list` caller with no acting actor passed a
 * `created_by` filter: an unauthenticated caller, or an account-grain one (an
 * account with several actors naming none in `acting`). The filter would let one
 * probe actor ids ("does actor X have any public cells?").
 */
export const ERROR_CELL_LIST_CREATED_BY_REQUIRES_AUTH =
	'cell_list_created_by_requires_auth' as const;

/**
 * Error reason — a `cell_list` caller with no acting actor passed
 * `shared_with: 'me'`: an unauthenticated caller, or an account-grain one.
 * The filter resolves to the acting actor and its role grants, which only a
 * caller acting as an actor has.
 */
export const ERROR_CELL_LIST_SHARED_WITH_REQUIRES_AUTH =
	'cell_list_shared_with_requires_auth' as const;

/**
 * Error reason — `cell_list` was given `ids` beside `limit`, `cursor`,
 * `order_by` or `order_direction`. An `ids` batch is never paged, so a page field
 * beside it would only cut the batch short. A `null` `cursor` passes.
 */
export const ERROR_CELL_LIST_IDS_UNPAGED = 'cell_list_ids_unpaged' as const;

// -- Shared schemas ---------------------------------------------------------

/** The most cells a `cell_list` page asks for, and the most ids in an `ids` batch. More is refused. */
export const CELL_LIST_LIMIT_MAX = 200;
export const CELL_LIST_LIMIT_DEFAULT = 50;

/**
 * The `cell_list` cursor grammar (`db/list_page.ts`): one tag per order
 * (`cell_list_order_tag`), over the cell's UUID. Twin of the Rust
 * `CELL_LIST_CURSOR_GRAMMAR`.
 */
export const CELL_LIST_CURSOR_GRAMMAR: ListPageCursorGrammar = {
	tags: ['cell_cd', 'cell_ca', 'cell_ud', 'cell_ua'],
	id_kind: 'uuid'
};

/**
 * A `cell_list` cursor on the wire, refused at params validation when
 * malformed — another list's, or past its range. The handler refuses one
 * naming another of the list's orders than the request's.
 */
export const CellListCursor = list_page_cursor_schema(CELL_LIST_CURSOR_GRAMMAR);
export type CellListCursor = Infer<typeof CellListCursor>;

/**
 * The most `fields`, and the most `members`, that `cell_get` bundles, counting
 * the edges the caller may view (`CellGetOutput`).
 *
 * Also the most fields, and the most members, one `cell_clone` copies; past it
 * the clone is `ERROR_CELL_CLONE_TOO_LARGE`.
 */
export const CELL_RELATIONS_BUNDLE_LIMIT = 500;

/**
 * Bound on the `data` one `cell_clone` writes: the new root's, its patch
 * merged, and in a deep clone each member cell, in bytes of jsonb text.
 *
 * The default request body limit (`DEFAULT_BODY_LIMIT_BYTES`), so a clone, which
 * spends the same budget as a create, can't write many times what a create can,
 * nor grow a cell one patch at a time. jsonb text can exceed the body a cell was
 * written from, so a cell near the limit may not clone. Past it the clone is
 * `ERROR_CELL_CLONE_TOO_LARGE`.
 */
export const CELL_CLONE_DATA_BYTES_MAX = 1024 * 1024;

// -- cell_create ------------------------------------------------------------

/**
 * Input for `cell_create`. `created_by` is not on the wire: the handler stamps it
 * from the acting actor. A non-`null` `path` is admin-only
 * (`ERROR_CELL_PATH_ADMIN_ONLY`).
 */
export const CellCreateInput = object({
	data: meta(CellData, {
		description:
			'Cell content. Base fields (label / summary) typed; extras loose. A `kind` key here is rejected (`ERROR_CELL_KIND_IN_DATA`) — kind is the top-level field. Per-kind shape is sub-API.'
	}),
	kind: meta(optional(nullable(bounded_string({ max: CELL_KIND_LENGTH_MAX }))), {
		description: `Capability / identity tag, written to the top-level \`cell.kind\` column (not \`data\`). Write-once — fixed at birth, not updatable. Non-empty when present (an empty string is rejected \`ERROR_CELL_KIND_EMPTY\`) and at most ${CELL_KIND_LENGTH_MAX} characters; omit / null for a typeless cell. A creation authorizer (if mounted) gates on this.`
	}),
	visibility: meta(optional(CellVisibility), {
		description:
			"Access-control tag. Top-level column (not in `data`). Default `'private'` when omitted."
	}),
	path: meta(optional(nullable(CellPath)), {
		description: 'Admin-only named lookup alias. Globally unique on active rows.'
	}),
	parent_id: meta(optional(nullable(Uuid)), {
		id_access: { kind: 'view' },
		description:
			'Immediate container — the directory this cell is created in. Omit / null = a root (parentless). The handler resolves `root_id` from it and gates the create through the parent-aware authorizer; `root_id` is handler-derived, never wire input.'
	}),
	acting: ActingActor
});
export type CellCreateInput = Infer<typeof CellCreateInput>;

export const CellCreateOutput = object({ cell: CellJson });
export type CellCreateOutput = Infer<typeof CellCreateOutput>;

// -- cell_get ---------------------------------------------------------------

/**
 * Input for `cell_get`: `id` or `path`, and `id` wins when both are given. Giving
 * neither is `invalid_params` (`ERROR_CELL_GET_REQUIRES_ID_OR_PATH`). A miss and a
 * cell the caller can't view answer the same 404.
 */
export const CellGetInput = meta(
	object({
		id: meta(optional(Uuid), { id_access: { kind: 'view' } }),
		path: optional(CellPath),
		acting: ActingActor
	}),
	{ empty_input_handler_guarded: true }
);
export type CellGetInput = Infer<typeof CellGetInput>;

/**
 * Output for `cell_get`, with the cell's relations (`fields` and `members`)
 * bundled so the common "show this cell with its members" flow needs one
 * round-trip. Only edges whose far end the caller may view are read, up to
 * `CELL_RELATIONS_BUNDLE_LIMIT` of each, so a hidden edge neither takes a slot nor
 * counts: `*_truncated` means more edges the caller may view. The bundle has no
 * cursor, so a client reads a truncated relation from its first page, with
 * `cell_field_list` or `cell_member_list`.
 *
 * `can_grant` is whether the caller manages the cell (admin / owner), which an
 * editor-grant holder with `can_edit` doesn't.
 */
export const CellGetOutput = object({
	cell: CellJson,
	fields: array(CellFieldJson),
	fields_truncated: boolean,
	members: array(CellMemberJson),
	members_truncated: boolean,
	can_edit: boolean,
	can_grant: boolean
});
export type CellGetOutput = Infer<typeof CellGetOutput>;

// -- cell_update ------------------------------------------------------------

/**
 * Input for `cell_update`. Fields left undefined keep their existing value, and
 * `data` replaces the whole of it, unmerged. `path` is admin-only, and `null` clears
 * it. From anyone else the key is refused, `null` included
 * (`ERROR_CELL_PATH_ADMIN_ONLY`). Changing `visibility` needs the manage tier
 * (`ERROR_CELL_VISIBILITY_MANAGE_ONLY`).
 */
export const CellUpdateInput = object({
	cell_id: meta(Uuid, { id_access: { kind: 'edit' }, description: 'Cell to update.' }),
	data: optional(CellData),
	visibility: meta(optional(CellVisibility), {
		description: 'Access-control tag. Top-level column (not in `data`). Manage-tier write.'
	}),
	path: meta(optional(nullable(CellPath)), { description: 'Admin-only path write.' }),
	acting: ActingActor
});
export type CellUpdateInput = Infer<typeof CellUpdateInput>;

export const CellUpdateOutput = object({ cell: CellJson });
export type CellUpdateOutput = Infer<typeof CellUpdateOutput>;

// -- cell_delete ------------------------------------------------------------

export const CellDeleteInput = object({
	cell_id: meta(Uuid, { id_access: { kind: 'manage' }, description: 'Cell to soft-delete.' }),
	acting: ActingActor
});
export type CellDeleteInput = Infer<typeof CellDeleteInput>;

/** Output for `cell_delete`. `deleted` is always `true`: a miss is the `cell_not_found` 404. */
export const CellDeleteOutput = object({
	ok: literal(true),
	deleted: boolean
});
export type CellDeleteOutput = Infer<typeof CellDeleteOutput>;

// -- cell_list --------------------------------------------------------------

/**
 * Input for `cell_list`. Filters are optional and combine with AND. The
 * view rule is applied in the query, so no later filter cuts a page short.
 *
 * A keyset page (`db/list_page.ts`): `limit` rows (default
 * `CELL_LIST_LIMIT_DEFAULT`) from `cursor` (the previous page's `next_cursor`,
 * absent or `null` for the first page) in the order `order_by` /
 * `order_direction` name — `created_at`, or `updated_at`, which reads
 * `COALESCE(updated_at, created_at)` so a never-edited cell sorts by its
 * creation; newest first by default; the id breaks ties. A cursor names the
 * order that minted it, so one sent under another order is refused
 * (`cursor_invalid`). Under `updated_at`, an edit moves its row: newest
 * first, a row not yet read that is edited between two fetches jumps ahead of
 * the cursor and is missed until the list is read again from the start;
 * oldest first, a row already read comes again at the end, so a client keys
 * by id.
 *
 * `ids` fetches a batch in one round-trip, at most `CELL_LIST_LIMIT_MAX` ids. It
 * answers every live cell named that the caller may view, each once and newest
 * first, not in the order of `ids`. An empty list matches nothing. A batch is never
 * paged: `next_cursor` is `null`, and `limit`, `cursor`, `order_by` and
 * `order_direction` beside it are refused (`ERROR_CELL_LIST_IDS_UNPAGED`). The other
 * filters combine with it.
 *
 * `shared_with: 'me'` leaves out the caller's own cells for an admin too, so with
 * `created_by` naming the caller's own actor the result is empty.
 *
 * Every id filter declares `view`: it narrows a view-filtered set.
 */
export const CellListInput = with_default_fn(
	object({
		ids: meta(optional(pipe(array(Uuid), max_length(CELL_LIST_LIMIT_MAX))), {
			id_access: { kind: 'view' },
			description:
				'Batch-fetch by id, never paged: every live cell named that the caller may view. Visibility predicate still applies.'
		}),
		kind: meta(optional(bounded_string({ max: CELL_KIND_LENGTH_MAX })), {
			description:
				'Match `cell.kind = ?`. An empty string matches nothing — no cell carries an empty kind.'
		}),
		visibility: meta(optional(CellVisibility), {
			description:
				"Match `cell.visibility = ?`. The SQL-side auth-narrow already filters to public-or-admitted; this is an additional narrowing filter (e.g. `visibility: 'public'` on the discovery feed so authed callers don't see their own private entries mixed in)."
		}),
		ref: meta(optional(FactHashSchema), {
			id_access: { kind: 'view' },
			description: 'Match cells referencing this fact hash.'
		}),
		created_by: meta(optional(Uuid), {
			id_access: { kind: 'view' },
			description: 'Filter to a specific creator. Needs an acting actor.'
		}),
		path_prefix: meta(optional(CellPath), {
			description: 'Match cells whose path starts with this.'
		}),
		root_id: meta(optional(Uuid), {
			id_access: { kind: 'view' },
			description:
				'Scope to a directory subtree by governing root (`cell.root_id = ?`) — the feed key.'
		}),
		parent_id: meta(optional(Uuid), {
			id_access: { kind: 'view' },
			description: 'The children of one cell (`cell.parent_id = ?`).'
		}),
		shared_with: meta(optional(literal('me')), {
			description:
				'Narrow to cells admitting the caller via `cell_grant`, excluding cells the caller owns. Self-only — a `Uuid` form would need cross-actor role_grant loading. Needs an acting actor.'
		}),
		order_by: optional(literals(['created_at', 'updated_at'])),
		order_direction: optional(literals(['asc', 'desc'])),
		limit: optional(pipe(number, integer, min_value(1), max_value(CELL_LIST_LIMIT_MAX))),
		// `acting` ahead of `cursor`: the first issue names the reason, and the
		// Rust twin decodes `acting` before it reads the cursor, so a request
		// faulting both answers no reason on either spine
		acting: ActingActor,
		cursor: meta(optional(nullable(CellListCursor)), {
			description:
				"The previous page's `next_cursor`, under the same order; absent or null for the first page.",
			invalid_reason: ERROR_CURSOR_INVALID
		})
	}),
	() => ({})
);
export type CellListInput = Infer<typeof CellListInput>;

/**
 * Output for `cell_list`: a keyset page of cells (`db/list_page.ts`'s
 * `{items, next_cursor}`). `cell_grants` is set only for `shared_with: 'me'` with
 * a non-empty page: the grants that admit the caller, keyed by cell id.
 */
export const CellListOutput = object({
	items: array(CellJson),
	next_cursor: nullable(CellListCursor),
	cell_grants: optional(record(array(CellGrantJson)))
});
export type CellListOutput = Infer<typeof CellListOutput>;

// -- cell_clone -------------------------------------------------------------

/**
 * Input for `cell_clone`. A source the caller can't view is a 404. The clone is
 * owned by the caller and keeps the source's `kind` and `visibility`, so a clone of
 * a public cell is public at once. It has no parent and no `path`.
 *
 * The clone gets the source's fields, pointing at the same targets, and its
 * members: the same cells, or copies of them when `deep`. A copy keeps its
 * original's `kind` and `visibility`, but none of the original's fields or members.
 * Edges to cells the caller can't view are left out, with nothing saying so. The
 * source is recorded only in the `cell_clone` audit row's `source_id`.
 */
export const CellCloneInput = object({
	source_id: meta(Uuid, { id_access: { kind: 'view' }, description: 'Cell to clone.' }),
	deep: meta(optional(boolean), {
		description: 'Recurse into `members[]` (depth=1 — clones direct members only). Default false.'
	}),
	// bounded in the handler, merged: `CELL_CLONE_DATA_BYTES_MAX`
	with_data_patch: meta(optional(CellData), {
		description:
			"Optional shallow patch merged into the new root cell's `data` (patch-last semantics)."
	}),
	acting: ActingActor
});
export type CellCloneInput = Infer<typeof CellCloneInput>;

export const CellCloneOutput = object({ cell: CellJson });
export type CellCloneOutput = Infer<typeof CellCloneOutput>;

// -- Action specs -----------------------------------------------------------

export const cell_create_action_spec = {
	method: 'cell_create',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: true,
	input: CellCreateInput,
	output: CellCreateOutput,
	async: true,
	rate_limit: 'account',
	description:
		'Create a cell. Handler stamps `created_by` from auth.actor.id; `path` writes are admin-only. Per-account rate-limited to bound write-spam.'
} satisfies RequestResponseActionSpec;

export const cell_get_action_spec = {
	method: 'cell_get',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'optional', actor: 'optional' },
	side_effects: false,
	input: CellGetInput,
	output: CellGetOutput,
	async: true,
	rate_limit: 'ip',
	description:
		'Fetch a cell by id or path. Per-row view check; unauthed callers get only `cell.visibility === "public"` cells. 404 on miss or unauthorized — no existence leak. Bundled relations are filtered to viewable targets. Per-IP rate-limited as the defense-in-depth complement to `cell_list`: an id-walker that learns ids from a side channel can pivot from the enumeration entry point to per-row reads.'
} satisfies RequestResponseActionSpec;

export const cell_update_action_spec = {
	method: 'cell_update',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: true,
	input: CellUpdateInput,
	output: CellUpdateOutput,
	async: true,
	description:
		'Update a cell. Per-row edit check (admin / owner / editor-grant). `visibility` writes require the manage tier (admin / owner). `path` writes are admin-only. Stamps `updated_by`. A `data` or `path` write moves `revision`.',
	rate_limit: 'mutation'
} satisfies RequestResponseActionSpec;

export const cell_delete_action_spec = {
	method: 'cell_delete',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: true,
	input: CellDeleteInput,
	output: CellDeleteOutput,
	async: true,
	description:
		'Soft-delete a cell. Per-row manage check (admin / owner); an editor-grant holder is refused with the 404 mask. On a scope cell the delete tears the scope down.',
	rate_limit: 'mutation'
} satisfies RequestResponseActionSpec;

export const cell_list_action_spec = {
	method: 'cell_list',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'optional', actor: 'optional' },
	side_effects: false,
	input: CellListInput,
	output: CellListOutput,
	async: true,
	rate_limit: 'ip',
	description:
		'List cells with optional filters, a keyset page (`cursor`, `next_cursor`). SQL-side visibility predicate: admin sees all; authed see owned + public + grant-admitted; a caller with no acting actor sees public-only. `created_by` and `shared_with` are rejected for a caller with no acting actor (account-id enumeration guard). An `ids` batch is never paged. Per-IP rate-limited to bound the public-enumeration surface (paired with `actor_lookup` it would be a scrape primitive).'
} satisfies RequestResponseActionSpec;

export const cell_clone_action_spec = {
	method: 'cell_clone',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: true,
	input: CellCloneInput,
	output: CellCloneOutput,
	async: true,
	rate_limit: 'account',
	description:
		'Clone a cell (optionally deep). New owner is the caller; `path` is always nulled. Provenance recorded only in the `cell_clone` audit row. Every cell a clone writes passes the mounted creation authorizer as a parentless create (a denial is 403 `cell_create_forbidden`). Bounded, over what the caller may view: a source past the relation bundle limit, or a clone that would write `data` past its byte bound, is 400 `cell_clone_too_large`. Per-account rate-limited.'
} satisfies RequestResponseActionSpec;

/**
 * All cell-layer action specs — composed by app registries. Bundles the
 * generic verbs (this module) with the `cell_grant_*`, `cell_field_*`,
 * `cell_member_*`, and `cell_audit_list` specs so codegen + UI clients see a
 * single cell namespace.
 */
export const all_cell_action_specs = [
	cell_create_action_spec,
	cell_get_action_spec,
	cell_update_action_spec,
	cell_delete_action_spec,
	cell_list_action_spec,
	cell_clone_action_spec,
	...all_cell_grant_action_specs,
	...all_cell_field_action_specs,
	...all_cell_member_action_specs,
	...all_cell_audit_action_specs
] as const;
