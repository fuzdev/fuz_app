/**
 * Fact + memo + possession PG schema.
 *
 * Tables:
 *
 * - `fact` — content-addressed bytes. `hash = 'blake3:<hex64>'`. Either
 *   embedded (`bytes`) or referenced (`external_url`); the CHECK constraint
 *   requires at least one, and the store writes exactly one. Idempotent: same
 *   bytes always produce the same hash, so `INSERT … ON CONFLICT DO NOTHING`
 *   is the put primitive.
 * - `fact_ref` — declared dependency edges (source fact → target fact).
 *   `target_hash` is intentionally **not** a foreign key: in federation a
 *   reference may target a fact stored on another instance.
 * - `memo` — `(fn_id, input_hash) → output_hash` for memoized computations.
 * - `fact_holder` — which actors hold which facts: one row per `(actor, fact)`
 *   the actor has put, the possession record cell ref admission reads.
 *
 * `fact_holder.actor_id` references the auth schema's `actor` table, so the
 * namespace runs after `fuz_auth`.
 *
 * **The released chain is frozen — every schema change ships as an appended
 * migration.** An applied entry never reruns, so an edit to a released one never
 * reaches a database that already recorded it, and that database's next boot
 * refuses on the checksum it recorded (`checksum-mismatch`). Never edit, rename, reorder, or re-purpose an entry in
 * `FACT_MIGRATIONS`; append a new one with idempotent DDL. Each entry's SQL is
 * `db/fact_migrations/<name>.sql`, imported through the generated
 * `db/fact_migration_sql.ts`, and is the text the Rust `fuz_fact` migration of
 * the same name and position runs, byte for byte.
 *
 * @module
 */

import { FACT_MIGRATION_SQL } from './fact_migration_sql.ts';
import {
	create_spine_migration_namespace,
	type Migration,
	type MigrationNamespace
} from './migrate.ts';

/** Tables created by `FACT_MIGRATION_NS`, in drop order (children first). */
export const FACT_DROP_TABLES = ['fact_holder', 'memo', 'fact_ref', 'fact'] as const;

/** Fact + memo + possession migrations. Frozen + append-only — see the module doc. */
const FACT_MIGRATIONS: Array<Migration> = [
	// `fact`, `fact_ref` and `memo`. `idx_fact_ref_target` is the reverse lookup:
	// which facts reference a given target.
	{ name: 'full_fact_schema', sql: FACT_MIGRATION_SQL.full_fact_schema },
	// The possession record: one row per `(actor, fact)` the actor has put, a
	// deduplicated put by a second actor included.
	//
	// Both FKs cascade: deleting an actor erases its possession, and deleting a
	// fact (the orphan sweep) drops its holders. The primary key leads with
	// `actor_id`, serving the admission lookup and the actor-side cascade;
	// `idx_fact_holder_hash` serves the fact-side one. `created_at` is the
	// holder's most recent put, not the first.
	{ name: 'fact_holder', sql: FACT_MIGRATION_SQL.fact_holder }
];

/** Namespace identifier for fact + memo migrations. */
const FACT_MIGRATION_NAMESPACE = 'fuz_facts';

/**
 * Migration namespace consumed by `run_migrations` — the spine's own, so splice
 * this object itself (a copy is refused under the reserved name).
 */
export const FACT_MIGRATION_NS: MigrationNamespace = create_spine_migration_namespace(
	FACT_MIGRATION_NAMESPACE,
	FACT_MIGRATIONS
);
