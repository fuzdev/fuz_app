/**
 * Cell-item RPC specs — declarative contract for the four ordered-child
 * verbs (`insert` / `move` / `delete` / `list`).
 *
 * `(parent_id, position) → child_id` rows. `position` is opaque text
 * (fractional-indexing key); the wire validates the alphabet
 * (`^[0-9A-Za-z]+$`) and length, the lex-ordering invariant is the
 * client's contract.
 *
 * @module
 */

import { meta } from '@fuzdev/fuz_schema/meta.ts';
import {
	array,
	boolean,
	brand,
	literal,
	nullable,
	object,
	optional,
	pipe,
	regex,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';
import {
	FRACTIONAL_INDEX_LENGTH_MAX,
	FRACTIONAL_INDEX_REGEX
} from '@fuzdev/fuz_util/fractional_index.ts';

import { ActingActor, bounded_string, Timestamp, Uuid } from '../primitive_schemas.ts';
import type {} from '../id_access.ts';
import { CellRelationListLimit, CellRelationListWithCells } from './cell_relation_list_limit.ts';
import type { RequestResponseActionSpec } from '../actions/action_spec.ts';
import { ERROR_CURSOR_INVALID } from '../http/error_schemas.ts';
import { list_page_cursor_schema, type ListPageCursorGrammar } from '../db/list_page.ts';
import { CellJson } from './cell_json_schema.ts';

// -- Error reasons ----------------------------------------------------------

/** Error reason — `cell_item_list` got neither or both of `parent_id` and `child_id`. */
export const ERROR_CELL_ITEM_LIST_REQUIRES_PARENT_OR_CHILD =
	'cell_item_list_requires_parent_or_child' as const;

/**
 * Error reason — `(parent_id, position)` collision on `cell_item_insert`
 * or `cell_item_move`. Surfaces when two clients computed the same
 * fractional-indexing key (rare given helper-side jitter, which is on by
 * default; the safety net for the residual race). A client that opts out
 * with `{jitter: false}` gets bare deterministic mids, so two of them
 * racing the same bracket collide every time and this stops being rare —
 * that mode is for reproducible callers (seeders, fixtures), not concurrent
 * ones. Client refreshes its bracket and retries.
 */
export const ERROR_CELL_ITEM_POSITION_TAKEN = 'cell_item_position_taken' as const;

// -- Shared schemas ---------------------------------------------------------

/**
 * Position grammar — base62 fractional-indexing key. Wire enforces
 * non-empty, alphabet only, and the helper's `FRACTIONAL_INDEX_LENGTH_MAX`
 * cap (well above realistic lengths even for hundreds of consecutive
 * front-inserts; set high to avoid arbitrary cliffs). Lex ordering is the
 * contract; the no-trailing-`'0'` invariant lives in the helper, not the
 * wire.
 */
export const CellItemPosition = brand(
	pipe(bounded_string({ min: 1, max: FRACTIONAL_INDEX_LENGTH_MAX }), regex(FRACTIONAL_INDEX_REGEX)),
	'CellItemPosition'
);
export type CellItemPosition = Infer<typeof CellItemPosition>;

/**
 * Wire-format for a `cell_item` row.
 *
 * `position` is branded `CellItemPosition` so consumers that round-trip
 * the value back into a `position` input field don't need a cast at every
 * call site. Wire ingress is validated by the `CellItemPosition` schema
 * (alphabet + length); `cell_item.position` carries no CHECK, so egress
 * trusts the writers, every one of which takes a validated position, and
 * the server-side `to_item_json` casts a raw string from `CellItemRow`.
 */
export const ItemJson = object({
	parent_id: Uuid,
	position: CellItemPosition,
	child_id: Uuid,
	created_at: Timestamp
});
export type ItemJson = Infer<typeof ItemJson>;

// -- cell_item_insert -------------------------------------------------------

/**
 * Input for `cell_item_insert`. Caller computes `position` via
 * `fractional_index_between(prev, next)` (`@fuzdev/fuz_util/fractional_index.ts`)
 * client-side. Returns `cell_item_position_taken` on `(parent_id,
 * position)` unique violation; client refreshes bracket and retries.
 */
export const CellItemInsertInput = object({
	parent_id: meta(Uuid, { id_access: { kind: 'edit' }, description: 'Cell to insert into.' }),
	child_id: meta(Uuid, { id_access: { kind: 'view' }, description: 'Cell to insert as a child.' }),
	position: meta(CellItemPosition, {
		description: 'Fractional-indexing key. Client-computed via `fractional_index_between`.'
	}),
	acting: ActingActor
});
export type CellItemInsertInput = Infer<typeof CellItemInsertInput>;

export const CellItemInsertOutput = object({ item: ItemJson });
export type CellItemInsertOutput = Infer<typeof CellItemInsertOutput>;

// -- cell_item_move ---------------------------------------------------------

/**
 * Input for `cell_item_move`. Move within the same parent (cross-parent
 * moves are a future extension).
 */
export const CellItemMoveInput = object({
	parent_id: meta(Uuid, { id_access: { kind: 'edit' }, description: 'Parent cell.' }),
	position: meta(CellItemPosition, { description: 'Current position of the row to move.' }),
	new_position: meta(CellItemPosition, { description: 'New fractional-indexing key.' }),
	acting: ActingActor
});
export type CellItemMoveInput = Infer<typeof CellItemMoveInput>;

export const CellItemMoveOutput = object({ item: ItemJson });
export type CellItemMoveOutput = Infer<typeof CellItemMoveOutput>;

// -- cell_item_delete -------------------------------------------------------

/** Input for `cell_item_delete`. Idempotent on the slot key. */
export const CellItemDeleteInput = object({
	parent_id: meta(Uuid, { id_access: { kind: 'edit' }, description: 'Parent cell.' }),
	position: meta(CellItemPosition, { description: 'Slot to delete.' }),
	acting: ActingActor
});
export type CellItemDeleteInput = Infer<typeof CellItemDeleteInput>;

export const CellItemDeleteOutput = object({
	ok: literal(true),
	deleted: boolean
});
export type CellItemDeleteOutput = Infer<typeof CellItemDeleteOutput>;

// -- cell_item_list ---------------------------------------------------------

/**
 * The forward `cell_item_list` cursor grammar (`db/list_page.ts`): a parent's
 * items in `position` order, bytewise, `v1.item_pa.<position>`. Twin of the
 * Rust `CELL_ITEM_LIST_PARENT_CURSOR_GRAMMAR`.
 */
export const CELL_ITEM_LIST_PARENT_CURSOR_GRAMMAR: ListPageCursorGrammar = {
	tags: ['item_pa'],
	id_kind: null,
	natural_kind: 'position'
};

/**
 * The reverse `cell_item_list` cursor grammar: the items holding a child,
 * oldest first — the item's `created_at`, then its parent's id, then its
 * position — `v1.item_ca.<micros>.<parent_id>.<position>`, since an item has
 * no id of its own. Twin of the Rust `CELL_ITEM_LIST_CHILD_CURSOR_GRAMMAR`.
 */
export const CELL_ITEM_LIST_CHILD_CURSOR_GRAMMAR: ListPageCursorGrammar = {
	tags: ['item_ca'],
	id_kind: 'uuid',
	natural_kind: 'position'
};

/**
 * A `cell_item_list` cursor on the wire, either direction's, refused at
 * params validation when malformed. The handler refuses one of the other
 * direction than the request's.
 */
export const CellItemListCursor = list_page_cursor_schema([
	CELL_ITEM_LIST_PARENT_CURSOR_GRAMMAR,
	CELL_ITEM_LIST_CHILD_CURSOR_GRAMMAR
]);
export type CellItemListCursor = Infer<typeof CellItemListCursor>;

/**
 * Input for `cell_item_list`. Pass `parent_id` for forward items or
 * `child_id` for reverse lists — exactly one; both or neither is
 * `invalid_params` with `ERROR_CELL_ITEM_LIST_REQUIRES_PARENT_OR_CHILD`, from
 * the handler (the schema leaves both optional). Reverse listing has 2-layer
 * authz (child view-check gates the call; per-parent view-check filters
 * the rows).
 *
 * Either direction returns a keyset page (`db/list_page.ts`) of up to `limit`
 * items (default `CELL_RELATION_LIST_LIMIT_DEFAULT`) whose other end the
 * caller can view — the view check runs before the limit, so an item whose
 * far end is hidden is neither listed nor counted. Forward lists a parent's
 * items in `position` order, compared bytewise; reverse lists the items
 * holding a child oldest first. A cursor of one direction is refused in the
 * other (`cursor_invalid`). `with_cells` adds each listed far end's cell.
 */
export const CellItemListInput = meta(
	object({
		parent_id: meta(optional(Uuid), {
			id_access: { kind: 'view' },
			description: 'List forward items whose parent is this cell.'
		}),
		child_id: meta(optional(Uuid), {
			id_access: { kind: 'view' },
			description: 'List reverse parents whose child is this cell.'
		}),
		limit: CellRelationListLimit,
		with_cells: CellRelationListWithCells,
		// `acting` ahead of `cursor`: the first issue names the reason, and the
		// Rust twin decodes `acting` before it reads the cursor
		acting: ActingActor,
		cursor: meta(optional(nullable(CellItemListCursor)), {
			description:
				"The previous page's `next_cursor`, in the same direction; absent or null for the first page.",
			invalid_reason: ERROR_CURSOR_INVALID
		})
	}),
	{ empty_input_handler_guarded: true }
);
export type CellItemListInput = Infer<typeof CellItemListInput>;

/**
 * Output for `cell_item_list`: a keyset page of items, with `cells` beside it
 * when the input asked `with_cells` — each distinct far end of the page's
 * items once (the child forward, the parent reverse), in the order the items
 * first name it, as the caller may see it.
 */
export const CellItemListOutput = object({
	items: array(ItemJson),
	next_cursor: nullable(CellItemListCursor),
	cells: optional(array(CellJson))
});
export type CellItemListOutput = Infer<typeof CellItemListOutput>;

// -- Action specs -----------------------------------------------------------

export const cell_item_insert_action_spec = {
	method: 'cell_item_insert',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: true,
	input: CellItemInsertInput,
	output: CellItemInsertOutput,
	async: true,
	description:
		'Insert a cell as an ordered child at `position` under `parent`. Caller must be able to edit `parent` and view `child`. Returns `cell_item_position_taken` on `(parent_id, position)` unique violation; client refreshes bracket and retries.',
	rate_limit: 'mutation'
} satisfies RequestResponseActionSpec;

export const cell_item_move_action_spec = {
	method: 'cell_item_move',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: true,
	input: CellItemMoveInput,
	output: CellItemMoveOutput,
	async: true,
	description:
		'Move an item within its parent to a new position. Caller must be able to edit `parent`. Returns `cell_item_position_taken` on the new-position unique violation.',
	rate_limit: 'mutation'
} satisfies RequestResponseActionSpec;

export const cell_item_delete_action_spec = {
	method: 'cell_item_delete',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: true,
	input: CellItemDeleteInput,
	output: CellItemDeleteOutput,
	async: true,
	description:
		'Delete the item at `(parent, position)`. Idempotent — `deleted: false` when no row matched. Caller must be able to edit `parent`.',
	rate_limit: 'mutation'
} satisfies RequestResponseActionSpec;

export const cell_item_list_action_spec = {
	method: 'cell_item_list',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'optional', actor: 'optional' },
	side_effects: false,
	input: CellItemListInput,
	output: CellItemListOutput,
	async: true,
	rate_limit: 'ip',
	description:
		"List forward items (pass `parent_id`) or reverse parents (pass `child_id`), a keyset page (`cursor`, `next_cursor`); `with_cells` adds each far end's cell once. Forward listing filters children to those the caller may view (strict target-visibility). Reverse listing has 2-layer authz: gate on view of the child first (404 otherwise), then filter rows by view of each parent. Per-IP rate-limited — symmetric with `cell_get` to bound public-surface id-walking."
} satisfies RequestResponseActionSpec;

/** All cell_item action specs — composed into `all_cell_action_specs`. */
export const all_cell_item_action_specs = [
	cell_item_insert_action_spec,
	cell_item_move_action_spec,
	cell_item_delete_action_spec,
	cell_item_list_action_spec
] as const;
