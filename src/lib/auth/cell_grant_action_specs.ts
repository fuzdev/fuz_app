/**
 * Specs of the three cell-grant verbs (`create` / `revoke` / `list`).
 *
 * Grants are a cell's own access list: each admits a principal, an actor or a role at
 * an optional scope, at a level on that one cell. The owner is implicit in
 * `cell.created_by` and never a grant's principal.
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

/**
 * Error reason — `cell_grant_revoke` revoked nothing. It covers a grant the caller may
 * not revoke as well as a missing one.
 */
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

/**
 * Grant level — view-only or view-plus-edit. On a cell with no owner, an `editor`
 * grant gives view alone.
 */
export const CellGrantLevel = literals(['viewer', 'editor']);
export type CellGrantLevel = Infer<typeof CellGrantLevel>;

/**
 * Who a grant admits. An actor is named by id, which a picker finds with
 * `actor_search`. A role also has to be registered, which the handler checks
 * (`ERROR_CELL_GRANT_UNKNOWN_ROLE`).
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
 * A grant on the wire. Exactly one of `actor_id` and `role` is set, and `scope_id` only
 * beside a `role`. `granted_by` is who last wrote it, and `created_at` is when it was
 * first made.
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
 * Input for `cell_grant_revoke`. `grant_id` declares `manage` of the grant's cell, and
 * two others are admitted: the actor an actor-shaped grant names, and the steward of a
 * scoped role grant's scope, where the consumer mounts a `CellGrantRevokeAuthorize`.
 */
export const CellGrantRevokeInput = object({
	grant_id: meta(Uuid, { id_access: { kind: 'manage' }, description: 'Grant to revoke.' }),
	acting: ActingActor
});
export type CellGrantRevokeInput = Infer<typeof CellGrantRevokeInput>;

/**
 * Output for `cell_grant_revoke`. `still_admitted` is whether the caller can view the
 * cell after the revoke, by any path, a public cell's included. Always `true` for a
 * manager's revoke.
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
