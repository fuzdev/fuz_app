/**
 * Auth schema migrations.
 *
 * Ordered list of `{name, up}` migrations for the fuz identity system tables.
 * Consumed by `run_migrations` with namespace `'fuz_auth'`.
 *
 * **The released chain is frozen — every schema change ships as an appended
 * migration.** Once a consumer holds a long-lived production database, an
 * already-bootstrapped DB has recorded the existing migrations as applied, so
 * editing a released migration's body in place is a silent no-op there: the
 * `CREATE TABLE IF NOT EXISTS` doesn't re-run, the runner sees nothing new,
 * and the new column never lands — a silent, total auth outage. (The
 * `deleted_at` / `deleted_by` soft-delete columns were added to v0's base DDL
 * this way; an older deployed DB never got them and every login broke.) So:
 * never edit, rename, reorder, or re-purpose an entry in `AUTH_MIGRATIONS`
 * below. Add every additive change as a NEW appended entry using idempotent
 * `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` — a fresh bootstrap and an old
 * deployed DB then converge on the same shape:
 *
 * ```ts
 * // v2: add display_name to account
 * {
 *   name: 'account_display_name',
 *   up: async (db) => {
 *     await db.query('ALTER TABLE account ADD COLUMN IF NOT EXISTS display_name TEXT');
 *   },
 * },
 * ```
 *
 * The `/ready` schema-drift probe (`db/schema_ready.ts`) is the runtime net:
 * it fails the deploy loud when a live DB is missing a column the running code
 * expects, rather than letting auth break silently. Discipline prevents the
 * drift; the probe catches a lapse before cutover.
 *
 * Migrations are forward-only (no down). Use `IF NOT EXISTS` / `IF EXISTS`
 * for DDL safety. The `name` appears in error messages on failure. Dev/test
 * DBs (no long-lived data) may still drop + re-bootstrap freely on a break —
 * the freeze is the contract for the deployed chain, not local iteration.
 *
 * **Every entry is twinned on the Rust spine** (`fuz_auth/src/migrations.rs`),
 * and the two names must match byte for byte: the `_testing_migration_tracker`
 * parity gate compares the `(namespace, name, sequence)` rows both spines
 * record, and a divergence there breaks the swap-freely invariant (a consumer
 * pointing either implementation at one database). Append on both sides in the
 * same change, so no entry below repeats the rule.
 *
 * @module
 */

import {
	ACCOUNT_SCHEMA,
	ACCOUNT_EMAIL_INDEX,
	ACCOUNT_USERNAME_CI_INDEX,
	ACTOR_SCHEMA,
	ACTOR_INDEX,
	ACTOR_NAME_LOWER_INDEX,
	ROLE_GRANT_SCHEMA,
	ROLE_GRANT_INDEXES,
	AUTH_SESSION_SCHEMA,
	AUTH_SESSION_INDEXES,
	API_TOKEN_SCHEMA,
	API_TOKEN_INDEX,
	BOOTSTRAP_LOCK_SCHEMA,
	BOOTSTRAP_LOCK_SEED,
	INVITE_SCHEMA,
	INVITE_INDEXES,
	APP_SETTINGS_SCHEMA,
	APP_SETTINGS_SEED
} from './auth_ddl.ts';
import { AUDIT_LOG_SCHEMA, AUDIT_LOG_INDEXES } from './audit_log_ddl.ts';
import {
	ROLE_GRANT_OFFER_SCHEMA,
	ROLE_GRANT_OFFER_PENDING_UNIQUE_INDEX,
	ROLE_GRANT_OFFER_INBOX_INDEX,
	ROLE_GRANT_OFFER_SCOPE_SENTINEL_UUID,
	ROLE_GRANT_OFFER_SCOPE_KIND_GLOBAL_TOKEN
} from './role_grant_offer_ddl.ts';
import type { Db } from '../db/db.ts';
import {
	create_spine_migration_namespace,
	type Migration,
	type MigrationNamespace
} from '../db/migrate.ts';

/** Namespace identifier for fuz_app auth migrations. */
const AUTH_MIGRATION_NAMESPACE = 'fuz_auth';

/**
 * The statements of the `drop_provenance_stamp_foreign_keys` migration: the
 * foreign keys of the provenance stamps, by their default names
 * (`<table>_<column>_fkey`, the same on both spines). Statement for statement
 * the Rust spine's `drop_provenance_stamp_foreign_keys.sql`.
 */
const DROP_PROVENANCE_STAMP_FOREIGN_KEYS: ReadonlyArray<string> = [
	'ALTER TABLE actor DROP CONSTRAINT IF EXISTS actor_updated_by_fkey',
	'ALTER TABLE actor DROP CONSTRAINT IF EXISTS actor_deleted_by_fkey',
	'ALTER TABLE role_grant DROP CONSTRAINT IF EXISTS role_grant_granted_by_fkey',
	'ALTER TABLE role_grant DROP CONSTRAINT IF EXISTS role_grant_revoked_by_fkey',
	'ALTER TABLE role_grant DROP CONSTRAINT IF EXISTS role_grant_source_offer_id_fkey'
];

/**
 * Auth schema migrations in order.
 *
 * - v0: Full auth schema — account (with email_verified), actor, role_grant,
 *   auth_session, api_token, audit_log (with seq), bootstrap_lock, invite,
 *   app_settings, plus all indexes and seeds.
 * - v1: `role_grant_offer` table for consentful grants; adds `scope_id` /
 *   `scope_kind` / `source_offer_id` / `revoked_reason` to `role_grant` and
 *   swaps the `(actor_id, role)` partial unique index for a scope-aware
 *   variant using the index-side `'GLOBAL'` token + all-zeros sentinel
 *   UUID. The `(scope_kind, scope_id)` pair is enforced paired-null by
 *   `role_grant_scope_kind_paired` / `role_grant_offer_scope_kind_paired` CHECK
 *   constraints — both null for global, both non-null for scoped. The
 *   `role_grant_offer` table carries a `superseded_at` terminal state; its
 *   partial unique index is scoped by
 *   `(to_account, role, scope_kind, scope, from_actor)` so multiple
 *   grantors may coexist. `scope_kind` is informative-only in v1
 *   (registry-membership validation against `create_scope_kind_registry`);
 *   v2 may add INSERT-time `(role, scope_kind)` enforcement.
 */
const AUTH_MIGRATIONS: Array<Migration> = [
	// v0: full auth schema (frozen — never edit this body; see module doc)
	{
		name: 'full_auth_schema',
		up: async (db: Db): Promise<void> => {
			await db.query(ACCOUNT_SCHEMA);
			await db.query(ACCOUNT_EMAIL_INDEX);
			await db.query(ACCOUNT_USERNAME_CI_INDEX);
			await db.query(ACTOR_SCHEMA);
			await db.query(ACTOR_INDEX);
			await db.query(ACTOR_NAME_LOWER_INDEX);
			await db.query(ROLE_GRANT_SCHEMA);
			for (const sql of ROLE_GRANT_INDEXES) {
				await db.query(sql);
			}
			await db.query(AUTH_SESSION_SCHEMA);
			for (const sql of AUTH_SESSION_INDEXES) {
				await db.query(sql);
			}
			await db.query(API_TOKEN_SCHEMA);
			await db.query(API_TOKEN_INDEX);
			await db.query(AUDIT_LOG_SCHEMA);
			for (const sql of AUDIT_LOG_INDEXES) {
				await db.query(sql);
			}
			await db.query(BOOTSTRAP_LOCK_SCHEMA);
			await db.query(BOOTSTRAP_LOCK_SEED);
			await db.query(INVITE_SCHEMA);
			for (const sql of INVITE_INDEXES) {
				await db.query(sql);
			}
			await db.query(APP_SETTINGS_SCHEMA);
			await db.query(APP_SETTINGS_SEED);
		}
	},
	// v1: consentful role_grants — role_grant_offer table + scoped role_grants
	{
		name: 'role_grant_offer_and_scoped_role_grants',
		up: async (db: Db): Promise<void> => {
			await db.query(ROLE_GRANT_OFFER_SCHEMA);
			await db.query(ROLE_GRANT_OFFER_PENDING_UNIQUE_INDEX);
			await db.query(ROLE_GRANT_OFFER_INBOX_INDEX);
			await db.query('ALTER TABLE role_grant ADD COLUMN IF NOT EXISTS scope_id UUID NULL');
			await db.query('ALTER TABLE role_grant ADD COLUMN IF NOT EXISTS scope_kind TEXT NULL');
			await db.query(
				'ALTER TABLE role_grant ADD COLUMN IF NOT EXISTS source_offer_id UUID NULL REFERENCES role_grant_offer(id) ON DELETE SET NULL'
			);
			await db.query('ALTER TABLE role_grant ADD COLUMN IF NOT EXISTS revoked_reason TEXT NULL');
			// Paired-null CHECK on `(scope_kind, scope_id)` — both null encodes
			// the global case; both non-null encodes a scoped grant. Idempotent
			// across migration re-runs without PL/pgSQL: probe
			// `information_schema.table_constraints`, then add only if absent
			// (Postgres has no `ADD CONSTRAINT IF NOT EXISTS` for CHECK). A plain
			// `try { ADD } catch (dup)` is unusable here — the migration runs in a
			// chain transaction, so a caught duplicate-object error would abort it.
			// Backend-portable: server PG, PGlite, and pglet all expose the view.
			const scope_pair_check = await db.query(
				`SELECT 1 FROM information_schema.table_constraints
				 WHERE table_schema = 'public'
				   AND table_name = 'role_grant'
				   AND constraint_name = 'role_grant_scope_kind_paired'`
			);
			if (scope_pair_check.length === 0) {
				await db.query(`ALTER TABLE role_grant
					ADD CONSTRAINT role_grant_scope_kind_paired
					CHECK ((scope_kind IS NULL) = (scope_id IS NULL))`);
			}
			// Swap the (actor_id, role) partial unique for a scope-aware variant.
			// Existing rows have `scope_id = NULL` (and `scope_kind = NULL` per
			// the pair invariant) and collapse to the index-side `'GLOBAL'`
			// token + all-zeros sentinel UUID.
			await db.query('DROP INDEX IF EXISTS role_grant_actor_role_active_unique');
			await db.query('DROP INDEX IF EXISTS role_grant_actor_role_scope_active_unique');
			await db.query(
				`CREATE UNIQUE INDEX IF NOT EXISTS role_grant_actor_role_scope_active_unique
				   ON role_grant (
				     actor_id,
				     role,
				     COALESCE(scope_kind, '${ROLE_GRANT_OFFER_SCOPE_KIND_GLOBAL_TOKEN}'),
				     COALESCE(scope_id, '${ROLE_GRANT_OFFER_SCOPE_SENTINEL_UUID}'::uuid)
				   )
				   WHERE revoked_at IS NULL`
			);
			await db.query(
				`CREATE INDEX IF NOT EXISTS role_grant_scope_active
				   ON role_grant (actor_id, role, scope_id)
				   WHERE revoked_at IS NULL`
			);
		}
	},
	// v2: per-credential token scoping — `api_token.scope JSONB NOT NULL`.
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
	//    here on. A missing scope is exactly the permissive default that made
	//    the 2026-02 `scope` column a false promise; after this statement the
	//    database cannot hold one.
	//
	// The backfilled literal is pinned by the Rust twin's migration test —
	// `parse_token_scope` is fail-closed, so a drift between this literal and
	// the parser stops every pre-scoping token loudly rather than widening it.
	{
		name: 'api_token_scope',
		up: async (db: Db): Promise<void> => {
			await db.query('ALTER TABLE api_token ADD COLUMN IF NOT EXISTS scope JSONB');
			await db.query(
				`UPDATE api_token
				    SET scope = '{"version":1,"kind":"full","grandfathered":true}'::jsonb
				  WHERE scope IS NULL`
			);
			await db.query('ALTER TABLE api_token ALTER COLUMN scope SET NOT NULL');
		}
	},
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
	// improbable.
	{
		name: 'api_token_hash_unique_index',
		up: async (db: Db): Promise<void> => {
			await db.query(
				'CREATE UNIQUE INDEX IF NOT EXISTS idx_api_token_hash ON api_token(token_hash)'
			);
		}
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
		up: async (db: Db): Promise<void> => {
			await db.query(
				'CREATE INDEX IF NOT EXISTS idx_audit_log_metadata ON audit_log USING gin (metadata jsonb_path_ops)'
			);
		}
	},
	// Drops `auth_session.last_seen_at`. The session lifetime is a hard cap
	// set at mint — nothing updates the column post-mint on either spine, so
	// it always equalled `created_at` (a decorative false signal the UIs
	// stopped showing when the listings re-sorted by `created_at`).
	{
		name: 'drop_session_last_seen_at',
		up: async (db: Db): Promise<void> => {
			await db.query('ALTER TABLE auth_session DROP COLUMN IF EXISTS last_seen_at');
		}
	},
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
	// serves exactly the sweep's claim predicate.
	{
		name: 'role_grant_offer_expire_audited_at',
		up: async (db: Db): Promise<void> => {
			await db.query(
				'ALTER TABLE role_grant_offer ADD COLUMN IF NOT EXISTS expire_audited_at TIMESTAMPTZ NULL'
			);
			await db.query(`CREATE INDEX IF NOT EXISTS role_grant_offer_expire_sweep
  ON role_grant_offer (expires_at)
  WHERE accepted_at IS NULL
    AND declined_at IS NULL
    AND retracted_at IS NULL
    AND superseded_at IS NULL
    AND expire_audited_at IS NULL`);
		}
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
	// again. Idempotent without PL/pgSQL, as `role_grant_scope_kind_paired`:
	// probe `information_schema.table_constraints`, then add only if absent.
	{
		name: 'account_username_lowercase',
		up: async (db: Db): Promise<void> => {
			const existing = await db.query(
				`SELECT 1 FROM information_schema.table_constraints
				 WHERE table_schema = 'public'
				   AND table_name = 'account'
				   AND constraint_name = 'account_username_lowercase'`
			);
			if (existing.length === 0) {
				await db.query(`ALTER TABLE account
					ADD CONSTRAINT account_username_lowercase
					CHECK (username = lower(username))`);
			}
		}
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
	// parties, an invite's issuer. `IF EXISTS`, so a re-run is a no-op.
	{
		name: 'drop_provenance_stamp_foreign_keys',
		up: async (db: Db): Promise<void> => {
			for (const sql of DROP_PROVENANCE_STAMP_FOREIGN_KEYS) {
				await db.query(sql);
			}
		}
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
	{
		name: 'audit_log_retention_index',
		up: async (db: Db): Promise<void> => {
			await db.query(
				'CREATE INDEX IF NOT EXISTS idx_audit_log_outcome_created_at ON audit_log (outcome, created_at)'
			);
		}
	}
];

/**
 * Pre-composed migration namespace for auth tables — the spine's own (see
 * `create_spine_migration_namespace`).
 */
export const AUTH_MIGRATION_NS: MigrationNamespace = create_spine_migration_namespace(
	AUTH_MIGRATION_NAMESPACE,
	AUTH_MIGRATIONS
);
