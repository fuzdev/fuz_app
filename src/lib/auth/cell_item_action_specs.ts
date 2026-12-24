/**
 * RPC specs for a list cell's items: `cell_item_insert`, `cell_item_move`,
 * `cell_item_remove` and `cell_item_list`.
 *
 * An item is a `(list_id, position) → item_id` row, and the
 * `(list_id, position)` key is its slot. A list's order is its positions compared
 * bytewise. The client generates each position
 * (`@fuzdev/fuz_util/fractional_index.ts`): the server checks its grammar, and
 * that the slot is free.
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

/** Error reason — `cell_item_list` got neither or both of `list_id` and `item_id`. */
export const ERROR_CELL_ITEM_LIST_REQUIRES_LIST_OR_ITEM =
	'cell_item_list_requires_list_or_item' as const;

/**
 * Error reason — the `(list_id, position)` slot of a `cell_item_insert`, or the
 * new one of a `cell_item_move`, is taken. The later of two clients that computed
 * the same position gets here, and so does a write onto a slot held by an item the
 * caller's list doesn't show, whose cell is deleted or hidden from the caller.
 *
 * The client reads the list again, computes a new position, and retries. Keep the
 * generator's jitter on: with `{jitter: false}` the same neighbors give the same
 * position every time.
 */
export const ERROR_CELL_ITEM_POSITION_TAKEN = 'cell_item_position_taken' as const;

// -- Shared schemas ---------------------------------------------------------

/**
 * The grammar of an item's position: base62, from 1 to
 * `FRACTIONAL_INDEX_LENGTH_MAX` characters. It allows a trailing `'0'`, which the
 * fuz_util generators never emit, since no position fits between `x` and `x0`.
 */
export const CellItemPosition = brand(
	pipe(bounded_string({ min: 1, max: FRACTIONAL_INDEX_LENGTH_MAX }), regex(FRACTIONAL_INDEX_REGEX)),
	'CellItemPosition'
);
export type CellItemPosition = Infer<typeof CellItemPosition>;

export const CellItemJson = object({
	list_id: Uuid,
	position: CellItemPosition,
	item_id: Uuid,
	created_at: Timestamp
});
export type CellItemJson = Infer<typeof CellItemJson>;

// -- cell_item_insert -------------------------------------------------------

/** Input for `cell_item_insert`. One cell can be an item at several positions. */
export const CellItemInsertInput = object({
	list_id: meta(Uuid, { id_access: { kind: 'edit' }, description: 'The list to insert into.' }),
	item_id: meta(Uuid, {
		id_access: { kind: 'view' },
		description: 'The cell to insert as an item.'
	}),
	position: meta(CellItemPosition, {
		description: 'Fractional-indexing key. Client-computed via `fractional_index_between`.'
	}),
	acting: ActingActor
});
export type CellItemInsertInput = Infer<typeof CellItemInsertInput>;

export const CellItemInsertOutput = object({ item: CellItemJson });
export type CellItemInsertOutput = Infer<typeof CellItemInsertOutput>;

// -- cell_item_move ---------------------------------------------------------

/**
 * Input for `cell_item_move`, a move within one list. A `position` that shows the
 * caller no item is refused `ERROR_CELL_NOT_FOUND`, and a taken `new_position`
 * `ERROR_CELL_ITEM_POSITION_TAKEN`. Moving an item onto its own position succeeds,
 * and is a write like any other.
 */
export const CellItemMoveInput = object({
	list_id: meta(Uuid, { id_access: { kind: 'edit' }, description: 'The list.' }),
	position: meta(CellItemPosition, { description: 'Current position of the item to move.' }),
	new_position: meta(CellItemPosition, { description: 'New fractional-indexing key.' }),
	acting: ActingActor
});
export type CellItemMoveInput = Infer<typeof CellItemMoveInput>;

export const CellItemMoveOutput = object({ item: CellItemJson });
export type CellItemMoveOutput = Infer<typeof CellItemMoveOutput>;

// -- cell_item_remove -------------------------------------------------------

export const CellItemRemoveInput = object({
	list_id: meta(Uuid, { id_access: { kind: 'edit' }, description: 'The list.' }),
	position: meta(CellItemPosition, { description: 'Position of the item to remove.' }),
	acting: ActingActor
});
export type CellItemRemoveInput = Infer<typeof CellItemRemoveInput>;

export const CellItemRemoveOutput = object({
	ok: literal(true),
	removed: boolean
});
export type CellItemRemoveOutput = Infer<typeof CellItemRemoveOutput>;

// -- cell_item_list ---------------------------------------------------------

/**
 * The cursor grammar of a forward `cell_item_list` (`db/list_page.ts`), a list's
 * items in `position` order: `v1.item_pa.<position>`. Twin of the Rust
 * `CELL_ITEM_LIST_FORWARD_CURSOR_GRAMMAR`.
 */
export const CELL_ITEM_LIST_FORWARD_CURSOR_GRAMMAR: ListPageCursorGrammar = {
	tags: ['item_pa'],
	id_kind: null,
	natural_kind: 'position'
};

/**
 * The cursor grammar of a reverse `cell_item_list`, the items naming a cell,
 * oldest first: `v1.item_ca.<micros>.<list_id>.<position>`. An item has no id of
 * its own, so its list's id and its position break ties on `created_at`. Twin of the
 * Rust `CELL_ITEM_LIST_REVERSE_CURSOR_GRAMMAR`.
 */
export const CELL_ITEM_LIST_REVERSE_CURSOR_GRAMMAR: ListPageCursorGrammar = {
	tags: ['item_ca'],
	id_kind: 'uuid',
	natural_kind: 'position'
};

/** A `cell_item_list` cursor of either direction. */
export const CellItemListCursor = list_page_cursor_schema([
	CELL_ITEM_LIST_FORWARD_CURSOR_GRAMMAR,
	CELL_ITEM_LIST_REVERSE_CURSOR_GRAMMAR
]);
export type CellItemListCursor = Infer<typeof CellItemListCursor>;

/**
 * Input for `cell_item_list`: `list_id` for a list's items, or `item_id` for
 * the lists holding a cell. Both or neither is refused
 * `ERROR_CELL_ITEM_LIST_REQUIRES_LIST_OR_ITEM`.
 *
 * A cell the caller can't view is refused `ERROR_CELL_NOT_FOUND`. Either direction
 * answers a keyset page (`db/list_page.ts`) of up to `limit` items, by default
 * `CELL_RELATION_LIST_LIMIT_DEFAULT`, whose other end the caller can view. One whose
 * other end is hidden or deleted is neither listed nor counted. Forward is in
 * `position` order, compared bytewise, and reverse is oldest item first.
 *
 * A cursor that is malformed or of the other direction is refused
 * `ERROR_CURSOR_INVALID`, and a `limit` past `CELL_LIST_LIMIT_MAX` beside `with_cells`
 * `ERROR_CELL_RELATION_LIST_WITH_CELLS_LIMIT`.
 */
export const CellItemListInput = meta(
	object({
		list_id: meta(optional(Uuid), {
			id_access: { kind: 'view' },
			description: 'List the items of this cell.'
		}),
		item_id: meta(optional(Uuid), {
			id_access: { kind: 'view' },
			description: 'List the lists that hold this cell.'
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
 * Output for `cell_item_list`. `cells` is there when the input asked `with_cells`:
 * each distinct far end of the page once (the item cell forward, the list
 * reverse), in the order the items first name it. A cell deleted or hidden from the
 * caller since the items were read is missing from it.
 */
export const CellItemListOutput = object({
	items: array(CellItemJson),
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
		'Insert a cell as an item of a list at `position`. The caller must be able to edit the list and view the cell. Returns `cell_item_position_taken` when `(list_id, position)` is taken; the client refreshes its bracket and retries.',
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
		'Move an item to a new position in its list. The caller must be able to edit the list. Returns `cell_item_position_taken` when the new position is taken.',
	rate_limit: 'mutation'
} satisfies RequestResponseActionSpec;

export const cell_item_remove_action_spec = {
	method: 'cell_item_remove',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: true,
	input: CellItemRemoveInput,
	output: CellItemRemoveOutput,
	async: true,
	description:
		'Remove the item at `(list_id, position)` from its list; the item cell is untouched. Idempotent: `removed: false` when no row matched. The caller must be able to edit the list.',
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
		"List a list's items (pass `list_id`) or the lists holding a cell (pass `item_id`), a keyset page (`cursor`, `next_cursor`); `with_cells` adds each far end's cell once. Forward listing filters items to those the caller may view (strict target-visibility). Reverse listing has 2-layer authz: gate on view of the item cell first (404 otherwise), then filter rows by view of each list. Per-IP rate-limited — symmetric with `cell_get` to bound public-surface id-walking."
} satisfies RequestResponseActionSpec;

/** All cell_item action specs — composed into `all_cell_action_specs`. */
export const all_cell_item_action_specs = [
	cell_item_insert_action_spec,
	cell_item_move_action_spec,
	cell_item_remove_action_spec,
	cell_item_list_action_spec
] as const;
