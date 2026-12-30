/**
 * The schema of the cell layer: `cell`, a content row whose `data` is JSON, with its
 * sharing (`cell_grant`), its named edges (`cell_field`), and its list items
 * (`cell_item`). The tables and their indexes are documented on the migration below.
 *
 * `created_by` is the owner, which the edit and manage rules read
 * (`db/cell_access_sql.ts`). It is NULL only on a cell created without one, which a
 * global admin alone edits or manages, though a grant still lets others view it.
 *
 * `created_by`, `updated_by` and `cell_grant.granted_by` have no foreign key. They keep
 * their id after that actor is purged, and a purge and a write to them never wait on
 * each other. A cell whose owner was purged is managed by a global admin alone, and its
 * `editor` grants still edit it.
 *
 * `cell` and `cell_grant` reference the auth schema's `actor` table, so the namespace
 * runs after `fuz_auth`.
 *
 * The SQL is `db/cell_migrations/full_cell_schema.sql`. The Rust `fuz_cell` migration of the
 * same name runs the same text, so change both copies (`docs/migrations.md` §The SQL files).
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
export const CELL_DROP_TABLES = ['cell_field', 'cell_item', 'cell_grant', 'cell'] as const;

const CELL_MIGRATIONS: Array<Migration> = [
	// `cell` table.
	//
	// `visibility` is the access-control axis — `private` (default) is
	// restricted to admin / owner / `cell_grant`-admitted callers; `public`
	// admits everyone, including unauthenticated visitors. It is `TEXT` with a column `CHECK`
	// (`cell_visibility_check`) naming the two states, so another state is a
	// constraint edit rather than an enum type to alter.
	//
	// `path` is one global namespace: unique across live rows via
	// `idx_cell_path_unique`.
	//
	// `refs` is the fact hashes in `data`, written by application code with it
	// (`derive_cell_refs`).
	//
	// `kind` is the capability / identity axis, which a create authorizer gates
	// on (`CellCreateAuthorize`). It is **write-once**: set at INSERT and carried
	// on no update path.
	//
	// `parent_id` / `root_id` are the **directory tree** (containment): `parent_id`
	// is the immediate container (nullable self-FK; `NULL` = a root), `root_id` is
	// the governing root denormalized for flat-subtree queries (`root_id =
	// parent.root_id ?? parent.id`, so a root has `NULL`). Both are set at
	// create and carried on no update path.
	//
	// `revision` is the content version (`CellRow.revision`).
	//
	// Cell indexes — partial on `deleted_at IS NULL`, all but `idx_cell_refs`.
	//
	// - `idx_cell_active`: active-cell list/scan ordered by creation.
	// - `idx_cell_path_unique`: global `path` uniqueness + read-side path
	//   lookup. Partial on path + active so reused paths after soft delete are
	//   allowed.
	// - `idx_cell_kind`: the `cell_find` kind filter (`cell.kind = ?`) and
	//   kind-scoped scans.
	// - `idx_cell_refs`: cells-by-fact discovery (cross-cell reference graph), and the
	//   orphan fact queries, which count deleted cells too.
	// - `idx_cell_created_by`: "cells this actor created" queries.
	// - `idx_cell_root`: flat-subtree feed/scope queries by governing root
	//   (`cell.root_id = ?`).
	// - `idx_cell_parent`: a container's children (`cell.parent_id = ?`), paged
	//   in creation order.
	//
	// `cell_grant` table — resource-side ACL for cells. Each row admits a
	// principal (actor or `(role, scope_id)`) at a `level` (`viewer` or
	// `editor`). The owner is `cell.created_by`, not a row here.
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
	//   re-share UPSERT path. Requires PostgreSQL 15+.
	//
	// `cell_field` table — named relation (`(source_id, name) → target_id`).
	// `name` is `COLLATE "C"`, so the primary key serves the forward find's
	// bytewise order.
	//
	// `cell_field` indexes.
	//
	// - PK on `(source_id, name)` covers forward lookup ("what does this cell
	//   point to via field X?") and the per-source fields list.
	// - `idx_cell_field_target` covers reverse lookup ("which cells link to
	//   this target?").
	//
	// The find reads drop an edge whose far end is soft-deleted by joining `cell`,
	// so the row itself carries no `deleted_at`.
	//
	// `cell_item` table — a list's items, keyed by an opaque
	// fractional-indexing string. `position` is `COLLATE "C"`: a fractional
	// index orders bytewise, where a database's locale (`en_US.UTF-8`) sorts
	// `a` before `B`.
	//
	// `cell_item` indexes.
	//
	// - PK on `(list_id, position)` covers ordered scans for a list's items.
	// - `idx_cell_item_item` covers reverse lookup ("which lists hold
	//   this cell?").
	{ name: 'full_cell_schema', sql: CELL_MIGRATION_SQL.full_cell_schema }
];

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
