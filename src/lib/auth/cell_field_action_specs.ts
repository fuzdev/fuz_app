/**
 * Specs of the three cell-field verbs (`set` / `remove` / `list`).
 *
 * A field is a `(source_id, name) → target_id` edge, modeled after a JSON object's
 * key and value: one target per name, and setting a name again overwrites it.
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
	string,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';

import { ActingActor, Timestamp, Uuid } from '../primitive_schemas.ts';
import type {} from '../id_access.ts';
import { CellRelationListLimit, CellRelationListWithCells } from './cell_relation_list_limit.ts';
import type { RequestResponseActionSpec } from '../actions/action_spec.ts';
import { ERROR_CURSOR_INVALID } from '../http/error_schemas.ts';
import { list_page_cursor_schema, type ListPageCursorGrammar } from '../db/list_page.ts';
import { CellJson } from './cell_json_schema.ts';

// -- Error reasons ----------------------------------------------------------

/** Error reason — `cell_field_list` got neither or both of `source_id` and `target_id`. */
export const ERROR_CELL_FIELD_LIST_REQUIRES_SOURCE_OR_TARGET =
	'cell_field_list_requires_source_or_target' as const;

// -- Shared schemas ---------------------------------------------------------

/**
 * The field name grammar: lowercase letters, digits, and underscores, starting with a
 * letter, at most 64 characters. A name carries no `.`, so a list cursor carries it
 * raw: `ListPageNaturalKind`'s `'name'` spells the same grammar, and the two change
 * together.
 */
export const CELL_FIELD_NAME_REGEX = /^[a-z][a-z0-9_]{0,63}$/;
export const CellFieldName = brand(pipe(string, regex(CELL_FIELD_NAME_REGEX)), 'CellFieldName');
export type CellFieldName = Infer<typeof CellFieldName>;

/** A field on the wire. `created_at` is when it was last set, not first. */
export const CellFieldJson = object({
	source_id: Uuid,
	name: CellFieldName,
	target_id: Uuid,
	created_at: Timestamp
});
export type CellFieldJson = Infer<typeof CellFieldJson>;

// -- cell_field_set ---------------------------------------------------------

/**
 * Input for `cell_field_set`. Setting a name again re-points it and resets its
 * `created_at`, even to the same target.
 */
export const CellFieldSetInput = object({
	source_id: meta(Uuid, { id_access: { kind: 'edit' }, description: 'Cell whose field to set.' }),
	name: meta(CellFieldName, {
		description: 'Field name. snake_case identifier; max 64 chars.'
	}),
	target_id: meta(Uuid, { id_access: { kind: 'view' }, description: 'Cell the field points at.' }),
	acting: ActingActor
});
export type CellFieldSetInput = Infer<typeof CellFieldSetInput>;

export const CellFieldSetOutput = object({ field: CellFieldJson });
export type CellFieldSetOutput = Infer<typeof CellFieldSetOutput>;

// -- cell_field_remove ------------------------------------------------------

/**
 * Input for `cell_field_remove`. A name the source has no field of answers
 * `removed: false`, not an error.
 */
export const CellFieldRemoveInput = object({
	source_id: meta(Uuid, {
		id_access: { kind: 'edit' },
		description: 'Cell whose field to remove.'
	}),
	name: meta(CellFieldName, { description: 'Field name to remove.' }),
	acting: ActingActor
});
export type CellFieldRemoveInput = Infer<typeof CellFieldRemoveInput>;

export const CellFieldRemoveOutput = object({
	ok: literal(true),
	removed: boolean
});
export type CellFieldRemoveOutput = Infer<typeof CellFieldRemoveOutput>;

// -- cell_field_list --------------------------------------------------------

/**
 * The forward `cell_field_list` cursor grammar (`db/list_page.ts`): a source's
 * fields in `name` order, bytewise, `v1.field_na.<name>`. Twin of the Rust
 * `CELL_FIELD_LIST_FORWARD_CURSOR_GRAMMAR`.
 */
export const CELL_FIELD_LIST_FORWARD_CURSOR_GRAMMAR: ListPageCursorGrammar = {
	tags: ['field_na'],
	id_kind: null,
	natural_kind: 'name'
};

/**
 * The reverse `cell_field_list` cursor grammar: the fields pointing at a
 * target, oldest first — the field's `created_at` (which a re-point resets),
 * then its source's id, then its name —
 * `v1.field_ca.<micros>.<source_id>.<name>`, since a field has no id of its
 * own. Twin of the Rust `CELL_FIELD_LIST_REVERSE_CURSOR_GRAMMAR`.
 */
export const CELL_FIELD_LIST_REVERSE_CURSOR_GRAMMAR: ListPageCursorGrammar = {
	tags: ['field_ca'],
	id_kind: 'uuid',
	natural_kind: 'name'
};

/**
 * A `cell_field_list` cursor on the wire, either direction's, refused at
 * params validation when malformed. The handler refuses one of the other
 * direction than the request's.
 */
export const CellFieldListCursor = list_page_cursor_schema([
	CELL_FIELD_LIST_FORWARD_CURSOR_GRAMMAR,
	CELL_FIELD_LIST_REVERSE_CURSOR_GRAMMAR
]);
export type CellFieldListCursor = Infer<typeof CellFieldListCursor>;

/**
 * Input for `cell_field_list`. Give exactly one of `source_id` (its fields, in `name`
 * order, compared bytewise) and `target_id` (the fields pointing at it, oldest first).
 * Both or neither is `invalid_params`
 * (`ERROR_CELL_FIELD_LIST_REQUIRES_SOURCE_OR_TARGET`), and a cell the caller can't view
 * is a 404.
 *
 * A keyset page (`db/list_page.ts`) holds up to `limit` fields (default
 * `CELL_RELATION_LIST_LIMIT_DEFAULT`) whose other end the caller can view. A hidden one
 * is neither listed nor counted. A cursor that is malformed or of the other direction
 * is refused (`cursor_invalid`), and so is a `limit` past `CELL_LIST_LIMIT_MAX` beside
 * `with_cells` (`ERROR_CELL_RELATION_LIST_WITH_CELLS_LIMIT`).
 */
export const CellFieldListInput = meta(
	object({
		source_id: meta(optional(Uuid), {
			id_access: { kind: 'view' },
			description: 'List forward fields whose source is this cell.'
		}),
		target_id: meta(optional(Uuid), {
			id_access: { kind: 'view' },
			description: 'List reverse upfields whose target is this cell.'
		}),
		limit: CellRelationListLimit,
		with_cells: CellRelationListWithCells,
		// `acting` ahead of `cursor`: the first issue names the reason, and the
		// Rust twin decodes `acting` before it reads the cursor
		acting: ActingActor,
		cursor: meta(optional(nullable(CellFieldListCursor)), {
			description:
				"The previous page's `next_cursor`, in the same direction; absent or null for the first page.",
			invalid_reason: ERROR_CURSOR_INVALID
		})
	}),
	{ empty_input_handler_guarded: true }
);
export type CellFieldListInput = Infer<typeof CellFieldListInput>;

/**
 * Output for `cell_field_list`: a keyset page of fields. `cells`, set when the input
 * asked `with_cells`, holds each distinct far end once (the target forward, the source
 * reverse), in the order the fields first name it, as the caller may see it. One deleted
 * or hidden since the fields were read is missing from it.
 */
export const CellFieldListOutput = object({
	items: array(CellFieldJson),
	next_cursor: nullable(CellFieldListCursor),
	cells: optional(array(CellJson))
});
export type CellFieldListOutput = Infer<typeof CellFieldListOutput>;

// -- Action specs -----------------------------------------------------------

export const cell_field_set_action_spec = {
	method: 'cell_field_set',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: true,
	input: CellFieldSetInput,
	output: CellFieldSetOutput,
	async: true,
	description:
		'Set a named relation `(source.name) → target`. UPSERT on `(source_id, name)`: re-pointing replaces in place. Caller must be able to edit `source` and view `target`.',
	rate_limit: 'mutation'
} satisfies RequestResponseActionSpec;

export const cell_field_remove_action_spec = {
	method: 'cell_field_remove',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: true,
	input: CellFieldRemoveInput,
	output: CellFieldRemoveOutput,
	async: true,
	description:
		'Remove a named field from a cell; the target cell is untouched. Idempotent: `removed: false` when no row matched. The caller must be able to edit `source`.',
	rate_limit: 'mutation'
} satisfies RequestResponseActionSpec;

export const cell_field_list_action_spec = {
	method: 'cell_field_list',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'optional', actor: 'optional' },
	side_effects: false,
	input: CellFieldListInput,
	output: CellFieldListOutput,
	async: true,
	rate_limit: 'ip',
	description:
		"List forward fields (pass `source_id`) or reverse upfields (pass `target_id`), a keyset page (`cursor`, `next_cursor`); `with_cells` adds each far end's cell once. Forward listing filters targets to those the caller may view (strict target-visibility). Reverse listing has 2-layer authz: gate on view of the target first (404 otherwise), then filter rows by view of each source. Per-IP rate-limited — symmetric with `cell_get` to bound public-surface id-walking."
} satisfies RequestResponseActionSpec;

/** All cell_field action specs — composed into `all_cell_action_specs`. */
export const all_cell_field_action_specs = [
	cell_field_set_action_spec,
	cell_field_remove_action_spec,
	cell_field_list_action_spec
] as const;
