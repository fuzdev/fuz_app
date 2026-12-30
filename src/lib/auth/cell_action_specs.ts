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
	brand,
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
	regex,
	string,
	with_default_fn,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';

import { ActingActor, bounded_string, FactHashSchema, Uuid } from '../primitive_schemas.ts';
import type {} from '../id_access.ts';
import type {} from '../schema_meta.ts';
import type { RequestResponseActionSpec } from '../actions/action_spec.ts';
import { ERROR_CURSOR_INVALID } from '../http/error_schemas.ts';
import { find_page_cursor_schema, type FindPageCursorGrammar } from '../db/find_page.ts';
import {
	all_cell_grant_action_specs,
	cell_grant_create_action_spec,
	cell_grant_revoke_action_spec,
	cell_grant_find_action_spec,
	CellGrantJson
} from './cell_grant_action_specs.ts';
import {
	all_cell_field_action_specs,
	cell_field_set_action_spec,
	cell_field_remove_action_spec,
	cell_field_find_action_spec,
	CellFieldJson
} from './cell_field_action_specs.ts';
import {
	all_cell_item_action_specs,
	cell_item_insert_action_spec,
	cell_item_move_action_spec,
	cell_item_remove_action_spec,
	cell_item_find_action_spec,
	CellItemJson
} from './cell_item_action_specs.ts';
import {
	all_cell_audit_action_specs,
	cell_audit_find_action_spec
} from './cell_audit_action_specs.ts';
import { CellData } from './cell_data_schema.ts';
import {
	CELL_KIND_LENGTH_MAX,
	CellJson,
	CellPath,
	CellRevision,
	CellVisibility
} from './cell_json_schema.ts';

// Re-exported so the codegen's `cell_specs.*` qualifier resolves them
// under the single cell-layer namespace. `cell_action_specs.ts` is the
// registry/aggregator module for the cell layer; the grant / field /
// item specs live in their own files for source-file separation but
// ride the same namespace.
export {
	cell_grant_create_action_spec,
	cell_grant_revoke_action_spec,
	cell_grant_find_action_spec
};
export { cell_field_set_action_spec, cell_field_remove_action_spec, cell_field_find_action_spec };
export {
	cell_item_insert_action_spec,
	cell_item_move_action_spec,
	cell_item_remove_action_spec,
	cell_item_find_action_spec
};
export { cell_audit_find_action_spec };

// -- Error reasons ----------------------------------------------------------

/**
 * Error reason — no live cell has the id or path, or the caller lacks the access the
 * verb needs. A viewer gets it on an edit verb, as a stranger does. `cell_create`
 * also answers it when the parent's root is deleted, and `cell_item_move` for a
 * slot that shows the caller no item.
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

/**
 * Error reason — a content write's `expected_revision` isn't the cell's `revision`.
 * A **409** `conflict` that wrote nothing, with the cell's revision as
 * `current_revision` beside the reason. `cell_update` and the field and item writes
 * answer it, only to a caller who can edit the cell.
 *
 * The client reads the cell again and decides what to send. A write resent because its
 * answer was lost gets this too, when the first one landed and moved the revision.
 */
export const ERROR_CELL_REVISION_CONFLICT = 'cell_revision_conflict' as const;

/**
 * Error reason — the `nonce` of a `cell_create` or `cell_clone` already made a cell,
 * which has since been deleted or which the caller can no longer view. A **409**
 * `conflict` that wrote nothing and doesn't say which of the two it is.
 *
 * The first request landed, so don't resend by yourself with a new nonce: that could
 * bring back what someone deleted.
 */
export const ERROR_CELL_NONCE_SPENT = 'cell_nonce_spent' as const;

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
 * Past `CELL_RELATIONS_BUNDLE_LIMIT` fields or items, or
 * `CELL_CLONE_DATA_BYTES_MAX` of `data`, the patched root's included, or when a cell
 * it would write holds more JSON tokens than one request may (`MAX_JSON_TOKENS`). Only
 * what the caller may view is counted, so the answer says nothing of hidden items.
 */
export const ERROR_CELL_CLONE_TOO_LARGE = 'cell_clone_too_large' as const;

/**
 * Error reason — a `cell_find` caller with no acting actor passed a
 * `created_by` filter: an unauthenticated caller, or an account-grain one (an
 * account with several actors naming none in `acting`). The filter would let one
 * probe actor ids ("does actor X have any public cells?").
 */
export const ERROR_CELL_FIND_CREATED_BY_REQUIRES_AUTH =
	'cell_find_created_by_requires_auth' as const;

/**
 * Error reason — a `cell_find` caller with no acting actor passed
 * `shared_with: 'me'`: an unauthenticated caller, or an account-grain one.
 * The filter resolves to the acting actor and its role grants, which only a
 * caller acting as an actor has.
 */
export const ERROR_CELL_FIND_SHARED_WITH_REQUIRES_AUTH =
	'cell_find_shared_with_requires_auth' as const;

/**
 * Error reason — `cell_find` was given `ids` beside `limit`, `cursor`,
 * `order_by` or `order_direction`. An `ids` batch is never paged, so a page field
 * beside it is refused. A `null` `cursor` passes.
 */
export const ERROR_CELL_FIND_IDS_UNPAGED = 'cell_find_ids_unpaged' as const;

/**
 * Error reason — the cells an `ids` batch names hold more than
 * `CELL_FIND_DATA_BYTES_MAX` of `data`. A **400**. Ask for fewer ids. Only cells
 * the caller may view are counted.
 */
export const ERROR_CELL_FIND_IDS_TOO_LARGE = 'cell_find_ids_too_large' as const;

// -- Shared schemas ---------------------------------------------------------

/** The most cells a `cell_find` page asks for, and the most ids in an `ids` batch. More is refused. */
export const CELL_FIND_LIMIT_MAX = 200;
export const CELL_FIND_LIMIT_DEFAULT = 50;

/**
 * The `cell_find` cursor grammar (`db/find_page.ts`): one tag per order
 * (`cell_find_order_tag`), over the cell's UUID. Twin of the Rust
 * `CELL_FIND_CURSOR_GRAMMAR`.
 */
export const CELL_FIND_CURSOR_GRAMMAR: FindPageCursorGrammar = {
	tags: ['cell_cd', 'cell_ca', 'cell_ud', 'cell_ua'],
	id_kind: 'uuid'
};

/**
 * A `cell_find` cursor on the wire, refused at params validation when
 * malformed — another find's, or past its range. The handler refuses one
 * naming another of the find's orders than the request's.
 */
export const CellFindCursor = find_page_cursor_schema(CELL_FIND_CURSOR_GRAMMAR);
export type CellFindCursor = Infer<typeof CellFindCursor>;

/**
 * The most `fields`, and the most `items`, that `cell_get` bundles, counting
 * the edges the caller may view (`CellGetOutput`).
 *
 * Also the most fields, and the most items, one `cell_clone` copies; past it
 * the clone is `ERROR_CELL_CLONE_TOO_LARGE`.
 */
export const CELL_RELATIONS_BUNDLE_LIMIT = 500;

/**
 * Bound on the `data` one `cell_clone` writes: the new root's, its patch
 * merged, and in a deep clone each item cell, in bytes of jsonb text.
 *
 * The default request body limit (`DEFAULT_BODY_LIMIT_BYTES`), so a clone, which
 * spends the same budget as a create, can't write many times what a create can,
 * nor grow a cell one patch at a time. jsonb text can exceed the body a cell was
 * written from, so a cell near the limit may not clone. Past it the clone is
 * `ERROR_CELL_CLONE_TOO_LARGE`.
 */
export const CELL_CLONE_DATA_BYTES_MAX = 1024 * 1024;

/**
 * The most `data` one page of cells holds, in bytes of jsonb text. A page's first
 * cell is always given, so a larger one is a page of its own.
 */
export const CELL_FIND_DATA_BYTES_MAX = 2 * 1024 * 1024;

/**
 * What makes a `cell_create` or a `cell_clone` safe to resend: 32 lowercase hex digits
 * the client picks at random, one for each cell it means to make.
 *
 * The cell's id is derived from it (`auth/cell_derived_id.ts`), so a request resent with
 * the same nonce, by the same actor to the same verb (and of the same original), finds
 * the cell the first one made. It is no secret and no credential.
 *
 * Branded: get one with `parse_or_throw(CellNonce, crypto.randomUUID().replaceAll('-', ''))`.
 */
export const CellNonce = brand(pipe(string, regex(/^[0-9a-f]{32}$/)), 'CellNonce');
export type CellNonce = Infer<typeof CellNonce>;

/** The `created` of the two verbs that make a cell. */
const CellCreated = meta(boolean, {
	description:
		'Whether this request made the cell. `false`: an earlier request with this `nonce` did, and `cell` is that cell as it is now, whatever this request asked for.'
});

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
	nonce: meta(optional(CellNonce), {
		description:
			'Makes the create safe to resend: 32 random lowercase hex digits, new for each cell. The id is derived from it and the acting actor. Omit for a random id.'
	}),
	acting: ActingActor
});
export type CellCreateInput = Infer<typeof CellCreateInput>;

export const CellCreateOutput = object({ cell: CellJson, created: CellCreated });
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
 * Output for `cell_get`, with the cell's relations (`fields` and `items`)
 * bundled so the common "show this cell with its items" flow needs one
 * round-trip. Only edges whose far end the caller may view are read, up to
 * `CELL_RELATIONS_BUNDLE_LIMIT` of each, so a hidden edge neither takes a slot nor
 * counts: `*_truncated` means more edges the caller may view. The bundle has no
 * cursor, so a client reads a truncated relation from its first page, with
 * `cell_field_find` or `cell_item_find`.
 *
 * `can_grant` is whether the caller manages the cell (admin / owner), which an
 * editor-grant holder with `can_edit` doesn't.
 */
export const CellGetOutput = object({
	cell: CellJson,
	fields: array(CellFieldJson),
	fields_truncated: boolean,
	items: array(CellItemJson),
	items_truncated: boolean,
	can_edit: boolean,
	can_grant: boolean
});
export type CellGetOutput = Infer<typeof CellGetOutput>;

// -- cell_update ------------------------------------------------------------

/**
 * Input for `cell_update`. Fields left undefined keep their existing value, and
 * `data` replaces the whole of it, unmerged. `path` is admin-only, and `null` clears
 * it. From anyone else a `path` is refused, `null` included
 * (`ERROR_CELL_PATH_ADMIN_ONLY`). Changing `visibility` needs the manage tier
 * (`ERROR_CELL_VISIBILITY_MANAGE_ONLY`). A wrong `expected_revision` refuses every
 * patch, one of `visibility` alone or of nothing included (`ERROR_CELL_REVISION_CONFLICT`).
 */
export const CellUpdateInput = object({
	cell_id: meta(Uuid, { id_access: { kind: 'edit' }, description: 'Cell to update.' }),
	data: optional(CellData),
	visibility: meta(optional(CellVisibility), {
		description:
			'Access-control tag. Top-level column (not in `data`). Changing it needs the manage tier.'
	}),
	path: meta(optional(nullable(CellPath)), { description: 'Admin-only path write.' }),
	expected_revision: meta(optional(CellRevision), {
		description:
			"The cell's `revision` as the caller last read it. The write is refused `cell_revision_conflict` when the cell is at another, whatever it patches. Omit to write at any revision."
	}),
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

// -- cell_find --------------------------------------------------------------

/**
 * Input for `cell_find`. Filters are optional and combine with AND. The
 * view rule is applied in the query, so a hidden cell doesn't shorten a page.
 *
 * A keyset page (`db/find_page.ts`): up to `limit` rows (default
 * `CELL_FIND_LIMIT_DEFAULT`), fewer where their `data` reaches
 * `CELL_FIND_DATA_BYTES_MAX`, from `cursor` (the previous page's `next_cursor`,
 * absent or `null` for the first page) in the order `order_by` /
 * `order_direction` name — `created_at`, or `updated_at`, which reads
 * `COALESCE(updated_at, created_at)` so a cell with no `updated_at` sorts by its
 * creation; newest first by default; the id breaks ties. A cursor names the
 * order that minted it, so one sent under another order is refused
 * (`cursor_invalid`). Under `updated_at`, a content write (a `cell_update` with
 * `data` or `path`, a field or item write on the cell) moves its row: newest
 * first, a row not yet read that is written between two fetches jumps ahead of
 * the cursor and is missed until the find is read again from the start;
 * oldest first, a row already read comes again at the end, so a client keys
 * by id.
 *
 * `ids` fetches a batch in one round-trip, at most `CELL_FIND_LIMIT_MAX` ids. It
 * answers every live cell named that the caller may view, each once and newest
 * first, not in the order of `ids`. An empty list matches nothing. A batch is never
 * paged: `next_cursor` is `null`, and `limit`, `cursor`, `order_by` and
 * `order_direction` beside it are refused (`ERROR_CELL_FIND_IDS_UNPAGED`). One whose
 * cells hold too much `data` for a page is refused whole
 * (`ERROR_CELL_FIND_IDS_TOO_LARGE`), and one cell is never too much. The other filters
 * combine with it.
 *
 * `shared_with: 'me'` leaves out the caller's own cells for an admin too, so with
 * `created_by` naming the caller's own actor the result is empty.
 *
 * Every id filter declares `view`: it narrows a view-filtered set.
 */
export const CellFindInput = with_default_fn(
	object({
		ids: meta(optional(pipe(array(Uuid), max_length(CELL_FIND_LIMIT_MAX))), {
			id_access: { kind: 'view' },
			description:
				'Batch-fetch by id, never paged: every live cell named that the caller may view, or a refusal when their `data` is too much for one answer. Visibility predicate still applies.'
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
		limit: meta(optional(pipe(number, integer, min_value(1), max_value(CELL_FIND_LIMIT_MAX))), {
			description: `The most cells a page holds: default ${CELL_FIND_LIMIT_DEFAULT}, max ${CELL_FIND_LIMIT_MAX}. A page can end sooner, with a \`next_cursor\`, where its cells' \`data\` reaches a byte bound.`
		}),
		// `acting` ahead of `cursor`: the first issue names the reason, and the
		// Rust twin decodes `acting` before it reads the cursor, so a request
		// faulting both answers no reason on either spine
		acting: ActingActor,
		cursor: meta(optional(nullable(CellFindCursor)), {
			description:
				"The previous page's `next_cursor`, under the same order; absent or null for the first page.",
			invalid_reason: ERROR_CURSOR_INVALID
		})
	}),
	() => ({})
);
export type CellFindInput = Infer<typeof CellFindInput>;

/**
 * Output for `cell_find`: a keyset page of cells (`db/find_page.ts`'s
 * `{rows, next_cursor}`). Only a `null` `next_cursor` ends the find: a page can hold
 * fewer than `limit`. `cell_grants` is set only for `shared_with: 'me'` with
 * a non-empty page: the grants that admit the caller, keyed by cell id.
 */
export const CellFindOutput = object({
	rows: array(CellJson),
	next_cursor: nullable(CellFindCursor),
	cell_grants: optional(record(array(CellGrantJson)))
});
export type CellFindOutput = Infer<typeof CellFindOutput>;

// -- cell_clone -------------------------------------------------------------

/**
 * Input for `cell_clone`. An original the caller can't view is a 404. The clone is
 * owned by the caller, keeps the original's `kind`, and is private, whatever the
 * original's `visibility`. It has no parent and no `path`.
 *
 * The clone gets the original's fields, pointing at the same targets, and its
 * items: the same cells, or copies of them when `deep`. A copied item cell is private
 * too and keeps its own `kind`, but none of its fields or items. So making a deep clone
 * public shows nobody else its items until each is made public. Edges to cells
 * the caller can't view are left out, with nothing saying so. The original is
 * recorded only in the `cell_clone` audit row's `original_id`.
 */
export const CellCloneInput = object({
	original_id: meta(Uuid, { id_access: { kind: 'view' }, description: 'Cell to clone.' }),
	deep: meta(optional(boolean), {
		description: 'Recurse into `items[]` (depth=1 — clones direct items only). Default false.'
	}),
	// bounded in the handler, merged: `CELL_CLONE_DATA_BYTES_MAX`, `MAX_JSON_TOKENS`
	with_data_patch: meta(optional(CellData), {
		description:
			"Optional shallow patch merged into the new root cell's `data` (patch-last semantics)."
	}),
	nonce: meta(optional(CellNonce), {
		description:
			"Makes the clone safe to resend: 32 random lowercase hex digits, new for each clone. The new root's id is derived from it, the acting actor and `original_id`. Omit for a random id."
	}),
	acting: ActingActor
});
export type CellCloneInput = Infer<typeof CellCloneInput>;

export const CellCloneOutput = object({ cell: CellJson, created: CellCreated });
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
		'Create a cell. Handler stamps `created_by` from auth.actor.id; `path` writes are admin-only. A repeat of a `nonce` makes nothing and answers the cell the first request made, or 409 `cell_nonce_spent` when that cell is deleted or the caller can no longer view it. Per-account rate-limited to bound write-spam.'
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
		'Fetch a cell by id or path. Per-row view check; unauthed callers get only `cell.visibility === "public"` cells. 404 on miss or unauthorized — no existence leak. Bundled relations are filtered to viewable targets. Per-IP rate-limited as the defense-in-depth complement to `cell_find`: an id-walker that learns ids from a side channel can pivot from the enumeration entry point to per-row reads.'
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
		'Update a cell. Per-row edit check (admin / owner / editor-grant). Changing `visibility` needs the manage tier (admin / owner). `path` writes are admin-only. A `data` or `path` write moves `revision`, `updated_at` and `updated_by`; a `visibility` change alone moves none of them.',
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
		'Soft-delete a cell. Per-row manage check (admin / owner); an editor-grant holder is refused with the 404 mask. Leaves `revision`, `updated_at` and `updated_by`; the `cell_delete` audit row records who deleted it. On a scope cell the delete tears the scope down.',
	rate_limit: 'mutation'
} satisfies RequestResponseActionSpec;

export const cell_find_action_spec = {
	method: 'cell_find',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'optional', actor: 'optional' },
	side_effects: false,
	input: CellFindInput,
	output: CellFindOutput,
	async: true,
	rate_limit: 'ip',
	description:
		'List cells with optional filters, a keyset page (`cursor`, `next_cursor`). SQL-side visibility predicate: admin sees all; authed see owned + public + grant-admitted; a caller with no acting actor sees public-only. `created_by` and `shared_with` are rejected for a caller with no acting actor (actor-id enumeration guard). An `ids` batch is never paged, and is refused when its cells are too large for one answer. Only a null `next_cursor` ends the find: a page can hold fewer than `limit`. Per-IP rate-limited to bound the public-enumeration surface (paired with `actor_lookup` it would be a scrape primitive).'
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
		'Clone a cell (optionally deep). New owner is the caller; `path` is always nulled, and every cell written is private, whatever its source. A repeat of a `nonce` over one original makes nothing and answers the clone the first request made, or 409 `cell_nonce_spent` when that clone is deleted or the caller can no longer view it. Provenance recorded only in the `cell_clone` audit row. Every cell a clone writes passes the mounted creation authorizer as a parentless create (a denial is 403 `cell_create_forbidden`). Bounded, over what the caller may view: a source past the relation bundle limit, or a clone that would write `data` past its byte bound, or a cell of more JSON tokens than one request may hold, is 400 `cell_clone_too_large`. Per-account rate-limited.'
} satisfies RequestResponseActionSpec;

/**
 * All cell-layer action specs — composed by app registries. Bundles the
 * generic verbs (this module) with the `cell_grant_*`, `cell_field_*`,
 * `cell_item_*`, and `cell_audit_find` specs so codegen + UI clients see a
 * single cell namespace.
 */
export const all_cell_action_specs = [
	cell_create_action_spec,
	cell_get_action_spec,
	cell_update_action_spec,
	cell_delete_action_spec,
	cell_find_action_spec,
	cell_clone_action_spec,
	...all_cell_grant_action_specs,
	...all_cell_field_action_specs,
	...all_cell_item_action_specs,
	...all_cell_audit_action_specs
] as const;
