/**
 * Auth schema migrations: the ordered chain that creates and changes the fuz
 * identity tables, run by `run_migrations` under the reserved namespace
 * `'fuz_auth'`. Each entry's SQL is `auth/migrations/<name>.sql`, imported through
 * the generated `auth/auth_migration_sql.ts`.
 *
 * **The released chain is frozen: every schema change ships as an appended
 * migration.** Never edit, rename, reorder, or re-purpose an entry of
 * `AUTH_MIGRATIONS`. A database that has recorded a migration as applied never
 * runs it again, so an edit to its body doesn't land there. Where the row holds
 * the entry's checksum, the next boot refuses (`checksum-mismatch`), even when
 * only an SQL comment changed. On a row without one the runner can't tell, and
 * the database silently keeps the old shape: the `deleted_at` / `deleted_by`
 * soft-delete columns were once added to `full_auth_schema` this way, an older
 * deployed database never got them, and every login broke.
 *
 * Add a column as a new entry with idempotent DDL, so a fresh database and an old
 * one end in the same shape:
 *
 * ```sql
 * -- auth/migrations/account_display_name.sql
 * ALTER TABLE account ADD COLUMN IF NOT EXISTS display_name TEXT;
 * ```
 *
 * The `/ready` schema-drift probe (`db/schema_ready.ts`) is the net under the
 * rule: it fails a deploy whose live database is missing a column the code
 * expects.
 *
 * Migrations are forward-only (no down). A dev or test database with no data to
 * keep may be dropped and bootstrapped again.
 *
 * **Every entry is twinned on the Rust spine** (`fuz_auth/src/migrations.rs`), its
 * name and its SQL text byte for byte, so either implementation can run over one
 * database. Append on both sides in the same change. The SQL files hold only the
 * comments their statements need; why an entry exists is documented here.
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
	//   match. It needs `text_pattern_ops` for that, unless the database's collation
	//   is `C`.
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
	//   first.
	// - `role_grant_scope_kind_paired` is added in a `DO` block whose handler
	//   swallows `duplicate_object`: a duplicate caught in the host language would
	//   already have aborted the chain's transaction.
	{
		name: 'role_grant_offer_and_scoped_role_grants',
		sql: AUTH_MIGRATION_SQL.role_grant_offer_and_scoped_role_grants
	},
	// Per-credential token scoping: `api_token.scope JSONB NOT NULL`.
	//
	// 1. The column is added nullable, so the `ALTER` is instant on a populated
	//    table.
	// 2. Every token already there is backfilled as full authority, flagged
	//    `grandfathered`: it keeps working, and stays distinguishable from a
	//    deliberately minted full token, so the token list can label it and an
	//    operator can count what needs re-minting.
	// 3. `SET NOT NULL` makes "unscoped" unrepresentable from here on.
	//
	// `parse_token_scope` is fail-closed, so a drift between the backfilled literal
	// and the parser would stop every such token.
	{ name: 'api_token_scope', sql: AUTH_MIGRATION_SQL.api_token_scope },
	// Indexes the column every bearer request looks up, which `full_auth_schema`
	// leaves unindexed.
	//
	// UNIQUE because both spines resolve a token with an at-most-one read: two rows
	// sharing a hash would let the two disagree about which credential answered. If
	// it ever fails on a live database, find out why two rows collided rather than
	// relax the index.
	{
		name: 'api_token_hash_unique_index',
		sql: AUTH_MIGRATION_SQL.api_token_hash_unique_index
	},
	// GIN on `audit_log.metadata`, which the per-cell audit timeline's
	// `metadata @>` containment queries (`db/cell_audit_queries.ts`) read.
	//
	// `jsonb_path_ops` serves `@>` with a smaller, faster index than the default
	// `jsonb_ops`.
	{
		name: 'audit_log_metadata_gin_index',
		sql: AUTH_MIGRATION_SQL.audit_log_metadata_gin_index
	},
	// Drops `auth_session.last_seen_at`. A session's lifetime is a hard cap set at
	// mint and nothing updated the column after it, so it always equaled
	// `created_at`.
	{ name: 'drop_session_last_seen_at', sql: AUTH_MIGRATION_SQL.drop_session_last_seen_at },
	// The claim stamp that keeps the offer sweep from auditing an expiry twice, and
	// the partial index serving the sweep's claim.
	//
	// An expired pending offer has no terminal state (expiry is computed from
	// `expires_at`, never written), so `cleanup_expired_role_grant_offers` claims
	// rows by setting `expire_audited_at` in the transaction of their
	// `role_grant_offer_expire` audit rows, and concurrent sweeps claim disjoint
	// rows.
	//
	// It is no lifecycle state: the column stays out of the
	// `role_grant_offer_single_terminal` CHECK, the pending predicate and the wire.
	// A re-offer clears it, so the refreshed offer's own expiry is audited too. An
	// expiry that no sweep reached before the re-offer is never audited. There is no
	// backfill: an offer that expired before this entry is audited on the first
	// sweep after it.
	{
		name: 'role_grant_offer_expire_audited_at',
		sql: AUTH_MIGRATION_SQL.role_grant_offer_expire_audited_at
	},
	// Every `account.username` lowercase, as `Username` canonicalizes the names the
	// creation paths store, so the case-insensitive unique index reads the same
	// value as the column.
	//
	// `ADD CONSTRAINT … CHECK` validates the rows already there: a database holding
	// a username with an uppercase letter (written outside the creation paths, by
	// hand or by a harness) fails the migration on `check_violation`, and the
	// chain's transaction rolls back. Lowercase those rows
	// (`UPDATE account SET username = lower(username)`, which the unique index on
	// `LOWER(username)` keeps from colliding) and migrate again.
	{
		name: 'account_username_lowercase',
		sql: AUTH_MIGRATION_SQL.account_username_lowercase
	},
	// Drops the foreign keys of the provenance stamps: `actor.updated_by` /
	// `deleted_by`, `role_grant.granted_by` / `revoked_by` and
	// `role_grant.source_offer_id`.
	//
	// A stamp records who did a thing, so it keeps the id it was written with after
	// its actor (or offer) is purged, as `audit_log`'s identity columns and
	// `account`'s stamps do. With the foreign key, a purge's cascade wrote other
	// accounts' rows (`ON DELETE SET NULL`) in whatever order its plan walked them,
	// and a write stamping an actor being purged waited on that actor's row while
	// holding the row the cascade needed next: a deadlock.
	{
		name: 'drop_provenance_stamp_foreign_keys',
		sql: AUTH_MIGRATION_SQL.drop_provenance_stamp_foreign_keys
	},
	// Serves the audit retention sweep (`cleanup_expired_audit_log`), which deletes
	// one outcome's rows older than its retention, oldest first, in bounded batches.
	// Without it each batch scans the whole log.
	//
	// A plain `CREATE INDEX` holds a SHARE lock on `audit_log` until the migration
	// chain commits, blocking audit inserts (logins included) meanwhile. On a large
	// log or a live shared database, build it out of band first with
	// `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_audit_log_outcome_created_at ON audit_log (outcome, created_at)`,
	// then check `pg_index.indisvalid`, and this entry is a no-op.
	{ name: 'audit_log_retention_index', sql: AUTH_MIGRATION_SQL.audit_log_retention_index },
	// Drops the foreign keys of three more columns that record who or what:
	// `invite.created_by` / `claimed_by` and `role_grant_offer.resulting_role_grant_id`.
	// They keep their id once it names nobody, for the reasons on
	// `drop_provenance_stamp_foreign_keys`. The offer's key also refused a delete of
	// an accepted offer's grant alone, since `ON DELETE SET NULL` broke
	// `role_grant_offer_role_grant_iff_accepted`.
	{
		name: 'drop_invite_and_offer_stamp_foreign_keys',
		sql: AUTH_MIGRATION_SQL.drop_invite_and_offer_stamp_foreign_keys
	}
];

/**
 * The auth tables' migration chain, for `run_migrations`. Its reserved name is admitted
 * because `create_spine_migration_namespace` built it.
 */
export const AUTH_MIGRATION_NS: MigrationNamespace = create_spine_migration_namespace(
	AUTH_MIGRATION_NAMESPACE,
	AUTH_MIGRATIONS
);
