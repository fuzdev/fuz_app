/**
 * Cell-member RPC specs — declarative contract for the four list-member
 * verbs (`insert` / `move` / `remove` / `list`).
 *
 * `(list_id, position) → member_id` rows: a list cell holds its members in
 * `position` order, and the `(list_id, position)` key is the slot. Removing a
 * member leaves the member cell untouched. `position` is opaque text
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

/** Error reason — `cell_member_list` got neither or both of `list_id` and `member_id`. */
export const ERROR_CELL_MEMBER_LIST_REQUIRES_LIST_OR_MEMBER =
	'cell_member_list_requires_list_or_member' as const;

/**
 * Error reason — `(list_id, position)` collision on `cell_member_insert`
 * or `cell_member_move`. Surfaces when two clients computed the same
 * fractional-indexing key (rare given helper-side jitter, which is on by
 * default; the safety net for the residual race). A client that opts out
 * with `{jitter: false}` gets bare deterministic mids, so two of them
 * racing the same bracket collide every time and this stops being rare —
 * that mode is for reproducible callers (seeders, fixtures), not concurrent
 * ones. Client refreshes its bracket and retries.
 */
export const ERROR_CELL_MEMBER_POSITION_TAKEN = 'cell_member_position_taken' as const;

// -- Shared schemas ---------------------------------------------------------

/**
 * Position grammar — base62 fractional-indexing key. Wire enforces
 * non-empty, alphabet only, and the helper's `FRACTIONAL_INDEX_LENGTH_MAX`
 * cap (well above realistic lengths even for hundreds of consecutive
 * front-inserts; set high to avoid arbitrary cliffs). Lex ordering is the
 * contract; the no-trailing-`'0'` invariant lives in the helper, not the
 * wire.
 */
export const CellMemberPosition = brand(
	pipe(bounded_string({ min: 1, max: FRACTIONAL_INDEX_LENGTH_MAX }), regex(FRACTIONAL_INDEX_REGEX)),
	'CellMemberPosition'
);
export type CellMemberPosition = Infer<typeof CellMemberPosition>;

/**
 * Wire-format for a `cell_member` row.
 *
 * `position` is branded `CellMemberPosition` so consumers that round-trip
 * the value back into a `position` input field don't need a cast at every
 * call site. Wire ingress is validated by the `CellMemberPosition` schema
 * (alphabet + length); `cell_member.position` carries no CHECK, so egress
 * trusts the writers, every one of which takes a validated position, and
 * the server-side `to_cell_member_json` casts a raw string from `CellMemberRow`.
 */
export const CellMemberJson = object({
	list_id: Uuid,
	position: CellMemberPosition,
	member_id: Uuid,
	created_at: Timestamp
});
export type CellMemberJson = Infer<typeof CellMemberJson>;

// -- cell_member_insert -------------------------------------------------------

/**
 * Input for `cell_member_insert`. Caller computes `position` via
 * `fractional_index_between(prev, next)` (`@fuzdev/fuz_util/fractional_index.ts`)
 * client-side. Returns `cell_member_position_taken` on `(list_id,
 * position)` unique violation; client refreshes bracket and retries.
 */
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
 * Input for `cell_member_move`. Move within the same list (moves between
 * lists are a future extension).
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

/**
 * Input for `cell_member_remove`. Idempotent on the slot key; the member cell
 * is untouched.
 */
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
 * The forward `cell_member_list` cursor grammar (`db/list_page.ts`): a list's
 * members in `position` order, bytewise, `v1.member_pa.<position>`. Twin of the
 * Rust `CELL_MEMBER_LIST_FORWARD_CURSOR_GRAMMAR`.
 */
export const CELL_MEMBER_LIST_FORWARD_CURSOR_GRAMMAR: ListPageCursorGrammar = {
	tags: ['member_pa'],
	id_kind: null,
	natural_kind: 'position'
};

/**
 * The reverse `cell_member_list` cursor grammar: the members naming a cell,
 * oldest first — the member's `created_at`, then its list's id, then its
 * position — `v1.member_ca.<micros>.<list_id>.<position>`, since a member has
 * no id of its own. Twin of the Rust `CELL_MEMBER_LIST_REVERSE_CURSOR_GRAMMAR`.
 */
export const CELL_MEMBER_LIST_REVERSE_CURSOR_GRAMMAR: ListPageCursorGrammar = {
	tags: ['member_ca'],
	id_kind: 'uuid',
	natural_kind: 'position'
};

/**
 * A `cell_member_list` cursor on the wire, either direction's, refused at
 * params validation when malformed. The handler refuses one of the other
 * direction than the request's.
 */
export const CellMemberListCursor = list_page_cursor_schema([
	CELL_MEMBER_LIST_FORWARD_CURSOR_GRAMMAR,
	CELL_MEMBER_LIST_REVERSE_CURSOR_GRAMMAR
]);
export type CellMemberListCursor = Infer<typeof CellMemberListCursor>;

/**
 * Input for `cell_member_list`. Pass `list_id` for a list's members or
 * `member_id` for the lists holding a cell — exactly one; both or neither is
 * `invalid_params` with `ERROR_CELL_MEMBER_LIST_REQUIRES_LIST_OR_MEMBER`, from
 * the handler (the schema leaves both optional). Reverse listing has 2-layer
 * authz (the member cell's view-check gates the call; per-list view-check
 * filters the rows).
 *
 * Either direction returns a keyset page (`db/list_page.ts`) of up to `limit`
 * members (default `CELL_RELATION_LIST_LIMIT_DEFAULT`) whose other end the
 * caller can view — the view check runs before the limit, so a member whose
 * far end is hidden is neither listed nor counted. Forward lists a list's
 * members in `position` order, compared bytewise; reverse lists the members
 * naming a cell oldest first. A cursor of one direction is refused in the
 * other (`cursor_invalid`). `with_cells` adds each listed far end's cell.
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
 * Output for `cell_member_list`: a keyset page of members under the page key
 * `items`, with `cells` beside it when the input asked `with_cells` — each
 * distinct far end of the page's members once (the member cell forward, the
 * list reverse), in the order the members first name it, as the caller may see
 * it.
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
