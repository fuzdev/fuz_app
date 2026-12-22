/**
 * Cell PG schema.
 *
 * The universal content primitive: a single `cell` table whose `data` JSONB
 * is interpreted by view shape. List membership and named
 * relationships live in two sibling tables — `cell_member` (a list's
 * members, fractional-indexing keyed) and `cell_field` (named edges).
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
 * A NULL `created_by` has no owner, so only a global admin edits or manages
 * the cell, though a grant still admits view (`db/cell_access_sql.ts`). `updated_by` and
 * `cell_grant.granted_by` are provenance stamps with no FK, as `fuz_auth`'s
 * are (`drop_provenance_stamp_foreign_keys`): nothing authorizes on them, so
 * they keep the id they were written with after a purge, and neither a
 * purge's cascade nor a stamp write waits on the other.
 *
 * **Timestamp naming** (`created_at`, `updated_at`) aligns with fuz_app's
 * `_at`-everywhere convention used by `account`, `actor`, `audit_log`,
 * `role_grant`, etc.
 *
 * **Single-migration shape**: `full_cell_schema`
 * (`db/cell_migrations/full_cell_schema.sql`, imported through the generated
 * `db/cell_migration_sql.ts`) creates the canonical cell + cell_grant +
 * cell_field + cell_member layout in one shot, the text the Rust `fuz_cell`
 * migration of the same name runs byte for byte. The tables and their indexes
 * are documented on it below.
 *
 * @module
 */

import { CELL_MIGRATION_SQL } from './cell_migration_sql.ts';
import {
	create_spine_migration_namespace,
	type Migration,
	type MigrationNamespace
} from './migrate.ts';

/** Tables created by `CELL_MIGRATION_NS`, in drop order (children first). */
export const CELL_DROP_TABLES = ['cell_field', 'cell_member', 'cell_grant', 'cell'] as const;

/** Cell migrations. */
const CELL_MIGRATIONS: Array<Migration> = [
	// `cell` table — universal content primitive: identity + content only.
	// List membership lives in `cell_member`; named relations live in
	// `cell_field`. Includes the `created_by` owner and the `updated_by`
	// stamp.
	//
	// `visibility` is the access-control axis — `private` (default) is
	// restricted to admin / owner / `cell_grant`-admitted callers; `public`
	// admits everyone, including unauthenticated visitors. Lives as a
	// top-level column so the auth predicate reads off the row directly
	// rather than reaching into `data`. It is `TEXT` with a column `CHECK`
	// (`cell_visibility_check`) naming the two states, so another state is a
	// constraint edit rather than an enum type to alter.
	//
	// `path` is the global namespace axis (no tenant/hub scoping) — globally
	// unique on active rows via `idx_cell_path_unique`.
	//
	// `kind` is the capability / identity axis — a nullable top-level column
	// (peer to `visibility` / `path`), **not** a field inside `data`. It is the
	// discriminator a create authorizer gates on (see
	// `auth/cell_create_authorize.ts` `CellCreateAuthorize`) and is
	// **write-once**: set at INSERT and carried on no update path, so a cell's kind is fixed at birth. Content stays
	// duck-typed in `data`; `kind` is a capability tag, not a content-type.
	//
	// `parent_id` / `root_id` are the **directory tree** (containment): `parent_id`
	// is the immediate container (nullable self-FK; `NULL` = a root), `root_id` is
	// the governing root denormalized for flat-subtree queries (`root_id =
	// parent.root_id ?? parent.id`, so a root has `NULL`). Both are set once at
	// create and immutable in v1 (carried on no update path).
	//
	// `revision` is the content version: `0` at birth, `+ 1` on every applied
	// content write (a `data` or `path` update, a field write on the cell, a
	// member write under it) and on nothing else (`cell_revision_nonnegative`).
	//
	// Cell indexes — all active-only, partial on `deleted_at IS NULL`.
	//
	// - `idx_cell_active`: active-cell list/scan ordered by creation.
	// - `idx_cell_path_unique`: global `path` uniqueness + read-side path
	//   lookup. Partial on path + active so reused paths after soft delete are
	//   allowed.
	// - `idx_cell_kind`: the `cell_list` kind filter (`cell.kind = ?`) and
	//   kind-scoped scans. Active-only.
	// - `idx_cell_refs`: cells-by-fact discovery (cross-cell reference graph).
	// - `idx_cell_created_by`: "cells this actor created" queries.
	// - `idx_cell_root`: flat-subtree feed/scope queries by governing root
	//   (`cell.root_id = ?`). Active-only.
	// - `idx_cell_parent`: a container's children (`cell.parent_id = ?`), paged
	//   in creation order. Active-only.
	//
	// `cell_grant` table — resource-side ACL for cells. Each row admits a
	// principal (actor or `(role, scope_id)`) at a `level` (`viewer` or
	// `editor`). Owner is implicit (`cell.created_by`); the table never carries
	// owner rows.
	//
	// The single-principal arm is actor-grain (`actor_id` FK); the other arm is
	// role-shaped (`(role, scope_id)`). The CHECK enforces exactly one arm.
	//
	// `cell_grant` indexes.
	//
	// - `idx_cell_grant_cell`: forward lookup ("who has access to this cell?").
	// - `idx_cell_grant_actor`: reverse lookup ("which cells does this actor have access to?").
	// - `idx_cell_grant_role_scope`: reverse lookup for role-shaped principals.
	// - `idx_cell_grant_unique_actor`: prevents duplicate actor-shaped grants for the same cell.
	//   Re-granting updates `level` via UPSERT on this index.
	// - `idx_cell_grant_unique_role_scope`: same, for role-shaped grants.
	//   `NULLS NOT DISTINCT` so two rows with the same `(cell_id, role)` and
	//   `scope_id IS NULL` collide — without it, default NULL-distinct
	//   semantics would let duplicate null-scope role grants slip past the
	//   re-share UPSERT path. Requires PostgreSQL 15+ (pglite tracks PG 16).
	//
	// `cell_field` table — named relation (`(source_id, name) → target_id`).
	// One target per name per source — JSON-object keys are unique. Multiplicity
	// is expressed by composition (`foo.tags = collection_cell` whose `members[]`
	// are the tags), not by allowing duplicate `(source_id, name)` rows. `name`
	// is `COLLATE "C"`, so the primary key serves the forward list's bytewise
	// order.
	//
	// `cell_field` indexes.
	//
	// - PK on `(source_id, name)` covers forward lookup ("what does this cell
	//   point to via field X?") and the per-source fields list.
	// - `idx_cell_field_target` covers reverse lookup ("which cells link to
	//   this target?").
	//
	// Soft-delete is filtered by JOIN at the read boundary; no partial indexes
	// here on `deleted_at` (would force index churn on cell soft-delete
	// toggles, and the join filter is sufficient).
	//
	// `cell_member` table — list membership keyed by an opaque
	// fractional-indexing string. `(list_id, position)` PK enforces one cell
	// per slot; the same `member_id` may appear at multiple positions (the
	// primitive is JSON-array-shaped — ordered multiset, not set). Domain
	// dedup rules ride on top in helpers. `position` is `COLLATE "C"`: a
	// fractional index orders bytewise, where a database's locale
	// (`en_US.UTF-8`) sorts `a` before `B`.
	//
	// `cell_member` indexes.
	//
	// - PK on `(list_id, position)` covers ordered scans for a list's
	//   members (`SELECT ... ORDER BY position`, bytewise by the column's
	//   collation).
	// - `idx_cell_member_member` covers reverse lookup ("which lists hold
	//   this cell?").
	{ name: 'full_cell_schema', sql: CELL_MIGRATION_SQL.full_cell_schema }
];

/** Namespace identifier for cell migrations. */
const CELL_MIGRATION_NAMESPACE = 'fuz_cell';

/**
 * Migration namespace consumed by `run_migrations` — the spine's own, so splice
 * this object itself (a copy is refused under the reserved name). Editable:
 * `full_cell_schema` is rewritten in place, so a database that ran an earlier
 * text warns at boot (`docs/migrations.md` §Schema stability).
 */
export const CELL_MIGRATION_NS: MigrationNamespace = create_spine_migration_namespace(
	CELL_MIGRATION_NAMESPACE,
	CELL_MIGRATIONS
);
