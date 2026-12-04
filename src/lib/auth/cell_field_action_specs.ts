/**
 * Cell-field RPC specs — declarative contract for the three named-relation
 * verbs (`set` / `delete` / `list`).
 *
 * `(source_id, name) → target_id` edges modeled after JSON object
 * key/value pairs. One target per `(source_id, name)` pair: re-setting a
 * name overwrites the prior target. `cell_field_list` is bidirectional:
 * pass `source_id` for forward fields, `target_id` for reverse upfields
 * (the latter has 2-layer authz — see handler).
 *
 * @module
 */

import { meta } from '@fuzdev/fuz_schema/meta.ts';
import {
	array,
	boolean,
	brand,
	literal,
	object,
	optional,
	pipe,
	regex,
	string,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';

import { ActingActor, Timestamp, Uuid } from '../primitive_schemas.ts';
import type {} from '../id_access.ts';
import { CellRelationListLimit } from './cell_relation_list_limit.ts';
import { CellProposalJson } from './cell_proposal_schema.ts';
import type { RequestResponseActionSpec } from '../actions/action_spec.ts';

// -- Error reasons ----------------------------------------------------------

/** Error reason — `cell_field_list` got neither or both of `source_id` and `target_id`. */
export const ERROR_CELL_FIELD_LIST_REQUIRES_SOURCE_OR_TARGET =
	'cell_field_list_requires_source_or_target' as const;

// -- Shared schemas ---------------------------------------------------------

/**
 * Field name grammar — fuz snake_case identifier convention. Anchored
 * `^[a-z][a-z0-9_]{0,63}$`: leading letter, alphanumeric + underscore
 * trailing, 64-char cap. No reserved names yet.
 */
export const CELL_FIELD_NAME_REGEX = /^[a-z][a-z0-9_]{0,63}$/;
export const CellFieldName = brand(pipe(string, regex(CELL_FIELD_NAME_REGEX)), 'CellFieldName');
export type CellFieldName = Infer<typeof CellFieldName>;

/** Wire-format for a `cell_field` row. ISO `created_at`, branded UUIDs. */
export const FieldJson = object({
	source_id: Uuid,
	name: CellFieldName,
	target_id: Uuid,
	created_at: Timestamp
});
export type FieldJson = Infer<typeof FieldJson>;

// -- cell_field_set ---------------------------------------------------------

/**
 * Input for `cell_field_set`. UPSERT on `(source_id, name)` — re-issuing
 * the same input updates `target_id` and bumps `created_at`.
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

/**
 * Output for `cell_field_set` — `field` when the write applied, `proposal`
 * when it was staged for review instead (the source is an admitted
 * contribution the writer may not change unreviewed).
 */
export const CellFieldSetOutput = object({
	field: meta(optional(FieldJson), { description: 'The field as written; absent when staged.' }),
	proposal: meta(optional(CellProposalJson), {
		description: 'The open proposal the write was staged in; absent when applied.'
	})
});
export type CellFieldSetOutput = Infer<typeof CellFieldSetOutput>;

// -- cell_field_delete ------------------------------------------------------

/**
 * Input for `cell_field_delete`. Idempotent: a successful response is
 * returned even when no row matched.
 */
export const CellFieldDeleteInput = object({
	source_id: meta(Uuid, {
		id_access: { kind: 'edit' },
		description: 'Cell whose field to delete.'
	}),
	name: meta(CellFieldName, { description: 'Field name to delete.' }),
	acting: ActingActor
});
export type CellFieldDeleteInput = Infer<typeof CellFieldDeleteInput>;

/**
 * Output for `cell_field_delete` — `deleted: false` and `proposal` when the
 * write was staged for review instead of applied.
 */
export const CellFieldDeleteOutput = object({
	ok: literal(true),
	deleted: boolean,
	proposal: meta(optional(CellProposalJson), {
		description: 'The open proposal the delete was staged in; absent when applied.'
	})
});
export type CellFieldDeleteOutput = Infer<typeof CellFieldDeleteOutput>;

// -- cell_field_list --------------------------------------------------------

/**
 * Input for `cell_field_list`. Pass `source_id` for forward fields or
 * `target_id` for reverse upfields — exactly one; both or neither is
 * `invalid_params` with `ERROR_CELL_FIELD_LIST_REQUIRES_SOURCE_OR_TARGET`,
 * from the handler (the schema leaves both optional). Reverse listing has 2-layer authz (target view-check
 * gates the call; per-source view-check filters the rows).
 *
 * Either direction returns a page of up to `limit` fields (default
 * `CELL_RELATION_LIST_LIMIT_DEFAULT`) whose other end the caller can view —
 * the view check runs before the limit. Forward listing pages on via
 * `name_after` (return rows whose `name > name_after` lex); the reverse
 * listing has no cursor, oldest field first.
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
		name_after: meta(optional(CellFieldName), {
			description:
				'Cursor for forward pagination — return rows whose name > this lex. Forward only.'
		}),
		limit: CellRelationListLimit,
		acting: ActingActor
	}),
	{ empty_input_handler_guarded: true }
);
export type CellFieldListInput = Infer<typeof CellFieldListInput>;

export const CellFieldListOutput = object({
	fields: array(FieldJson)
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
		'Set a named relation `(source.name) → target`. UPSERT on `(source_id, name)`: re-pointing replaces in place. Caller must be able to edit `source` and view `target`; both gate via `can_edit_cell` / `can_view_cell`.',
	rate_limit: 'mutation'
} satisfies RequestResponseActionSpec;

export const cell_field_delete_action_spec = {
	method: 'cell_field_delete',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: true,
	input: CellFieldDeleteInput,
	output: CellFieldDeleteOutput,
	async: true,
	description:
		'Delete a named relation. Idempotent — `deleted: false` when no row matched. Caller must be able to edit `source`.',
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
		'List forward fields (pass `source_id`) or reverse upfields (pass `target_id`). Forward listing filters targets to those the caller may view (strict target-visibility). Reverse listing has 2-layer authz: gate on `can_view_cell(target)` first (404 otherwise), then filter rows by per-source `can_view_cell`. Per-IP rate-limited — symmetric with `cell_get` to bound public-surface id-walking.'
} satisfies RequestResponseActionSpec;

/** All cell_field action specs — composed into `all_cell_action_specs`. */
export const all_cell_field_action_specs = [
	cell_field_set_action_spec,
	cell_field_delete_action_spec,
	cell_field_list_action_spec
] as const;
