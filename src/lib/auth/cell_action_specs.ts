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
	loose_object,
	max_length,
	max_value,
	min_value,
	nullable,
	number,
	object,
	one_of,
	optional,
	pipe,
	record,
	safe_integer,
	with_default_fn,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';

import {
	ActingActor,
	bounded_string,
	FactHashSchema,
	Timestamp,
	Uuid
} from '../primitive_schemas.ts';
import type {} from '../id_access.ts';
import type { RequestResponseActionSpec } from '../actions/action_spec.ts';
import {
	all_cell_grant_action_specs,
	cell_grant_create_action_spec,
	cell_grant_revoke_action_spec,
	cell_grant_list_action_spec,
	GrantJson
} from './cell_grant_action_specs.ts';
import {
	all_cell_field_action_specs,
	cell_field_set_action_spec,
	cell_field_delete_action_spec,
	cell_field_list_action_spec,
	FieldJson
} from './cell_field_action_specs.ts';
import {
	all_cell_item_action_specs,
	cell_item_insert_action_spec,
	cell_item_move_action_spec,
	cell_item_delete_action_spec,
	cell_item_list_action_spec,
	ItemJson
} from './cell_item_action_specs.ts';
import {
	all_cell_audit_action_specs,
	cell_audit_list_action_spec
} from './cell_audit_action_specs.ts';
import { CellData } from './cell_data_schema.ts';

/**
 * Cell visibility — the coarse-grained access-control axis for a cell.
 * Sibling to `cell_grant` (the fine-grained allowlist of actor- /
 * role-shaped principals at `viewer` / `editor` levels). Together they
 * form the cell-layer access-control surface:
 *
 * - `cell.visibility = 'public'` admits everyone, including
 *   unauthenticated visitors. `cell_grant` rows still apply for edit-
 *   level admit; read is universal.
 * - `cell.visibility = 'private'` (default) restricts read to admin /
 *   owner (`created_by`) / `cell_grant`-admitted callers.
 *
 * Stored as a top-level PG enum column (`cell.visibility`) — NOT inside
 * `cell.data`, which is content metadata only. `can_view_cell` reads
 * the column directly.
 */
export const CellVisibility = one_of(['private', 'public']);
export type CellVisibility = Infer<typeof CellVisibility>;

// Re-exported so the codegen's `cell_specs.*` qualifier resolves them
// under the single cell-layer namespace. `cell_action_specs.ts` is the
// registry/aggregator module for the cell layer; the grant / field /
// item specs live in their own files for source-file separation but
// ride the same namespace.
export {
	cell_grant_create_action_spec,
	cell_grant_revoke_action_spec,
	cell_grant_list_action_spec
};
export { cell_field_set_action_spec, cell_field_delete_action_spec, cell_field_list_action_spec };
export {
	cell_item_insert_action_spec,
	cell_item_move_action_spec,
	cell_item_delete_action_spec,
	cell_item_list_action_spec
};
export { cell_audit_list_action_spec };

// -- Error reasons ----------------------------------------------------------

/** Error reason — cell id did not resolve, or caller can't view it. */
export const ERROR_CELL_NOT_FOUND = 'cell_not_found' as const;

/** Error reason — caller is not an admin and supplied a `path` write. */
export const ERROR_CELL_PATH_ADMIN_ONLY = 'cell_path_admin_only' as const;

/**
 * Error reason — a `path` write collided with an existing active cell's
 * path. `path` is globally unique on active rows (`idx_cell_path_unique`);
 * the create / update handlers translate the unique-index violation into
 * this `conflict` (409) reason rather than leaking a raw internal error.
 * Soft-deleted rows free their path (the index is partial on
 * `deleted_at IS NULL`), so reusing a deleted cell's path does not collide.
 */
export const ERROR_CELL_PATH_TAKEN = 'cell_path_taken' as const;

/**
 * Error reason — caller tried to write `cell.visibility` without the
 * manage tier (`can_manage_cell` = admin / owner). Editor-grant holders
 * may edit `data` but cannot flip a cell's visibility — that is a
 * manage-tier-only operation.
 */
export const ERROR_CELL_VISIBILITY_MANAGE_ONLY = 'cell_visibility_manage_only' as const;

/** Error reason — input shape for `cell_get` lacked both `id` and `path`. */
export const ERROR_CELL_GET_REQUIRES_ID_OR_PATH = 'cell_get_requires_id_or_path' as const;

/**
 * Error reason — a `kind` key was supplied inside `data`. `kind` is a
 * top-level column (`cell.kind`), not content metadata; accepting it inside
 * `data` would create two sources of truth. Rejected fail-loud at the
 * create / update / clone-patch boundary so the column stays canonical.
 */
export const ERROR_CELL_KIND_IN_DATA = 'cell_kind_in_data' as const;

/**
 * Error reason — `cell_create` was given an empty-string `kind`. `kind` is a
 * non-empty capability tag or absent (`null` = typeless cell); `""` (a tag
 * that tags nothing) is rejected fail-loud so `kind` stays a clean
 * `null | non-empty-string` (twin of the Rust `ERROR_CELL_KIND_EMPTY`).
 */
export const ERROR_CELL_KIND_EMPTY = 'cell_kind_empty' as const;

/**
 * Error reason — the parent-aware `CellCreateAuthorize` denied the create for a
 * **viewable** parent (or a root creation): "you see it, you can't contribute
 * here." A **403** `forbidden`, distinct from the create-path **404** mask used
 * when the parent itself isn't viewable (twin of the Rust
 * `ERROR_CELL_CREATE_FORBIDDEN`).
 */
export const ERROR_CELL_CREATE_FORBIDDEN = 'cell_create_forbidden' as const;

/**
 * Error reason — `cell_moderate` caller can view the contribution but lacks
 * moderation authority over its governing root (not admin / not the root's
 * manager). A **403** `forbidden`. The author can view their own pending
 * contribution, so they reach this gate — and are denied here, which is the
 * anti-self-approval guard (twin of the Rust `ERROR_CELL_MODERATE_FORBIDDEN`).
 */
export const ERROR_CELL_MODERATE_FORBIDDEN = 'cell_moderate_forbidden' as const;

/**
 * Error reason — a non-admin write's `data` introduces a fact ref the acting
 * actor does not hold. A **403** `forbidden`.
 *
 * A ref is new when the write's derived refs carry a hash its base doesn't —
 * nothing on `cell_create`, the cell's current refs on `cell_update`, the
 * source row's refs on each row `cell_clone` writes — and held when the acting
 * actor has put the fact's bytes (a `fact_holder` row). The answer reads holder
 * rows only, so it is the same for a fact that is stored and one that isn't.
 * The gate is `auth/cell_ref_admission.ts` (twin of the Rust
 * `ERROR_CELL_REF_NOT_HELD`).
 */
export const ERROR_CELL_REF_NOT_HELD = 'cell_ref_not_held' as const;

/**
 * Error reason — `cell_moderate` target has no governing root (`root_id` is
 * null): it's a root or an unparented cell, not a gated contribution, so there
 * is nothing to moderate. A **400** `invalid_params` (twin of the Rust
 * `ERROR_CELL_NOT_A_CONTRIBUTION`).
 */
export const ERROR_CELL_NOT_A_CONTRIBUTION = 'cell_not_a_contribution' as const;

/**
 * Error reason — `cell_moderate` names a transition the target's `moderation`
 * doesn't allow: an approval of a contribution that is not `'pending'`
 * (approved or rejected already, or never moderated), or a rejection of one
 * that is neither `'pending'` nor `'approved'` (rejected already, or never
 * moderated). A **400** `invalid_params`, answered to a caller holding
 * moderation authority over the governing root (the 404 mask and the 403 come
 * first). Without it an approval would force any reachable contribution public
 * (twin of the Rust `ERROR_CELL_NOT_PENDING`).
 */
export const ERROR_CELL_NOT_PENDING = 'cell_not_pending' as const;

/**
 * Error reason — a policy write (a `cell_create` carrying `policy`, or
 * `cell_policy_set`) targeted a cell with a parent. Only a root carries a
 * contribution policy. A **400** `invalid_params` (twin of the Rust
 * `ERROR_CELL_POLICY_ROOT_ONLY`).
 */
export const ERROR_CELL_POLICY_ROOT_ONLY = 'cell_policy_root_only' as const;

/**
 * Error reason — a non-null policy write found nothing to interpret it: no
 * `authorize_create` is mounted, or the mounted one has no `validate_policy`.
 * The policy is opaque to the spine, so the write is refused rather than
 * stored inert. A **400** `invalid_params` (twin of the Rust
 * `ERROR_CELL_POLICY_UNSUPPORTED`).
 */
export const ERROR_CELL_POLICY_UNSUPPORTED = 'cell_policy_unsupported' as const;

/**
 * Error reason — a `cell_policy_set` caller can view the root but can't manage
 * it (not admin, not the owner — an editor grant included). A **403**
 * `forbidden`; a caller who can't view the root gets the 404 mask first (twin
 * of the Rust `ERROR_CELL_POLICY_MANAGE_ONLY`).
 */
export const ERROR_CELL_POLICY_MANAGE_ONLY = 'cell_policy_manage_only' as const;

/**
 * Error reason — the conventional refusal a `CellCreateAuthorize.validate_policy`
 * throws for a policy it can't interpret. The spine never answers it itself
 * (twin of the Rust `ERROR_CELL_POLICY_INVALID`).
 */
export const ERROR_CELL_POLICY_INVALID = 'cell_policy_invalid' as const;

/**
 * Error reason — null-auth `cell_list` caller passed a `created_by`
 * filter. The filter is a soft account-id enumeration vector ("does
 * account X have any public cells?"), so we require an authenticated
 * caller to use it.
 */
export const ERROR_CELL_LIST_CREATED_BY_REQUIRES_AUTH =
	'cell_list_created_by_requires_auth' as const;

/**
 * Error reason — null-auth `cell_list` caller passed `shared_with: 'me'`.
 * The filter resolves to the caller's account + role_grants, which only
 * exist for an authenticated session.
 */
export const ERROR_CELL_LIST_SHARED_WITH_REQUIRES_AUTH =
	'cell_list_shared_with_requires_auth' as const;

// -- Shared schemas ---------------------------------------------------------

/**
 * A root's contribution policy — any JSON object. Opaque to the spine: the
 * consumer's create authorizer validates it (`CellCreateAuthorize.validate_policy`)
 * and interprets it (`CellCreateAuthorizeInput.root_policy`). Loose for that
 * reason — the keys are the consumer's. Twin of the Rust `CellPolicy`.
 */
export const CellPolicy = meta(loose_object({}), {
	description:
		"A root's contribution policy — a JSON object the mounted create authorizer validates and interprets; the spine stores it without reading it."
});
export type CellPolicy = Infer<typeof CellPolicy>;

/**
 * Wire form for `cell.path`.
 *
 * At the spec level we only enforce that the value is a non-empty string
 * with a sane upper bound — the cell layer is generic and doesn't impose
 * a path grammar. App-side curation (well-known names like `/map/main`,
 * `/site/events`) is admin-driven. The bound is in UTF-16 code units.
 */
export const CELL_PATH_LENGTH_MAX = 256;

/**
 * Branded so the type system distinguishes a validated path from any other
 * string. Construct by parsing it (`parse(CellPath, s)`) at external
 * boundaries; the RPC dispatcher does this automatically when the wire schema (`CellCreateInput`,
 * `CellGetInput`, `CellUpdateInput`, `CellListInput`) is parsed at the entry
 * point. Frontend callers handing a raw string to `api.cell_*` cast at the
 * callsite (`as CellPath`) — the runtime check still runs server-side.
 */
export const CellPath = brand(bounded_string({ min: 1, max: CELL_PATH_LENGTH_MAX }), 'CellPath');
export type CellPath = Infer<typeof CellPath>;

/**
 * Maximum length of a cell `kind` on the wire, in UTF-16 code units (what
 * `String.length` measures; enforced by `bounded_string`) — on `cell_create`,
 * and on the `cell_list` filter. The cell layer imposes no grammar on `kind`; the bound
 * is there because the tag is copied into every audit row the cell's
 * mutations write. The same bound a cell field name carries
 * (`CELL_FIELD_NAME_REGEX`), the cell layer's other machine-readable tag,
 * and the same value as the Rust spine's `CELL_KIND_LENGTH_MAX`.
 */
export const CELL_KIND_LENGTH_MAX = 64;

/**
 * Soft cap on the size of a `cell.list` request page. Larger pages chew
 * memory both server- and client-side; combined with the visibility
 * predicate's filter cost, 200 is a safe ceiling.
 */
export const CELL_LIST_LIMIT_MAX = 200;
export const CELL_LIST_LIMIT_DEFAULT = 50;

/**
 * Hard cap on bundled relation arrays in `cell_get` (per-relation
 * `LIMIT`). Beyond this the response sets `*_truncated: true` and the
 * client paginates via `cell_item_list({parent_id, position_after})` /
 * `cell_field_list({source_id, name_after})`.
 */
export const CELL_RELATIONS_BUNDLE_LIMIT = 500;

/**
 * A cell's `moderation` marker on the wire, when it has one: `'pending'`,
 * `'approved'`, or `'rejected'` — the markers the create authorizer's verdict
 * and `cell_moderate` write, and the only ones the read rules in
 * `db/cell_moderation.ts` name.
 */
export const CellModeration = one_of(['pending', 'approved', 'rejected']);
export type CellModeration = Infer<typeof CellModeration>;

/**
 * Wire form for a cell row. `data` is the typed-but-permissive `CellData`
 * shape (kind / label / summary typed-and-optional, additional fields
 * pass through). Per-kind shape validation is sub-API and handled by
 * the app's `validate_data` deps callback (see `auth/cell_actions.ts`).
 *
 * `visibility` is the access-control axis — a top-level column on the
 * row, not a field inside `data`. `cell_grant` and `visibility` are the
 * two ACL surfaces; both live as peers, not embedded in content.
 *
 * `path` is the global namespace axis (no tenant/hub scoping).
 *
 * Relations (`items`, `fields`) are NOT carried on the cell row — they
 * live in the `cell_item` / `cell_field` sibling tables. Bundled arrays
 * appear on `CellGetOutput`; other read verbs (`cell_list`) do not bundle.
 */
export const CellJson = object({
	id: Uuid,
	path: nullable(CellPath),
	data: CellData,
	kind: meta(nullable(bounded_string({ max: CELL_KIND_LENGTH_MAX })), {
		description:
			'Capability / identity tag — a write-once top-level column (peer to `visibility` / `path`), not a field inside `data`. `null` for a typeless cell. The discriminator a creation authorizer gates on; fixed at birth.'
	}),
	visibility: meta(CellVisibility, {
		description:
			"Access-control tag. `'public'` admits everyone (including unauthenticated visitors); `'private'` (default) admits admin / owner / `cell_grant`-admitted callers. Past admin and owner, either admits only while `moderation` is `null` or `'approved'`. Top-level column, not inside `data`."
	}),
	refs: nullable(array(FactHashSchema)),
	parent_id: meta(nullable(Uuid), {
		description:
			'Immediate container in the directory tree (the directory this cell lives in). `null` = a root (parentless). Set once at create, immutable in v1.'
	}),
	root_id: meta(nullable(Uuid), {
		description:
			'Governing root of the directory subtree, denormalized for flat-subtree queries (`root_id = parent.root_id ?? parent.id`). `null` for a root. Set once at create, immutable in v1.'
	}),
	moderation: meta(nullable(CellModeration), {
		description:
			"Approval-lifecycle marker for a gated contribution (`'pending'` / `'approved'` / `'rejected'`); `null` = unmoderated. A control field with a non-author writer — peer to `visibility`, never inside `data` (set by the create authorizer's verdict, transitioned only by `cell_moderate`)."
	}),
	policy: meta(nullable(CellPolicy), {
		description:
			"A root's contribution policy, read by the create authorizer for every contribution under it; `null` = the authorizer's floor governs, and always `null` on a cell with a parent. A manage-tier control field — set at the root's `cell_create`, changed only by `cell_policy_set`, never inside `data`."
	}),
	created_by: nullable(Uuid),
	updated_by: nullable(Uuid),
	created_at: Timestamp,
	updated_at: nullable(Timestamp),
	deleted_at: nullable(Timestamp),
	grant_count: meta(pipe(number, safe_integer, min_value(0)), {
		description:
			'Number of `cell_grant` rows naming this cell. Non-leaky scalar (no actor/role identity); surfaces "Shared with N" badges. Derived in SQL via a correlated subquery on `idx_cell_grant_cell`.'
	})
});
export type CellJson = Infer<typeof CellJson>;

// -- cell_create ------------------------------------------------------------

/**
 * Input for `cell_create`. `created_by` is NOT on the wire — the handler
 * stamps it from auth.actor.id. `path` is admin-only; non-admin callers
 * supplying `path` get `ERROR_CELL_PATH_ADMIN_ONLY` (forbidden).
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
			'Immediate container — the directory this cell is created in. Omit / null = a root (parentless). The handler resolves `root_id` from it and gates the create through the parent-aware authorizer; `root_id` / `moderation` are handler-derived, never wire input.'
	}),
	policy: meta(optional(nullable(CellPolicy)), {
		description:
			"The new root's contribution policy. Root-only (beside a `parent_id` it is refused `ERROR_CELL_POLICY_ROOT_ONLY`), and the mounted create authorizer must accept it (`ERROR_CELL_POLICY_UNSUPPORTED` when none can). Omit / null = no policy."
	}),
	acting: ActingActor
});
export type CellCreateInput = Infer<typeof CellCreateInput>;

export const CellCreateOutput = object({ cell: CellJson });
export type CellCreateOutput = Infer<typeof CellCreateOutput>;

// -- cell_get ---------------------------------------------------------------

/**
 * Input for `cell_get`. Pass `id` OR `path` (exactly one expected; both
 * accepted, `id` takes precedence). Neither is `invalid_params` with
 * `ERROR_CELL_GET_REQUIRES_ID_OR_PATH`, from the handler (the schema leaves
 * both optional). The handler responds with 404 when no
 * row matches OR when `can_view_cell` rejects the caller — same code so
 * private-cell existence doesn't leak.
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
 * Output for `cell_get`. Bundles relation arrays (`fields` + `items`)
 * server-side via JOINs so the common "show this cell with its
 * children" flow needs one round-trip. Targets are filtered to those the
 * caller may view (strict target-visibility); `*_truncated` reports the
 * relation's size before that filter, so it can be `true` while fewer than
 * `CELL_RELATIONS_BUNDLE_LIMIT` edges are returned. Per-relation `LIMIT
 * CELL_RELATIONS_BUNDLE_LIMIT`; clients paginate via
 * `cell_item_list({parent_id, position_after})` /
 * `cell_field_list({source_id})` when truncated.
 */
export const CellGetOutput = object({
	cell: CellJson,
	fields: array(FieldJson),
	fields_truncated: boolean,
	items: array(ItemJson),
	items_truncated: boolean,
	can_edit: boolean,
	can_grant: boolean
});
export type CellGetOutput = Infer<typeof CellGetOutput>;

// -- cell_update ------------------------------------------------------------

/**
 * Input for `cell_update`. Fields left undefined keep their existing value.
 * `path` writes are admin-only (handler-enforced); non-admin callers
 * supplying `path` get `ERROR_CELL_PATH_ADMIN_ONLY` even if no other field
 * is changing. `visibility` writes require the manage tier
 * (`can_manage_cell` = admin / owner) — editor-grant holders editing
 * `data` cannot flip visibility (`ERROR_CELL_VISIBILITY_MANAGE_ONLY`).
 */
export const CellUpdateInput = object({
	cell_id: meta(Uuid, { id_access: { kind: 'edit' }, description: 'Cell to update.' }),
	data: optional(CellData),
	visibility: meta(optional(CellVisibility), {
		description: 'Access-control tag. Top-level column (not in `data`). Manage-tier write.'
	}),
	path: meta(optional(nullable(CellPath)), { description: 'Admin-only path write.' }),
	acting: ActingActor
});
export type CellUpdateInput = Infer<typeof CellUpdateInput>;

export const CellUpdateOutput = object({ cell: CellJson });
export type CellUpdateOutput = Infer<typeof CellUpdateOutput>;

// -- cell_delete ------------------------------------------------------------

export const CellDeleteInput = object({
	cell_id: meta(Uuid, { id_access: { kind: 'edit' }, description: 'Cell to soft-delete.' }),
	acting: ActingActor
});
export type CellDeleteInput = Infer<typeof CellDeleteInput>;

export const CellDeleteOutput = object({
	ok: literal(true),
	deleted: boolean
});
export type CellDeleteOutput = Infer<typeof CellDeleteOutput>;

// -- cell_list --------------------------------------------------------------

/**
 * Input for `cell_list`. Filters are optional and combine with AND. The
 * handler applies the SQL-side visibility predicate from
 * `query_cell_list` so the page-window stays correct under pagination —
 * post-filtering in JS would silently truncate pages.
 *
 * `ids` is the batch-read filter — pass a list of cell ids to fetch them
 * in one round-trip (avoids N+1 when rendering a collection's `items[]`).
 * The visibility predicate still runs, so callers passing ids they can't
 * view simply get fewer rows back. Capped at `CELL_LIST_LIMIT_MAX`. An
 * empty list names no cell, so it matches nothing.
 *
 * `shared_with: 'me'` narrows to cells that admit the caller via a
 * `cell_grant` row (actor-shaped or role-shaped principal) AND that
 * the caller does not own. Authenticated only; combine with
 * `kind` / `path_prefix` etc. to scope further. Combining with
 * `created_by: <my-actor-id>` produces an empty result by definition
 * (owner is implicit, never appears as a grant principal); we don't
 * reject the combination at the schema layer because SQL emptiness is
 * correct.
 *
 * Every id filter declares `view`: it narrows a view-filtered set.
 */
export const CellListInput = with_default_fn(
	object({
		ids: meta(optional(pipe(array(Uuid), max_length(CELL_LIST_LIMIT_MAX))), {
			id_access: { kind: 'view' },
			description: 'Batch-fetch by id. Visibility predicate still applies.'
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
			description: 'Filter to a specific creator.'
		}),
		path_prefix: meta(optional(CellPath), {
			description: 'Match cells whose path starts with this.'
		}),
		root_id: meta(optional(Uuid), {
			id_access: { kind: 'view' },
			description:
				'Scope to a directory subtree by governing root (`cell.root_id = ?`) — the feed + mod-queue key.'
		}),
		moderation: meta(optional(CellModeration), {
			description:
				"Filter by moderation lifecycle marker (`'pending'` drives the moderation queue). Another value is refused."
		}),
		shared_with: meta(optional(literal('me')), {
			description:
				'Narrow to cells admitting the caller via `cell_grant`, excluding cells the caller owns. Self-only — a `Uuid` form would need cross-actor role_grant loading.'
		}),
		order_by: optional(one_of(['created_at', 'updated_at'])),
		order_direction: optional(one_of(['asc', 'desc'])),
		limit: optional(pipe(number, integer, min_value(1), max_value(CELL_LIST_LIMIT_MAX))),
		offset: optional(pipe(number, safe_integer, min_value(0))),
		acting: ActingActor
	}),
	() => ({})
);
export type CellListInput = Infer<typeof CellListInput>;

export const CellListOutput = object({
	cells: array(CellJson),
	cell_grants: optional(record(array(GrantJson)))
});
export type CellListOutput = Infer<typeof CellListOutput>;

// -- cell_clone -------------------------------------------------------------

/**
 * Input for `cell_clone`. Source must be view-admitted by `can_view_cell`
 * (404 otherwise — IDOR mask). The clone is owned by the caller; `path`
 * is always nulled (admin-only paths can't auto-clone). Provenance lives
 * only in the `cell_clone` audit row's `source_id` — no provenance
 * fields are stamped into `data`.
 */
export const CellCloneInput = object({
	source_id: meta(Uuid, { id_access: { kind: 'view' }, description: 'Cell to clone.' }),
	deep: meta(optional(boolean), {
		description: 'Recurse into `items[]` (depth=1 — clones direct children only). Default false.'
	}),
	// TODO: cap `with_data_patch` size/depth once a consumer measures the
	// upper bound. `CellData` is a loose object, unbounded — a multi-MB patch is in scope
	// today, gated only by the JSON-RPC body limit. Realistic patches are
	// O(few KB); a `check` on serialized size would tighten the surface
	// without disturbing the patch-wins-last semantics.
	with_data_patch: meta(optional(CellData), {
		description:
			"Optional shallow patch merged into the new root cell's `data` (patch-last semantics)."
	}),
	acting: ActingActor
});
export type CellCloneInput = Infer<typeof CellCloneInput>;

export const CellCloneOutput = object({ cell: CellJson });
export type CellCloneOutput = Infer<typeof CellCloneOutput>;

// -- cell_moderate ----------------------------------------------------------

/**
 * The terminal transition a `cell_moderate` call applies to a gated
 * contribution's `moderation` lifecycle. The born state (`'pending'`) is set
 * by the create authorizer, never on the wire; the verb only moves it to a
 * terminal state. `'approved'` publishes a pending contribution (also flips
 * `visibility → 'public'`); `'rejected'` holds a pending one back or takes an
 * approved one down, leaving visibility as it was.
 */
export const CellModerationDecision = one_of(['approved', 'rejected']);
export type CellModerationDecision = Infer<typeof CellModerationDecision>;

/**
 * Input for `cell_moderate` — the `pending → approved | rejected` decision, plus
 * the `approved → rejected` takedown, gated on moderation authority over the
 * **governing root** (admin / root owner in v1), not the contribution (which
 * the author manages, and could otherwise self-approve). 404 when the caller
 * neither views the target nor stewards it (a root manager reads a pending or
 * rejected contribution through the steward arm); 403 when the caller reaches
 * it but isn't a root manager (the author lands here); 400 `cell_not_pending`
 * when a root manager names a transition the contribution's state doesn't
 * allow — approving one that is not pending, or rejecting one already rejected
 * or never moderated. `cell_id` declares `view`, the access on the input; the
 * manage check is on the derived root.
 */
export const CellModerateInput = object({
	cell_id: meta(Uuid, { id_access: { kind: 'view' }, description: 'Contribution to moderate.' }),
	moderation: meta(CellModerationDecision, {
		description: 'Terminal decision: `approved` (publishes, visibility → public) or `rejected`.'
	}),
	acting: ActingActor
});
export type CellModerateInput = Infer<typeof CellModerateInput>;

export const CellModerateOutput = object({ cell: CellJson });
export type CellModerateOutput = Infer<typeof CellModerateOutput>;

// -- cell_policy_set --------------------------------------------------------

/**
 * Input for `cell_policy_set` — replace a root's contribution policy, or clear
 * it with `null`. Manage-tier on the root: 404 when the caller can't view it,
 * 403 `ERROR_CELL_POLICY_MANAGE_ONLY` when they can but don't manage it (an
 * editor grant included), 400 `ERROR_CELL_POLICY_ROOT_ONLY` on a cell with a
 * parent, then the mounted authorizer's validation of a non-null policy
 * (`ERROR_CELL_POLICY_UNSUPPORTED` when none can). `cell_id` declares
 * `manage`, answered view-then-manage (403 past the view mask).
 */
export const CellPolicySetInput = object({
	cell_id: meta(Uuid, { id_access: { kind: 'manage' }, description: 'Root whose policy to set.' }),
	policy: meta(nullable(CellPolicy), {
		description: 'The new policy (a JSON object), or `null` to clear it.'
	}),
	acting: ActingActor
});
export type CellPolicySetInput = Infer<typeof CellPolicySetInput>;

export const CellPolicySetOutput = object({ cell: CellJson });
export type CellPolicySetOutput = Infer<typeof CellPolicySetOutput>;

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
		'Create a cell. Handler stamps `created_by` from auth.actor.id; `path` writes are admin-only. Per-account rate-limited to bound write-spam.'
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
		'Fetch a cell by id or path. Per-row authz via `can_view_cell`; unauthed callers get only `cell.visibility === "public"` cells. 404 on miss or unauthorized — no existence leak. Bundled relations are filtered to viewable targets. Per-IP rate-limited as the defense-in-depth complement to `cell_list`: an id-walker that learns ids from a side channel can pivot from the enumeration entry point to per-row reads.'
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
		'Update a cell. Per-row `can_edit_cell` (admin / owner / editor-grant). `visibility` writes require the manage tier (admin / owner). `path` writes are admin-only. Stamps `updated_by`.',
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
	description: 'Soft-delete a cell. Per-row `can_edit_cell` (admin / owner / editor-grant).',
	rate_limit: 'mutation'
} satisfies RequestResponseActionSpec;

export const cell_list_action_spec = {
	method: 'cell_list',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'optional', actor: 'optional' },
	side_effects: false,
	input: CellListInput,
	output: CellListOutput,
	async: true,
	rate_limit: 'ip',
	description:
		'List cells with optional filters. SQL-side visibility predicate: admin sees all; authed see owned + public + grant-admitted; null auth sees public-only. `created_by` filter is rejected for null auth (account-id enumeration guard). Per-IP rate-limited to bound the public-enumeration surface (paired with `actor_lookup` it would be a scrape primitive).'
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
		'Clone a cell (optionally deep). New owner is the caller; `path` is always nulled. Provenance recorded only in the `cell_clone` audit row. Every cell a clone writes passes the mounted creation authorizer as a parentless create (a denial is 403 `cell_create_forbidden`). Per-account rate-limited — `deep: true` walks `cell_item` rows and fans out, so unbounded clone is a write-amplification vector.'
} satisfies RequestResponseActionSpec;

export const cell_moderate_action_spec = {
	method: 'cell_moderate',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: true,
	input: CellModerateInput,
	output: CellModerateOutput,
	async: true,
	rate_limit: 'account',
	description:
		'Moderate a gated contribution (`pending → approved | rejected`, and the `approved → rejected` takedown). Gated on moderation authority over the governing root (admin / root owner), not the contribution — so the author cannot self-approve. Approval flips `moderation → approved` + `visibility → public`; rejection sets `moderation → rejected` and leaves visibility alone. 404 on a target the caller neither views nor stewards (a root manager reads a pending or rejected contribution), 403 for a viewable target whose caller is not a root manager, 400 `cell_not_pending` for a transition the target does not allow (approving a contribution that is not pending; rejecting one already rejected or never moderated).'
} satisfies RequestResponseActionSpec;

export const cell_policy_set_action_spec = {
	method: 'cell_policy_set',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: true,
	input: CellPolicySetInput,
	output: CellPolicySetOutput,
	async: true,
	rate_limit: 'account',
	description:
		"Set or clear a root's contribution policy. Manage-tier on the root (admin / owner) — an editor grant edits `data` but never the policy that decides who may contribute. 404 on a root the caller can't view, 403 `cell_policy_manage_only` for a viewer who doesn't manage it, 400 `cell_policy_root_only` on a cell with a parent; a non-null policy must pass the mounted create authorizer's validation (400 `cell_policy_unsupported` when none can). Audited as `cell_policy_set` with the new and the previous policy."
} satisfies RequestResponseActionSpec;

/**
 * All cell-layer action specs — composed by app registries. Bundles the
 * generic verbs (this module) with the `cell_grant_*`, `cell_field_*`,
 * `cell_item_*`, and `cell_audit_list` specs so codegen + UI clients see a
 * single cell namespace.
 */
export const all_cell_action_specs = [
	cell_create_action_spec,
	cell_get_action_spec,
	cell_update_action_spec,
	cell_delete_action_spec,
	cell_list_action_spec,
	cell_clone_action_spec,
	cell_moderate_action_spec,
	cell_policy_set_action_spec,
	...all_cell_grant_action_specs,
	...all_cell_field_action_specs,
	...all_cell_item_action_specs,
	...all_cell_audit_action_specs
] as const;
