/**
 * Specs of the three cell-field verbs (`set` / `remove` / `find`).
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
import { CellRelationFindLimit, CellRelationFindWithCells } from './cell_relation_find_limit.ts';
import type { RequestResponseActionSpec } from '../actions/action_spec.ts';
import { ERROR_CURSOR_INVALID } from '../http/error_schemas.ts';
import { find_page_cursor_schema, type FindPageCursorGrammar } from '../db/find_page.ts';
import { CellJson, CellRevision } from './cell_json_schema.ts';

// -- Error reasons ----------------------------------------------------------

/** Error reason — `cell_field_find` got neither or both of `source_id` and `target_id`. */
export const ERROR_CELL_FIELD_FIND_REQUIRES_SOURCE_OR_TARGET =
	'cell_field_find_requires_source_or_target' as const;

// -- Shared schemas ---------------------------------------------------------

/**
 * The field name grammar: lowercase letters, digits, and underscores, starting with a
 * letter, at most 64 characters. A name carries no `.`, so a find cursor carries it
 * raw: `FindPageNaturalKind`'s `'name'` spells the same grammar, and the two change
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
	expected_revision: meta(optional(CellRevision), {
		description:
			"The source's `revision` as the caller last read it. The write is refused `cell_revision_conflict` when the source is at another. Omit to write at any revision."
	}),
	acting: ActingActor
});
export type CellFieldSetInput = Infer<typeof CellFieldSetInput>;

export const CellFieldSetOutput = object({
	field: CellFieldJson,
	revision: meta(CellRevision, {
		description: "The source's `revision` after this write."
	})
});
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
	expected_revision: meta(optional(CellRevision), {
		description:
			"The source's `revision` as the caller last read it. The write is refused `cell_revision_conflict` when the source is at another, even with nothing to remove. Omit to write at any revision."
	}),
	acting: ActingActor
});
export type CellFieldRemoveInput = Infer<typeof CellFieldRemoveInput>;

export const CellFieldRemoveOutput = object({
	ok: literal(true),
	removed: boolean,
	revision: meta(CellRevision, {
		description: "The source's `revision` after this call, unmoved when nothing was removed."
	})
});
export type CellFieldRemoveOutput = Infer<typeof CellFieldRemoveOutput>;

// -- cell_field_find --------------------------------------------------------

/**
 * The forward `cell_field_find` cursor grammar (`db/find_page.ts`): a source's
 * fields in `name` order, bytewise, `v1.field_na.<name>`. Twin of the Rust
 * `CELL_FIELD_FIND_FORWARD_CURSOR_GRAMMAR`.
 */
export const CELL_FIELD_FIND_FORWARD_CURSOR_GRAMMAR: FindPageCursorGrammar = {
	tags: ['field_na'],
	id_kind: null,
	natural_kind: 'name'
};

/**
 * The reverse `cell_field_find` cursor grammar: the fields pointing at a
 * target, oldest first — the field's `created_at` (which a re-point resets),
 * then its source's id, then its name —
 * `v1.field_ca.<micros>.<source_id>.<name>`, since a field has no id of its
 * own. Twin of the Rust `CELL_FIELD_FIND_REVERSE_CURSOR_GRAMMAR`.
 */
export const CELL_FIELD_FIND_REVERSE_CURSOR_GRAMMAR: FindPageCursorGrammar = {
	tags: ['field_ca'],
	id_kind: 'uuid',
	natural_kind: 'name'
};

/**
 * A `cell_field_find` cursor on the wire, either direction's, refused at
 * params validation when malformed. The handler refuses one of the other
 * direction than the request's.
 */
export const CellFieldFindCursor = find_page_cursor_schema([
	CELL_FIELD_FIND_FORWARD_CURSOR_GRAMMAR,
	CELL_FIELD_FIND_REVERSE_CURSOR_GRAMMAR
]);
export type CellFieldFindCursor = Infer<typeof CellFieldFindCursor>;

/**
 * Input for `cell_field_find`. Give exactly one of `source_id` (its fields, in `name`
 * order, compared bytewise) and `target_id` (the fields pointing at it, oldest first).
 * Both or neither is `invalid_params`
 * (`ERROR_CELL_FIELD_FIND_REQUIRES_SOURCE_OR_TARGET`), and a cell the caller can't view
 * is a 404.
 *
 * A keyset page (`db/find_page.ts`) holds up to `limit` fields (default
 * `CELL_RELATION_FIND_LIMIT_DEFAULT`) whose other end the caller can view. A hidden one
 * is neither listed nor counted. A cursor that is malformed or of the other direction
 * is refused (`cursor_invalid`), and so is a `limit` past `CELL_FIND_LIMIT_MAX` beside
 * `with_cells` (`ERROR_CELL_RELATION_FIND_WITH_CELLS_LIMIT`).
 */
export const CellFieldFindInput = meta(
	object({
		source_id: meta(optional(Uuid), {
			id_access: { kind: 'view' },
			description: 'List forward fields whose source is this cell.'
		}),
		target_id: meta(optional(Uuid), {
			id_access: { kind: 'view' },
			description: 'List reverse upfields whose target is this cell.'
		}),
		limit: CellRelationFindLimit,
		with_cells: CellRelationFindWithCells,
		// `acting` ahead of `cursor`: the first issue names the reason, and the
		// Rust twin decodes `acting` before it reads the cursor
		acting: ActingActor,
		cursor: meta(optional(nullable(CellFieldFindCursor)), {
			description:
				"The previous page's `next_cursor`, in the same direction; absent or null for the first page.",
			invalid_reason: ERROR_CURSOR_INVALID
		})
	}),
	{ empty_input_handler_guarded: true }
);
export type CellFieldFindInput = Infer<typeof CellFieldFindInput>;

/**
 * Output for `cell_field_find`: a keyset page of fields. `cells`, set when the input
 * asked `with_cells`, holds each distinct far end once (the target forward, the source
 * reverse), in the order the fields first name it, as the caller may see it. One deleted
 * or hidden since the fields were read is missing from it. The page of fields ends where
 * their cells' `data` reaches `CELL_FIND_DATA_BYTES_MAX`.
 */
export const CellFieldFindOutput = object({
	rows: array(CellFieldJson),
	next_cursor: nullable(CellFieldFindCursor),
	cells: optional(array(CellJson))
});
export type CellFieldFindOutput = Infer<typeof CellFieldFindOutput>;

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
		"Set a named relation `(source.name) → target`. UPSERT on `(source_id, name)`: re-pointing replaces in place. Caller must be able to edit `source` and view `target`. Moves the source's `revision`, `updated_at` and `updated_by`.",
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
		"Remove a named field from a cell; the target cell is untouched. Idempotent: `removed: false` when no row matched. The caller must be able to edit `source`. Removing a field moves the source's `revision`, `updated_at` and `updated_by`; removing nothing moves none of them.",
	rate_limit: 'mutation'
} satisfies RequestResponseActionSpec;

export const cell_field_find_action_spec = {
	method: 'cell_field_find',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'optional', actor: 'optional' },
	side_effects: false,
	input: CellFieldFindInput,
	output: CellFieldFindOutput,
	async: true,
	rate_limit: 'ip',
	description:
		"List forward fields (pass `source_id`) or reverse upfields (pass `target_id`), a keyset page (`cursor`, `next_cursor`); `with_cells` adds each far end's cell once. Forward listing filters targets to those the caller may view (strict target-visibility). Reverse listing has 2-layer authz: gate on view of the target first (404 otherwise), then filter rows by view of each source. Per-IP rate-limited — symmetric with `cell_get` to bound public-surface id-walking."
} satisfies RequestResponseActionSpec;

/** All cell_field action specs — composed into `all_cell_action_specs`. */
export const all_cell_field_action_specs = [
	cell_field_set_action_spec,
	cell_field_remove_action_spec,
	cell_field_find_action_spec
] as const;
