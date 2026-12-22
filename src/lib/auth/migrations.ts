/**
 * Auth schema migrations.
 *
 * Ordered list of `{name, sql}` migrations for the fuz identity system tables.
 * Consumed by `run_migrations` with namespace `'fuz_auth'`. Each entry's SQL is
 * `auth/migrations/<name>.sql`, imported through the generated
 * `auth/auth_migration_sql.ts`.
 *
 * **The released chain is frozen — every schema change ships as an appended
 * migration.** Once a consumer holds a long-lived production database, an
 * already-bootstrapped DB has recorded the existing migrations as applied, so
 * editing a released migration's body in place is a silent no-op there: the
 * `CREATE TABLE IF NOT EXISTS` doesn't re-run, the runner sees nothing new,
 * and the new column never lands — a silent, total auth outage. (The
 * `deleted_at` / `deleted_by` soft-delete columns were added to
 * `full_auth_schema` this way; an older deployed DB never got them and every
 * login broke.) So:
 * never edit, rename, reorder, or re-purpose an entry in `AUTH_MIGRATIONS`
 * below. Add every additive change as a NEW appended entry using idempotent
 * `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` — a fresh bootstrap and an old
 * deployed DB then converge on the same shape:
 *
 * ```sql
 * -- auth/migrations/account_display_name.sql
 * ALTER TABLE account ADD COLUMN IF NOT EXISTS display_name TEXT;
 * ```
 *
 * The `/ready` schema-drift probe (`db/schema_ready.ts`) is the runtime net:
 * it fails the deploy loud when a live DB is missing a column the running code
 * expects, rather than letting auth break silently. A database that recorded an
 * entry's checksum also refuses to boot once the entry's text changes, comments
 * included (`checksum-mismatch`); one that ran it before checksums were recorded
 * can't tell. Discipline prevents the drift; the two catch a lapse before cutover.
 *
 * Migrations are forward-only (no down). Use `IF NOT EXISTS` / `IF EXISTS`
 * for DDL safety. The `name` appears in error messages on failure. Dev/test
 * DBs (no long-lived data) may still drop + re-bootstrap freely on a break —
 * the freeze is the contract for the deployed chain, not local iteration.
 *
 * **Every entry is twinned on the Rust spine** (`fuz_auth/src/migrations.rs`),
 * its name and its SQL text byte for byte: one text runs on both, and the
 * `_testing_migration_tracker` parity gate compares the
 * `(namespace, name, sequence, checksum)` rows both record, so a consumer can point either
 * implementation at one database. Append on both sides in the same change, so no
 * entry below repeats the rule. The SQL files hold only the comments their
 * statements need; why an entry exists is documented here.
 *
 * @module
 */

import {
	create_spine_migration_namespace,
	type Migration,
	type MigrationNamespace
} from '../db/migrate.ts';
import { AUTH_MIGRATION_SQL } from './auth_migration_sql.ts';

/** Namespace identifier for fuz_app auth migrations. */
const AUTH_MIGRATION_NAMESPACE = 'fuz_auth';

/** Auth schema migrations in order. Frozen and append-only — see the module doc. */
const AUTH_MIGRATIONS: Array<Migration> = [
	// The base schema: `account`, `actor`, `role_grant`, `auth_session`,
	// `bootstrap_lock`, `app_settings`, `api_token`, `invite` and `audit_log`, with
	// their indexes and the two single-row seeds. Later entries change some of it,
	// so a column, index or foreign key here may be gone by the end of the chain.
	//
	// - `account.deleted_at` / `actor.deleted_at` are the soft-delete tombstone
	//   (delete = soft, purge = hard), which auth resolution treats as absent.
	// - `idx_actor_name_lower` serves `actor_search`'s case-insensitive prefix
	//   match (`LOWER(name) LIKE LOWER(query) || '%'`), which without
	//   `text_pattern_ops` falls back to a sequential scan.
	// - `bootstrap_lock` is seeded by whether an account exists.
	{ name: 'full_auth_schema', sql: AUTH_MIGRATION_SQL.full_auth_schema },
	// Consentful role grants: the `role_grant_offer` table, and `scope_id` /
	// `scope_kind` / `source_offer_id` / `revoked_reason` on `role_grant`, whose
	// `(actor_id, role)` partial unique index gives way to a scope-aware one.
	//
	// - The `(scope_kind, scope_id)` pair is both null (global) or both non-null
	//   (scoped), held by `role_grant_scope_kind_paired` and
	//   `role_grant_offer_scope_kind_paired`. The partial unique indexes read a
	//   null scope as the `'GLOBAL'` token and the all-zeros UUID
	//   (`ROLE_GRANT_OFFER_SCOPE_KIND_GLOBAL_TOKEN`,
	//   `ROLE_GRANT_OFFER_SCOPE_SENTINEL_UUID`), so two global rows collide.
	// - `role_grant_offer_pending_unique` admits one pending offer per
	//   `(to_account, role, scope_kind, scope, from_actor)`: grantors coexist (two
	//   teachers may each offer a student the same role at one scope), and a
	//   grantor's re-offer upserts its pending row.
	// - `role_grant_offer_inbox` serves an account's pending offers, soonest expiry
	//   first. No index covers `to_actor_id`, which no query filters on.
	// - The constraint is added in a `DO` block whose handler swallows
	//   `duplicate_object`: a duplicate caught in the host language would already
	//   have aborted the chain's transaction. PostgreSQL, PGlite and pglet run it.
	{
		name: 'role_grant_offer_and_scoped_role_grants',
		sql: AUTH_MIGRATION_SQL.role_grant_offer_and_scoped_role_grants
	},
	// Per-credential token scoping — `api_token.scope JSONB NOT NULL`.
	//
	// Three statements, and the middle one is the whole compatibility story:
	//
	// 1. Add the column nullable, so the ALTER is instant on a populated table.
	// 2. Backfill every pre-existing token as full authority, flagged
	//    `grandfathered` — tokens minted before scoping existed keep working,
	//    but the debt is a *value in the row*, not an absence. That distinction
	//    is the point: it stays distinguishable from a deliberately minted full
	//    token, so the list can label it and an operator can count what needs
	//    re-minting.
	// 3. `SET NOT NULL`, which is what makes "unscoped" unrepresentable from
	//    here on. A missing scope would be a permissive default; after this
	//    statement the database cannot hold one.
	//
	// The backfilled literal is pinned by the Rust twin's migration test —
	// `parse_token_scope` is fail-closed, so a drift between this literal and
	// the parser stops every pre-scoping token loudly rather than widening it.
	{ name: 'api_token_scope', sql: AUTH_MIGRATION_SQL.api_token_scope },
	// Index the column every bearer request looks up.
	//
	// `full_auth_schema` indexes `api_token(account_id)` and nothing else, so
	// `query_validate_api_token`'s `WHERE token_hash = $1` — the lookup on the
	// hot path of *every* bearer-authenticated request, valid or not — has been
	// a sequential scan since the table shipped. The asymmetry is accidental:
	// `auth_session` gets the same access pattern for free because its session
	// hash *is* the primary key.
	//
	// UNIQUE rather than a plain index, because both spines resolve a token with
	// an at-most-one read (`query_one` / `query_opt`). Two rows sharing a hash
	// would mean the two impls could silently disagree about which credential
	// answered; the constraint makes that unrepresentable instead of merely
	// improbable. It also asserts something about blake3 over 256 random bits: if it
	// ever fails on a live database, find out why two rows collided rather than
	// relax the index.
	{
		name: 'api_token_hash_unique_index',
		sql: AUTH_MIGRATION_SQL.api_token_hash_unique_index
	},
	// The GIN the per-cell audit timeline assumes.
	//
	// `full_auth_schema` ships only btree indexes (seq, account, event_type,
	// targets), but `db/cell_audit_queries.ts` reconstructs the per-cell
	// timeline by OR-ing `metadata @> '{...}'::jsonb` containment clauses —
	// sequential scans without this index, degrading with audit volume.
	//
	// `jsonb_path_ops` rather than the default `jsonb_ops`: it serves exactly
	// the `@>` containment operator these queries use, with a smaller, faster
	// index. Server PG and PGlite honor the opclass; PG-compatible engines
	// without operator classes parse and ignore it, serving `@>` from their
	// generic GIN.
	{
		name: 'audit_log_metadata_gin_index',
		sql: AUTH_MIGRATION_SQL.audit_log_metadata_gin_index
	},
	// Drops `auth_session.last_seen_at`. The session lifetime is a hard cap
	// set at mint — nothing updates the column post-mint on either spine, so
	// it always equalled `created_at` (a decorative false signal the UIs
	// stopped showing when the listings re-sorted by `created_at`).
	{ name: 'drop_session_last_seen_at', sql: AUTH_MIGRATION_SQL.drop_session_last_seen_at },
	// The expiry-audit stamp that makes the offer sweep idempotent.
	//
	// An expired pending offer has no terminal state — expiry is computed from
	// `expires_at`, never written — so without a stamp every
	// `cleanup_expired_role_grant_offers` run re-audited every expired offer.
	// The sweep now claims rows by setting `expire_audited_at` in the same
	// transaction as their `role_grant_offer_expire` audit rows, so each expiry
	// is audited exactly once and concurrent sweeps claim disjoint rows.
	//
	// Not a lifecycle state: the column stays out of the
	// `role_grant_offer_single_terminal` CHECK and the pending predicate, and
	// off the wire. A re-offer of a stamped row clears it (the create upsert),
	// so the refreshed offer's own expiry is audited too. The partial index
	// serves exactly the sweep's claim predicate. No backfill: an offer that expired
	// before this entry is audited on the first sweep after it.
	{
		name: 'role_grant_offer_expire_audited_at',
		sql: AUTH_MIGRATION_SQL.role_grant_offer_expire_audited_at
	},
	// Every `account.username` lowercase, as `Username` canonicalizes every
	// name production creates, so the wire's username (`UsernameCanonical`)
	// is the stored one and the case-insensitive unique index reads the same
	// value as the column.
	//
	// `ADD CONSTRAINT … CHECK` validates the rows already there: a database
	// holding a username with an uppercase letter (one written outside the
	// creation paths, by hand or by a harness) fails the migration on
	// `check_violation`, and the chain's transaction rolls back. Lowercase
	// those rows (`UPDATE account SET username = lower(username)`, which the
	// unique index on `LOWER(username)` keeps from colliding) and migrate
	// again. A `DO` block makes a re-run a no-op, as for
	// `role_grant_scope_kind_paired`.
	{
		name: 'account_username_lowercase',
		sql: AUTH_MIGRATION_SQL.account_username_lowercase
	},
	// The provenance stamps carry no foreign key: `actor.updated_by` /
	// `deleted_by`, `role_grant.granted_by` / `revoked_by` and
	// `role_grant.source_offer_id`.
	//
	// A stamp records who did a thing; nothing authorizes on it, so it keeps the
	// id it was written with after its actor (or offer) is purged, as
	// `audit_log`'s identity columns and `account`'s stamps do. With the foreign
	// key, a purge's cascade wrote other accounts' rows (`ON DELETE SET NULL`)
	// in whatever order its plan walked them, and a write stamping an actor
	// being purged waited on that actor's row while holding the row the cascade
	// needed next: a deadlock. Without it, the cascade never writes a stamp and
	// a stamp write takes no lock on its actor. The references that carry
	// meaning keep theirs: every `actor_id` and `account_id`, an offer's
	// parties, an invite's issuer. The constraints carry
	// their default names (`<table>_<column>_fkey`).
	{
		name: 'drop_provenance_stamp_foreign_keys',
		sql: AUTH_MIGRATION_SQL.drop_provenance_stamp_foreign_keys
	},
	// Serves the audit retention sweep (`cleanup_expired_audit_log`), which
	// deletes one outcome's rows older than its retention, oldest first, in
	// bounded batches — without it each batch scans the whole log. A plain
	// `CREATE INDEX` holds a SHARE lock on `audit_log` until the migration
	// chain commits, blocking audit inserts (logins included) meanwhile; on a
	// large log or a live shared database, build it out of band first —
	// `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_audit_log_outcome_created_at
	// ON audit_log (outcome, created_at)`, then check `pg_index.indisvalid` —
	// and this is a no-op.
	{ name: 'audit_log_retention_index', sql: AUTH_MIGRATION_SQL.audit_log_retention_index }
];

/**
 * Pre-composed migration namespace for auth tables — the spine's own (see
 * `create_spine_migration_namespace`).
 */
export const AUTH_MIGRATION_NS: MigrationNamespace = create_spine_migration_namespace(
	AUTH_MIGRATION_NAMESPACE,
	AUTH_MIGRATIONS
);
