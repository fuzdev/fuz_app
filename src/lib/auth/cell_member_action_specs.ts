/**
 * RPC specs for a list cell's members: `cell_member_insert`, `cell_member_move`,
 * `cell_member_remove` and `cell_member_list`.
 *
 * A member is a `(list_id, position) → member_id` row, and the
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

/** Error reason — `cell_member_list` got neither or both of `list_id` and `member_id`. */
export const ERROR_CELL_MEMBER_LIST_REQUIRES_LIST_OR_MEMBER =
	'cell_member_list_requires_list_or_member' as const;

/**
 * Error reason — the `(list_id, position)` slot of a `cell_member_insert`, or the
 * new one of a `cell_member_move`, is taken. The later of two clients that computed
 * the same position gets here, and so does a write onto a slot held by a member the
 * caller's list doesn't show, whose cell is deleted or hidden from the caller.
 *
 * The client reads the list again, computes a new position, and retries. Keep the
 * generator's jitter on: with `{jitter: false}` the same neighbors give the same
 * position every time.
 */
export const ERROR_CELL_MEMBER_POSITION_TAKEN = 'cell_member_position_taken' as const;

// -- Shared schemas ---------------------------------------------------------

/**
 * The grammar of a member's position: base62, from 1 to
 * `FRACTIONAL_INDEX_LENGTH_MAX` characters. It allows a trailing `'0'`, which the
 * fuz_util generators never emit, since no position fits between `x` and `x0`.
 */
export const CellMemberPosition = brand(
	pipe(bounded_string({ min: 1, max: FRACTIONAL_INDEX_LENGTH_MAX }), regex(FRACTIONAL_INDEX_REGEX)),
	'CellMemberPosition'
);
export type CellMemberPosition = Infer<typeof CellMemberPosition>;

export const CellMemberJson = object({
	list_id: Uuid,
	position: CellMemberPosition,
	member_id: Uuid,
	created_at: Timestamp
});
export type CellMemberJson = Infer<typeof CellMemberJson>;

// -- cell_member_insert -------------------------------------------------------

/** Input for `cell_member_insert`. One cell can be a member at several positions. */
export const CellMemberInsertInput = object({
	list_id: meta(Uuid, { id_access: { kind: 'edit' }, description: 'The list to insert into.' }),
	member_id: meta(Uuid, {
		id_access: { kind: 'view' },
		description: 'The cell to insert as a member.'
	}),
	position: meta(CellMemberPosition, {
		description: 'Fractional-indexing key. Client-computed via `fractional_index_between`.'
	}),
	acting: ActingActor
});
export type CellMemberInsertInput = Infer<typeof CellMemberInsertInput>;

export const CellMemberInsertOutput = object({ member: CellMemberJson });
export type CellMemberInsertOutput = Infer<typeof CellMemberInsertOutput>;

// -- cell_member_move ---------------------------------------------------------

/**
 * Input for `cell_member_move`, a move within one list. A `position` that shows the
 * caller no member is refused `ERROR_CELL_NOT_FOUND`, and a taken `new_position`
 * `ERROR_CELL_MEMBER_POSITION_TAKEN`. Moving a member onto its own position succeeds,
 * and is a write like any other.
 */
export const CellMemberMoveInput = object({
	list_id: meta(Uuid, { id_access: { kind: 'edit' }, description: 'The list.' }),
	position: meta(CellMemberPosition, { description: 'Current position of the member to move.' }),
	new_position: meta(CellMemberPosition, { description: 'New fractional-indexing key.' }),
	acting: ActingActor
});
export type CellMemberMoveInput = Infer<typeof CellMemberMoveInput>;

export const CellMemberMoveOutput = object({ member: CellMemberJson });
export type CellMemberMoveOutput = Infer<typeof CellMemberMoveOutput>;

// -- cell_member_remove -------------------------------------------------------

export const CellMemberRemoveInput = object({
	list_id: meta(Uuid, { id_access: { kind: 'edit' }, description: 'The list.' }),
	position: meta(CellMemberPosition, { description: 'Position of the member to remove.' }),
	acting: ActingActor
});
export type CellMemberRemoveInput = Infer<typeof CellMemberRemoveInput>;

export const CellMemberRemoveOutput = object({
	ok: literal(true),
	removed: boolean
});
export type CellMemberRemoveOutput = Infer<typeof CellMemberRemoveOutput>;

// -- cell_member_list ---------------------------------------------------------

/**
 * The cursor grammar of a forward `cell_member_list` (`db/list_page.ts`), a list's
 * members in `position` order: `v1.member_pa.<position>`. Twin of the Rust
 * `CELL_MEMBER_LIST_FORWARD_CURSOR_GRAMMAR`.
 */
export const CELL_MEMBER_LIST_FORWARD_CURSOR_GRAMMAR: ListPageCursorGrammar = {
	tags: ['member_pa'],
	id_kind: null,
	natural_kind: 'position'
};

/**
 * The cursor grammar of a reverse `cell_member_list`, the members naming a cell,
 * oldest first: `v1.member_ca.<micros>.<list_id>.<position>`. A member has no id of
 * its own, so its list's id and its position break ties on `created_at`. Twin of the
 * Rust `CELL_MEMBER_LIST_REVERSE_CURSOR_GRAMMAR`.
 */
export const CELL_MEMBER_LIST_REVERSE_CURSOR_GRAMMAR: ListPageCursorGrammar = {
	tags: ['member_ca'],
	id_kind: 'uuid',
	natural_kind: 'position'
};

/** A `cell_member_list` cursor of either direction. */
export const CellMemberListCursor = list_page_cursor_schema([
	CELL_MEMBER_LIST_FORWARD_CURSOR_GRAMMAR,
	CELL_MEMBER_LIST_REVERSE_CURSOR_GRAMMAR
]);
export type CellMemberListCursor = Infer<typeof CellMemberListCursor>;

/**
 * Input for `cell_member_list`: `list_id` for a list's members, or `member_id` for
 * the lists holding a cell. Both or neither is refused
 * `ERROR_CELL_MEMBER_LIST_REQUIRES_LIST_OR_MEMBER`.
 *
 * A cell the caller can't view is refused `ERROR_CELL_NOT_FOUND`. Either direction
 * answers a keyset page (`db/list_page.ts`) of up to `limit` members, by default
 * `CELL_RELATION_LIST_LIMIT_DEFAULT`, whose other end the caller can view. One whose
 * other end is hidden or deleted is neither listed nor counted. Forward is in
 * `position` order, compared bytewise, and reverse is oldest member first.
 *
 * A cursor that is malformed or of the other direction is refused
 * `ERROR_CURSOR_INVALID`, and a `limit` past `CELL_LIST_LIMIT_MAX` beside `with_cells`
 * `ERROR_CELL_RELATION_LIST_WITH_CELLS_LIMIT`.
 */
export const CellMemberListInput = meta(
	object({
		list_id: meta(optional(Uuid), {
			id_access: { kind: 'view' },
			description: 'List the members of this cell.'
		}),
		member_id: meta(optional(Uuid), {
			id_access: { kind: 'view' },
			description: 'List the lists that hold this cell.'
		}),
		limit: CellRelationListLimit,
		with_cells: CellRelationListWithCells,
		// `acting` ahead of `cursor`: the first issue names the reason, and the
		// Rust twin decodes `acting` before it reads the cursor
		acting: ActingActor,
		cursor: meta(optional(nullable(CellMemberListCursor)), {
			description:
				"The previous page's `next_cursor`, in the same direction; absent or null for the first page.",
			invalid_reason: ERROR_CURSOR_INVALID
		})
	}),
	{ empty_input_handler_guarded: true }
);
export type CellMemberListInput = Infer<typeof CellMemberListInput>;

/**
 * Output for `cell_member_list`. `cells` is there when the input asked `with_cells`:
 * each distinct far end of the page once (the member cell forward, the list
 * reverse), in the order the members first name it. A cell deleted or hidden from the
 * caller since the members were read is missing from it.
 */
export const CellMemberListOutput = object({
	items: array(CellMemberJson),
	next_cursor: nullable(CellMemberListCursor),
	cells: optional(array(CellJson))
});
export type CellMemberListOutput = Infer<typeof CellMemberListOutput>;

// -- Action specs -----------------------------------------------------------

export const cell_member_insert_action_spec = {
	method: 'cell_member_insert',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: true,
	input: CellMemberInsertInput,
	output: CellMemberInsertOutput,
	async: true,
	description:
		'Insert a cell as a member of a list at `position`. The caller must be able to edit the list and view the cell. Returns `cell_member_position_taken` when `(list_id, position)` is taken; the client refreshes its bracket and retries.',
	rate_limit: 'mutation'
} satisfies RequestResponseActionSpec;

export const cell_member_move_action_spec = {
	method: 'cell_member_move',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: true,
	input: CellMemberMoveInput,
	output: CellMemberMoveOutput,
	async: true,
	description:
		'Move a member to a new position in its list. The caller must be able to edit the list. Returns `cell_member_position_taken` when the new position is taken.',
	rate_limit: 'mutation'
} satisfies RequestResponseActionSpec;

export const cell_member_remove_action_spec = {
	method: 'cell_member_remove',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: true,
	input: CellMemberRemoveInput,
	output: CellMemberRemoveOutput,
	async: true,
	description:
		'Remove the member at `(list_id, position)` from its list; the member cell is untouched. Idempotent: `removed: false` when no row matched. The caller must be able to edit the list.',
	rate_limit: 'mutation'
} satisfies RequestResponseActionSpec;

export const cell_member_list_action_spec = {
	method: 'cell_member_list',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'optional', actor: 'optional' },
	side_effects: false,
	input: CellMemberListInput,
	output: CellMemberListOutput,
	async: true,
	rate_limit: 'ip',
	description:
		"List a list's members (pass `list_id`) or the lists holding a cell (pass `member_id`), a keyset page (`cursor`, `next_cursor`); `with_cells` adds each far end's cell once. Forward listing filters members to those the caller may view (strict target-visibility). Reverse listing has 2-layer authz: gate on view of the member cell first (404 otherwise), then filter rows by view of each list. Per-IP rate-limited — symmetric with `cell_get` to bound public-surface id-walking."
} satisfies RequestResponseActionSpec;

/** All cell_member action specs — composed into `all_cell_action_specs`. */
export const all_cell_member_action_specs = [
	cell_member_insert_action_spec,
	cell_member_move_action_spec,
	cell_member_remove_action_spec,
	cell_member_list_action_spec
] as const;
