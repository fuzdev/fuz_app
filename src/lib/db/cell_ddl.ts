/**
 * Cell PG schema.
 *
 * The universal content primitive: a single `cell` table whose `data` JSONB
 * is interpreted by view shape. Parent→child membership and named
 * relationships live in two sibling tables — `cell_item` (ordered
 * children, fractional-indexing keyed) and `cell_field` (named edges).
 * `refs text[]` carries the fact hashes derived from `data` (string values
 * that are exactly a fact hash, `derive_cell_refs`) by application code on
 * every `data` write.
 *
 * Soft delete via `deleted_at`. Most indexes are partial on
 * `deleted_at IS NULL` so active-cell queries skip tombstones.
 *
 * `path` is the global namespace axis — a partial unique index enforces
 * uniqueness across all active rows (PostgreSQL UNIQUE constraints don't
 * support WHERE clauses, so it's expressed as a partial unique index). It
 * additionally filters on `deleted_at IS NULL` so a soft-deleted cell
 * doesn't block reuse of its path. Path writes are admin-only at the
 * action layer; user-namespaced paths are a future extension.
 *
 * **Ownership columns**: `created_by` is a nullable FK to `actor`
 * (`ON DELETE SET NULL`): NULL = system origin (well-known cells,
 * daemon/agent cells), and the owner the edit and manage predicates read.
 * The non-admin authz path treats NULL `created_by` as admin-only via an
 * explicit equality check (`auth/cell_authorize.ts`). `updated_by` and
 * `cell_grant.granted_by` are provenance stamps with no FK, as `fuz_auth`'s
 * are (`drop_provenance_stamp_foreign_keys`): nothing authorizes on them, so
 * they keep the id they were written with after a purge, and neither a
 * purge's cascade nor a stamp write waits on the other.
 *
 * **Timestamp naming** (`created_at`, `updated_at`) aligns with fuz_app's
 * `_at`-everywhere convention used by `account`, `actor`, `audit_log`,
 * `role_grant`, etc.
 *
 * **Single-migration shape**: `full_cell_schema` creates the canonical
 * cell + cell_grant + cell_field + cell_item + cell_proposal +
 * cell_review_decision layout in one shot from the live exported
 * constants.
 *
 * @module
 */

import type { Db } from './db.ts';
import {
	create_spine_migration_namespace,
	type Migration,
	type MigrationNamespace
} from './migrate.ts';

/**
 * `cell_visibility` enum — access-control axis for a cell. Lives as a
 * top-level column (not inside `data`) because visibility is access
 * control, not content metadata. `cell_grant` is the other ACL surface;
 * keeping visibility as a peer column (not a JSON field) co-locates
 * access-control state and lets the planner reason about it directly.
 *
 * Ships with two states (`'private'`, `'public'`); a third (unlisted /
 * public-link) folds in via `ALTER TYPE` when public-link sharing lands.
 *
 * Wrapped in a `DO` block so the migration can replay idempotently —
 * `CREATE TYPE` has no `IF NOT EXISTS` variant in PostgreSQL.
 */
const CELL_VISIBILITY_TYPE = `
DO $$ BEGIN
	CREATE TYPE cell_visibility AS ENUM ('private', 'public');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$`;

/**
 * `cell` table — universal content primitive: identity + content only.
 * Parent→child membership lives in `cell_item`; named relations live in
 * `cell_field`. Includes the `created_by` / `updated_by` ownership columns.
 *
 * `visibility` is the access-control axis — `private` (default) is
 * restricted to admin / owner / `cell_grant`-admitted callers; `public`
 * admits everyone, including unauthenticated visitors. Lives as a
 * top-level column so the auth predicate reads off the row directly
 * rather than reaching into `data`.
 *
 * `path` is the global namespace axis (no tenant/hub scoping) — globally
 * unique on active rows via `idx_cell_path_unique`.
 *
 * `kind` is the capability / identity axis — a nullable top-level column
 * (peer to `visibility` / `path`), **not** a field inside `data`. It is the
 * discriminator a contribution authorizer gates on (see
 * `auth/cell_contribution_authorize.ts` `CellContributionAuthorize`) and is
 * **write-once**: set at INSERT and carried on no update path, so a cell's kind is fixed at birth. Content stays
 * duck-typed in `data`; `kind` is a capability tag, not a content-type.
 *
 * `parent_id` / `root_id` are the **directory tree** (containment): `parent_id`
 * is the immediate container (nullable self-FK; `NULL` = a root), `root_id` is
 * the governing root denormalized for flat-subtree queries (`root_id =
 * parent.root_id ?? parent.id`, so a root has `NULL`). Both are set once at
 * create and immutable in v1 (carried on no update path). `review_state`
 * (nullable text — `pending` / `admitted` / `rejected`; `NULL` = unreviewed,
 * the `cell_review_state_known` CHECK) is the review marker, peer to
 * `visibility` (a control field with a non-author writer — see
 * `auth/cell_actions.ts`), never inside `data`.
 *
 * `revision` is the content version: `0` at birth, `+ 1` on every applied
 * content write (a `data` or `path` update, a field write on the cell, an
 * item write under it, a proposal's apply — one for the whole apply) and on
 * nothing else (`cell_revision_nonnegative`). A content write on an
 * `'admitted'` contribution that needs review never touches the row: it is
 * staged in a `cell_proposal` (below).
 *
 * `policy` (nullable JSONB) is a root's contribution policy — an object opaque
 * to the spine, read by the consumer's contribution authorizer (`NULL` = its floor
 * governs). The table CHECK holds it to roots (`parent_id IS NULL`) and to JSON
 * objects (`policy @> '{}'` holds for an object and for nothing else — the
 * object test every driver runs, where `jsonb_typeof` is not on pglet). A
 * manage-tier control field: written at a root's create and by
 * `cell_policy_set`, never through `data`, which an editor grant can write.
 */
const CELL_SCHEMA = `
CREATE TABLE IF NOT EXISTS cell (
	id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
	data JSONB NOT NULL,
	kind TEXT,
	visibility cell_visibility NOT NULL DEFAULT 'private',
	path TEXT,
	refs TEXT[],
	parent_id UUID REFERENCES cell(id) ON DELETE SET NULL,
	root_id UUID REFERENCES cell(id) ON DELETE SET NULL,
	review_state TEXT,
	revision INTEGER NOT NULL DEFAULT 0,
	policy JSONB,
	created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	updated_at TIMESTAMPTZ,
	deleted_at TIMESTAMPTZ,
	created_by UUID REFERENCES actor(id) ON DELETE SET NULL,
	updated_by UUID,
	CHECK (policy IS NULL OR (parent_id IS NULL AND policy @> '{}'::jsonb)),
	CONSTRAINT cell_review_state_known CHECK (
		review_state IS NULL OR review_state IN ('pending', 'admitted', 'rejected')
	),
	CONSTRAINT cell_revision_nonnegative CHECK (revision >= 0)
)`;

/**
 * Cell indexes — all active-only, partial on `deleted_at IS NULL`.
 *
 * - `idx_cell_active`: active-cell list/scan ordered by creation.
 * - `idx_cell_path_unique`: global `path` uniqueness + read-side path
 *   lookup. Partial on path + active so reused paths after soft delete are
 *   allowed.
 * - `idx_cell_kind`: the `cell_list` kind filter (`cell.kind = ?`) and
 *   kind-scoped scans. Active-only.
 * - `idx_cell_data`: shape-driven queries (`data @> ...`).
 * - `idx_cell_refs`: cells-by-fact discovery (cross-cell reference graph).
 * - `idx_cell_created_by`: "cells this actor created" queries.
 * - `idx_cell_root`: flat-subtree feed/scope queries by governing root
 *   (`cell.root_id = ?`). Active-only.
 * - `idx_cell_review_pending`: the review queue — pending
 *   contributions per governing root. Partial on `review_state = 'pending'`.
 *
 * Parent↔child membership and named relations live in sibling tables;
 * see `CELL_ITEM_INDEXES` / `CELL_FIELD_INDEXES` below.
 */
const CELL_INDEXES: Array<string> = [
	`CREATE INDEX IF NOT EXISTS idx_cell_active ON cell(created_at)
		WHERE deleted_at IS NULL`,
	`CREATE UNIQUE INDEX IF NOT EXISTS idx_cell_path_unique
		ON cell(path)
		WHERE path IS NOT NULL AND deleted_at IS NULL`,
	`CREATE INDEX IF NOT EXISTS idx_cell_kind ON cell(kind)
		WHERE deleted_at IS NULL`,
	`CREATE INDEX IF NOT EXISTS idx_cell_data ON cell USING gin(data)
		WHERE deleted_at IS NULL`,
	`CREATE INDEX IF NOT EXISTS idx_cell_refs ON cell USING gin(refs)
		WHERE refs IS NOT NULL AND deleted_at IS NULL`,
	`CREATE INDEX IF NOT EXISTS idx_cell_created_by ON cell(created_by)
		WHERE deleted_at IS NULL`,
	`CREATE INDEX IF NOT EXISTS idx_cell_root ON cell(root_id)
		WHERE deleted_at IS NULL`,
	`CREATE INDEX IF NOT EXISTS idx_cell_review_pending ON cell(root_id)
		WHERE review_state = 'pending'`
];

/**
 * `cell_grant` table — resource-side ACL for cells. Each row admits a
 * principal (actor or `(role, scope_id)`) at a `level` (`viewer` or
 * `editor`). Owner is implicit (`cell.created_by`); the table never carries
 * owner rows.
 *
 * The single-principal arm is actor-grain (`actor_id` FK); the other arm is
 * role-shaped (`(role, scope_id)`). The CHECK enforces exactly one arm.
 */
const CELL_GRANT_SCHEMA = `
CREATE TABLE IF NOT EXISTS cell_grant (
	id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
	cell_id UUID NOT NULL REFERENCES cell(id) ON DELETE CASCADE,
	level TEXT NOT NULL CHECK (level IN ('viewer', 'editor')),
	actor_id UUID REFERENCES actor(id) ON DELETE CASCADE,
	role TEXT,
	scope_id UUID,
	granted_by UUID,
	created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	CHECK (
		(actor_id IS NOT NULL AND role IS NULL AND scope_id IS NULL) OR
		(actor_id IS NULL AND role IS NOT NULL)
	)
)`;

/**
 * `cell_grant` indexes.
 *
 * - `idx_cell_grant_cell`: forward lookup ("who has access to this cell?").
 * - `idx_cell_grant_actor`: reverse lookup ("which cells does this actor have access to?").
 * - `idx_cell_grant_role_scope`: reverse lookup for role-shaped principals.
 * - `idx_cell_grant_unique_actor`: prevents duplicate actor-shaped grants for the same cell.
 *   Re-granting updates `level` via UPSERT on this index.
 * - `idx_cell_grant_unique_role_scope`: same, for role-shaped grants.
 *   `NULLS NOT DISTINCT` so two rows with the same `(cell_id, role)` and
 *   `scope_id IS NULL` collide — without it, default NULL-distinct
 *   semantics would let duplicate null-scope role grants slip past the
 *   re-share UPSERT path. Requires PostgreSQL 15+ (pglite tracks PG 16).
 */
const CELL_GRANT_INDEXES: Array<string> = [
	`CREATE INDEX IF NOT EXISTS idx_cell_grant_cell ON cell_grant(cell_id)`,
	`CREATE INDEX IF NOT EXISTS idx_cell_grant_actor
		ON cell_grant(actor_id) WHERE actor_id IS NOT NULL`,
	`CREATE INDEX IF NOT EXISTS idx_cell_grant_role_scope
		ON cell_grant(role, scope_id) WHERE role IS NOT NULL`,
	`CREATE UNIQUE INDEX IF NOT EXISTS idx_cell_grant_unique_actor
		ON cell_grant(cell_id, actor_id) WHERE actor_id IS NOT NULL`,
	`CREATE UNIQUE INDEX IF NOT EXISTS idx_cell_grant_unique_role_scope
		ON cell_grant(cell_id, role, scope_id) NULLS NOT DISTINCT
		WHERE role IS NOT NULL`
];

/**
 * `cell_field` table — named relation (`(source_id, name) → target_id`).
 * One target per name per source — JSON-object keys are unique. Multiplicity
 * is expressed by composition (`foo.tags = collection_cell` whose `items[]`
 * are the tags), not by allowing duplicate `(source_id, name)` rows.
 */
const CELL_FIELD_SCHEMA = `
CREATE TABLE IF NOT EXISTS cell_field (
	source_id UUID NOT NULL REFERENCES cell(id) ON DELETE CASCADE,
	name TEXT NOT NULL,
	target_id UUID NOT NULL REFERENCES cell(id) ON DELETE CASCADE,
	created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	PRIMARY KEY (source_id, name)
)`;

/**
 * `cell_field` indexes.
 *
 * - PK on `(source_id, name)` covers forward lookup ("what does this cell
 *   point to via field X?") and the per-source fields list.
 * - `idx_cell_field_target` covers reverse lookup ("which cells link to
 *   this target?").
 *
 * Soft-delete is filtered by JOIN at the read boundary; no partial indexes
 * here on `deleted_at` (would force index churn on cell soft-delete
 * toggles, and the join filter is sufficient).
 */
const CELL_FIELD_INDEXES: Array<string> = [
	`CREATE INDEX IF NOT EXISTS idx_cell_field_target ON cell_field(target_id)`
];

/**
 * `cell_item` table — ordered child membership keyed by an opaque
 * fractional-indexing string. `(parent_id, position)` PK enforces one cell
 * per slot; the same `child_id` may appear at multiple positions (the
 * primitive is JSON-array-shaped — ordered multiset, not set). Domain
 * dedup rules ride on top in helpers.
 */
const CELL_ITEM_SCHEMA = `
CREATE TABLE IF NOT EXISTS cell_item (
	parent_id UUID NOT NULL REFERENCES cell(id) ON DELETE CASCADE,
	position TEXT NOT NULL,
	child_id UUID NOT NULL REFERENCES cell(id) ON DELETE CASCADE,
	created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	PRIMARY KEY (parent_id, position)
)`;

/**
 * `cell_item` indexes.
 *
 * - PK on `(parent_id, position)` covers ordered scans for the per-parent
 *   items list (`SELECT ... ORDER BY position`).
 * - `idx_cell_item_child` covers reverse lookup ("which parents contain
 *   this child?").
 */
const CELL_ITEM_INDEXES: Array<string> = [
	`CREATE INDEX IF NOT EXISTS idx_cell_item_parent_position ON cell_item(parent_id, position)`,
	`CREATE INDEX IF NOT EXISTS idx_cell_item_child ON cell_item(child_id)`
];

/**
 * `cell_proposal` table — a content write staged for review. A content
 * write on an `'admitted'` contribution that needs review
 * (`cell_edit_needs_review`) lands here instead of on the cell: each one
 * appends `{op, input}` to the caller's open proposal for the cell (`ops`,
 * a JSON array, at most `CELL_PROPOSAL_OPS_MAX`), opening one when there is
 * none, and moves the proposal's own `revision` (`0` when opened). A
 * reviewer admits it (`cell_proposal_review` replays the ops on the live
 * cell, when it is still at `base_revision`), rejects it, or its author
 * withdraws it.
 *
 * `root_id` is the cell's governing root, copied at open, so the review
 * queue is one index scan. `created_by` is the acting actor that staged it,
 * a provenance stamp with no FK, like `cell_review_decision.decided_by`: a
 * purge of the author leaves its proposals and their decisions standing (an
 * admit then refuses `cell_proposal_author_forbidden`), and a purge takes no
 * lock on them, so it can't deadlock against a staging. `state` is `open`,
 * `applied`, `rejected` or `withdrawn`; only an `open` one moves.
 *
 * The CHECKs: `ops` is a JSON array (`ops @> '[]'` holds for an array and for
 * nothing else — the array test every driver runs, where `jsonb_typeof` is
 * not on pglet), and both revisions are non-negative.
 */
const CELL_PROPOSAL_SCHEMA = `
CREATE TABLE IF NOT EXISTS cell_proposal (
	id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
	cell_id UUID NOT NULL REFERENCES cell(id) ON DELETE CASCADE,
	root_id UUID NOT NULL,
	created_by UUID NOT NULL,
	base_revision INTEGER NOT NULL,
	revision INTEGER NOT NULL DEFAULT 0,
	ops JSONB NOT NULL,
	state TEXT NOT NULL,
	created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	updated_at TIMESTAMPTZ,
	CONSTRAINT cell_proposal_state_known CHECK (
		state IN ('open', 'applied', 'rejected', 'withdrawn')
	),
	CONSTRAINT cell_proposal_ops_array CHECK (ops @> '[]'::jsonb),
	CONSTRAINT cell_proposal_base_revision_nonnegative CHECK (base_revision >= 0),
	CONSTRAINT cell_proposal_revision_nonnegative CHECK (revision >= 0)
)`;

/**
 * `cell_proposal` indexes.
 *
 * - `idx_cell_proposal_open_unique`: one `open` proposal per `(cell_id,
 *   created_by)` — a second staged write amends it.
 * - `idx_cell_proposal_open_root`: the review queue — open proposals per
 *   governing root, oldest first.
 * - `idx_cell_proposal_cell`: a cell's proposals, and the FK cascade.
 * - `idx_cell_proposal_created_by`: an author's proposals.
 */
const CELL_PROPOSAL_INDEXES: Array<string> = [
	`CREATE UNIQUE INDEX IF NOT EXISTS idx_cell_proposal_open_unique
		ON cell_proposal(cell_id, created_by)
		WHERE state = 'open'`,
	`CREATE INDEX IF NOT EXISTS idx_cell_proposal_open_root
		ON cell_proposal(root_id, created_at)
		WHERE state = 'open'`,
	`CREATE INDEX IF NOT EXISTS idx_cell_proposal_cell ON cell_proposal(cell_id)`,
	`CREATE INDEX IF NOT EXISTS idx_cell_proposal_created_by ON cell_proposal(created_by)`
];

/**
 * `cell_review_decision` table — one reviewer's verdict, append-only
 * (no query updates a row). `proposal_id` `NULL` is a decision on the cell's
 * own create review (`cell_review`); otherwise on that proposal
 * (`cell_proposal_review`). `decided_revision` is what the verdict was
 * made on: the cell's `revision` for a create decision, the proposal's
 * `revision` for a proposal decision. The cached outcome is the cell's
 * `review_state` marker or the proposal's `state`, computed from the decisions
 * by `cell_review_outcome` (or the mounted authorizer's
 * `review_outcome`).
 *
 * `decided_by` is the deciding actor, a provenance stamp with no FK, like
 * `cell.updated_by`: a purge of the reviewer leaves the record standing.
 *
 * The CHECKs: `decided_revision` is non-negative, and `reason` is at most
 * `CELL_REVIEW_REASON_LENGTH_MAX` (2000) characters. The wire bound counts
 * UTF-16 code units (`bounded_string`); `length` counts code points, never
 * more, so the CHECK is a backstop that no wire-valid reason meets — it
 * catches a write past the schema, not a reason the schema admits.
 */
const CELL_REVIEW_DECISION_SCHEMA = `
CREATE TABLE IF NOT EXISTS cell_review_decision (
	id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
	cell_id UUID NOT NULL REFERENCES cell(id) ON DELETE CASCADE,
	proposal_id UUID REFERENCES cell_proposal(id) ON DELETE CASCADE,
	decided_by UUID NOT NULL,
	verdict TEXT NOT NULL,
	reason TEXT,
	decided_revision INTEGER NOT NULL,
	created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	CONSTRAINT cell_review_decision_verdict_known CHECK (verdict IN ('admit', 'reject')),
	CONSTRAINT cell_review_decision_revision_nonnegative CHECK (decided_revision >= 0),
	CONSTRAINT cell_review_decision_reason_length CHECK (reason IS NULL OR length(reason) <= 2000)
)`;

/**
 * `cell_review_decision` indexes.
 *
 * - `idx_cell_review_decision_cell`: a cell's decisions in order
 *   (`cell_review_list`, the outcome read), and the FK cascade.
 * - `idx_cell_review_decision_proposal`: a proposal's decisions, and the
 *   FK cascade.
 */
const CELL_REVIEW_DECISION_INDEXES: Array<string> = [
	`CREATE INDEX IF NOT EXISTS idx_cell_review_decision_cell
		ON cell_review_decision(cell_id, created_at)`,
	`CREATE INDEX IF NOT EXISTS idx_cell_review_decision_proposal
		ON cell_review_decision(proposal_id)
		WHERE proposal_id IS NOT NULL`
];

/** Tables created by `CELL_MIGRATION_NS`, in drop order (children first). */
export const CELL_DROP_TABLES = [
	'cell_review_decision',
	'cell_proposal',
	'cell_field',
	'cell_item',
	'cell_grant',
	'cell'
] as const;

/** Cell migrations. */
const CELL_MIGRATIONS: Array<Migration> = [
	{
		name: 'full_cell_schema',
		up: async (db: Db): Promise<void> => {
			await db.query(CELL_VISIBILITY_TYPE);
			await db.query(CELL_SCHEMA);
			for (const sql of CELL_INDEXES) {
				await db.query(sql);
			}
			await db.query(CELL_GRANT_SCHEMA);
			for (const sql of CELL_GRANT_INDEXES) {
				await db.query(sql);
			}
			await db.query(CELL_FIELD_SCHEMA);
			for (const sql of CELL_FIELD_INDEXES) {
				await db.query(sql);
			}
			await db.query(CELL_ITEM_SCHEMA);
			for (const sql of CELL_ITEM_INDEXES) {
				await db.query(sql);
			}
			await db.query(CELL_PROPOSAL_SCHEMA);
			for (const sql of CELL_PROPOSAL_INDEXES) {
				await db.query(sql);
			}
			await db.query(CELL_REVIEW_DECISION_SCHEMA);
			for (const sql of CELL_REVIEW_DECISION_INDEXES) {
				await db.query(sql);
			}
		}
	}
];

/** Namespace identifier for cell migrations. */
const CELL_MIGRATION_NAMESPACE = 'fuz_cell';

/**
 * Migration namespace consumed by `run_migrations` — the spine's own, so splice
 * this object itself (a copy is refused under the reserved name).
 */
export const CELL_MIGRATION_NS: MigrationNamespace = create_spine_migration_namespace(
	CELL_MIGRATION_NAMESPACE,
	CELL_MIGRATIONS
);
