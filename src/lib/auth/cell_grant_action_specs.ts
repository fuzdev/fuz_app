/**
 * Cell-grant ACL RPC specs — declarative contract for the three
 * `cell_grant_*` verbs (`create`, `revoke`, `list`).
 *
 * The grant primitive is a resource-side ACL: each row admits a
 * principal (actor or role+scope) at a level (viewer / editor) on a
 * single cell. Owner is implicit on `cell.created_by` and never appears
 * in the grant list.
 *
 * Principal is `{actor_id}` or `{role, scope_id?}` — no name resolver on
 * this verb. Callers pick an actor by id via `actor_search` (debounced
 * prefix search) and submit the resolved id directly.
 *
 * @module
 */

import { meta } from '@fuzdev/fuz_schema/meta.ts';
import {
	boolean,
	integer,
	literal,
	max_value,
	min_value,
	nullable,
	number,
	object,
	literals,
	optional,
	pipe,
	tagged_union,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';

import { ActingActor, Timestamp, Uuid } from '../primitive_schemas.ts';
import type {} from '../id_access.ts';
import { RoleName } from './role_schema.ts';
import type { RequestResponseActionSpec } from '../actions/action_spec.ts';
import { ERROR_CURSOR_INVALID } from '../http/error_schemas.ts';
import {
	list_page_cursor_schema,
	list_page_output,
	type ListPageCursorGrammar
} from '../db/list_page.ts';

// -- Error reasons ----------------------------------------------------------

/** Error reason — grant id did not resolve, or caller may not see it. */
export const ERROR_CELL_GRANT_NOT_FOUND = 'cell_grant_not_found' as const;

/**
 * Error reason — `cell_grant_create` principal resolves to the cell's
 * owner. Owner access is implicit (`cell.created_by`); a self-grant
 * row would shadow it without changing access and create a confusing
 * self-leave path.
 */
export const ERROR_CELL_GRANT_PRINCIPAL_IS_OWNER = 'cell_grant_principal_is_owner' as const;

/**
 * Error reason — role-shaped principal references a role string not
 * registered in the role registry. Would produce a dead grant row that
 * no role_grant could match.
 */
export const ERROR_CELL_GRANT_UNKNOWN_ROLE = 'cell_grant_unknown_role' as const;

/**
 * Error reason — the mounted `CellGrantCreateAuthorize` refused a manager's
 * `cell_grant_create`. A **403** `forbidden`, answered only to a caller who
 * manages the cell (everyone else gets the 404 mask before the hook runs).
 * Twin of the Rust `ERROR_CELL_GRANT_NOT_AUTHORIZED`.
 */
export const ERROR_CELL_GRANT_NOT_AUTHORIZED = 'cell_grant_not_authorized' as const;

// -- Shared schemas ---------------------------------------------------------

/** Grant level — view-only or view-plus-edit. */
export const CellGrantLevel = literals(['viewer', 'editor']);
export type CellGrantLevel = Infer<typeof CellGrantLevel>;

/**
 * Wire-input principal. Discriminated by `kind`. Actor-shaped principals
 * carry a resolved `actor_id` — the picker UI runs `actor_search` to
 * convert a typed name to an id before this verb is called. A role-shaped
 * principal's `role` is a `RoleName`, so a string off the name grammar is
 * refused as `invalid_params` before the handler's role-registry check.
 */
export const CellGrantPrincipalInput = tagged_union('kind', [
	object({
		kind: literal('actor'),
		actor_id: meta(Uuid, { id_access: { kind: 'target' } })
	}),
	object({
		kind: literal('role'),
		role: RoleName,
		scope_id: meta(optional(nullable(Uuid)), {
			id_access: { kind: 'target' },
			description: '`null` / omitted = any-scope grant (admits any matching-role role_grant).'
		})
	})
]);
export type CellGrantPrincipalInput = Infer<typeof CellGrantPrincipalInput>;

/**
 * Wire-format for a cell_grant row. Mirrors `CellJson`'s shape — ISO-string
 * `created_at`, branded UUIDs, principal columns surfaced as-is. Caller
 * inspects `actor_id` xor `role` to render the right principal label.
 */
export const CellGrantJson = object({
	id: Uuid,
	cell_id: Uuid,
	level: CellGrantLevel,
	actor_id: nullable(Uuid),
	role: nullable(RoleName),
	scope_id: nullable(Uuid),
	granted_by: nullable(Uuid),
	created_at: Timestamp
});
export type CellGrantJson = Infer<typeof CellGrantJson>;

// -- cell_grant_create ------------------------------------------------------

/**
 * Input for `cell_grant_create`. Idempotent on the unique index —
 * re-granting the same `(cell_id, principal)` pair updates `level` +
 * `granted_by` rather than producing a duplicate row.
 */
export const CellGrantCreateInput = object({
	cell_id: meta(Uuid, { id_access: { kind: 'manage' }, description: 'Cell to grant access on.' }),
	level: meta(CellGrantLevel, { description: 'Grant level: `viewer` or `editor`.' }),
	principal: meta(CellGrantPrincipalInput, {
		description: 'Subject of the grant. Discriminated by `kind`.'
	}),
	acting: ActingActor
});
export type CellGrantCreateInput = Infer<typeof CellGrantCreateInput>;

export const CellGrantCreateOutput = object({ grant: CellGrantJson });
export type CellGrantCreateOutput = Infer<typeof CellGrantCreateOutput>;

// -- cell_grant_revoke ------------------------------------------------------

/**
 * Input for `cell_grant_revoke`. `grant_id` declares `manage`: manage of the
 * grant's cell, or the grant's own holder.
 */
export const CellGrantRevokeInput = object({
	grant_id: meta(Uuid, { id_access: { kind: 'manage' }, description: 'Grant to revoke.' }),
	acting: ActingActor
});
export type CellGrantRevokeInput = Infer<typeof CellGrantRevokeInput>;

/**
 * Output for `cell_grant_revoke`. `still_admitted` is `true` when the
 * caller retains some admit path on the cell after the revoke (other
 * grant, ownership, admin). Always `true` for a manager's revoke; a
 * self-revoker or a scope steward may hold no other path.
 */
export const CellGrantRevokeOutput = object({
	ok: literal(true),
	still_admitted: boolean
});
export type CellGrantRevokeOutput = Infer<typeof CellGrantRevokeOutput>;

// -- cell_grant_list --------------------------------------------------------

/** Cap on a `cell_grant_list` page. */
export const CELL_GRANT_LIST_LIMIT_MAX = 200;

/** The page size a `cell_grant_list` that omits `limit` gets. */
export const CELL_GRANT_LIST_LIMIT_DEFAULT = 50;

/**
 * The `cell_grant_list` cursor grammar (`db/list_page.ts`): a cell's grants
 * oldest first, `v1.grant_ca.<micros>.<grant_id>`. Twin of the Rust
 * `CELL_GRANT_LIST_CURSOR_GRAMMAR`.
 */
export const CELL_GRANT_LIST_CURSOR_GRAMMAR: ListPageCursorGrammar = {
	tags: ['grant_ca'],
	id_kind: 'uuid'
};

/** A `cell_grant_list` cursor on the wire, refused at params validation when malformed. */
export const CellGrantListCursor = list_page_cursor_schema(CELL_GRANT_LIST_CURSOR_GRAMMAR);
export type CellGrantListCursor = Infer<typeof CellGrantListCursor>;

/**
 * Input for `cell_grant_list`: a keyset page (`db/list_page.ts`) of a cell's
 * grants, oldest first. A re-grant to the same principal updates its row in
 * place and keeps its place.
 */
export const CellGrantListInput = object({
	cell_id: meta(Uuid, { id_access: { kind: 'manage' }, description: 'Cell whose grants to list.' }),
	limit: meta(optional(pipe(number, integer, min_value(1), max_value(CELL_GRANT_LIST_LIMIT_MAX))), {
		description: `The most grants a page holds: default ${CELL_GRANT_LIST_LIMIT_DEFAULT}, max ${CELL_GRANT_LIST_LIMIT_MAX}.`
	}),
	// `acting` ahead of `cursor`: the first issue names the reason, and the
	// Rust twin decodes `acting` before it reads the cursor
	acting: ActingActor,
	cursor: meta(optional(nullable(CellGrantListCursor)), {
		description: "The previous page's `next_cursor`; absent or null for the first page.",
		invalid_reason: ERROR_CURSOR_INVALID
	})
});
export type CellGrantListInput = Infer<typeof CellGrantListInput>;

/** Output for `cell_grant_list`: a keyset page of grants (`list_page_output`). */
export const CellGrantListOutput = list_page_output(CellGrantJson, CellGrantListCursor);
export type CellGrantListOutput = Infer<typeof CellGrantListOutput>;

// -- Action specs -----------------------------------------------------------

export const cell_grant_create_action_spec = {
	method: 'cell_grant_create',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: true,
	input: CellGrantCreateInput,
	output: CellGrantCreateOutput,
	async: true,
	description:
		'Grant view or edit access on a cell. Manage-tier only (admin / owner) — editor-grant holders cannot manage grants. Idempotent on `(cell_id, principal)`. Owner-as-principal rejected, and an actor that is missing or deleted is `not_found`. Actor-shaped principals carry a pre-resolved `actor_id` (callers pick via `actor_search`); no name resolver on this verb.',
	rate_limit: 'mutation'
} satisfies RequestResponseActionSpec;

export const cell_grant_revoke_action_spec = {
	method: 'cell_grant_revoke',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: true,
	input: CellGrantRevokeInput,
	output: CellGrantRevokeOutput,
	async: true,
	description:
		'Revoke a grant. Manage-tier only (admin / owner), plus self for actor-shaped grants ("leave shared cell"), plus the steward of a scoped role-shaped grant\'s scope when the consumer mounts a revoke authorizer. Returns `still_admitted` so the UI can tell the recipient whether other admit paths remain.',
	rate_limit: 'mutation'
} satisfies RequestResponseActionSpec;

export const cell_grant_list_action_spec = {
	method: 'cell_grant_list',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: false,
	input: CellGrantListInput,
	output: CellGrantListOutput,
	async: true,
	description:
		"List grants on a cell, a keyset page (`cursor`, `next_cursor`), oldest first. Manage-tier only (admin / owner); viewers and editors get IDOR-mask 404 (the share list is the manager's to curate)."
} satisfies RequestResponseActionSpec;

/** All cell_grant action specs — composed into `all_cell_action_specs`. */
export const all_cell_grant_action_specs = [
	cell_grant_create_action_spec,
	cell_grant_revoke_action_spec,
	cell_grant_list_action_spec
] as const;
