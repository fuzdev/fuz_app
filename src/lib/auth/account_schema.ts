/**
 * Auth entity types and client-safe schemas.
 *
 * Defines the runtime types for the fuz identity system:
 * `Account`, `AccountRow`, `AccountWithPasswordHash`, `Actor`, `RoleGrant`,
 * `AuthSession`, and `ApiToken`.
 *
 * Identifier primitives (`Username`, `UsernameProvided`, `Email`) and the
 * request-contract primitive `ActingActor` live in `primitive_schemas.ts` —
 * they're general validator shapes that don't depend on the auth domain.
 * `ActingActor` pairs with `RouteAuth` in `http/auth_shape.ts`:
 * `auth.actor !== 'none'` ⟺ input declares `acting?: ActingActor`.
 *
 * The wire schemas are `@fuzdev/fuz_schema` schemas, `SessionId` among them.
 *
 * DDL lives in `auth/auth_ddl.ts`; role system in `auth/role_schema.ts`.
 * See docs/identity.md for design rationale.
 *
 * @module
 */

import { meta } from '@fuzdev/fuz_schema/meta.ts';
import {
	array,
	boolean,
	brand,
	nullable,
	object,
	string,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';

import {
	Blake3Hash,
	Email,
	Timestamp,
	UsernameCanonical,
	Uuid,
	type Username
} from '../primitive_schemas.ts';
import { RoleName } from './role_schema.ts';
import { ScopeKindName } from './scope_kind_schema.ts';
import { ApiTokenId } from './api_token.ts';
import type { ListPageCursorGrammar } from '../db/list_page.ts';

import { is_iso8601_seconds_live } from '../timestamp.ts';

// Types

/**
 * Account — authentication identity. You log in as an account.
 *
 * The row without `password_hash`: no account read returns the hash but
 * the login lookup (`AccountWithPasswordHash`), so a handler holding an
 * account has none to leak.
 */
export interface Account {
	id: Uuid;
	username: Username;
	email: Email | null;
	email_verified: boolean;
	created_at: string;
	created_by: Uuid | null;
	updated_at: string;
	updated_by: Uuid | null;
	/**
	 * Soft-delete tombstone. Non-null means the account is deleted
	 * (`delete` = soft); auth resolution treats it as absent. A hard
	 * `purge` removes the row entirely. See `auth/account_queries.ts`.
	 */
	deleted_at: string | null;
	/**
	 * Actor that performed the soft-delete (initiator: self / admin /
	 * keeper). Paired with `deleted_at`, mirroring `role_grant`'s
	 * `revoked_at` / `revoked_by`. Plain UUID (no FK, like
	 * `created_by` / `updated_by` on this table).
	 */
	deleted_by: Uuid | null;
}

/**
 * The account a request context holds — the identity pair, no more, so a
 * handler reading `ctx.auth.account` holds no secret and no audit column.
 * What `query_account_by_id` reads, and every credential leg through it.
 * Twin of the Rust `fuz_auth::AccountRow`.
 */
export interface AccountRow {
	id: Uuid;
	username: Username;
}

/**
 * The login lookup's row — the one account read that carries the
 * password hash (`query_account_with_password_hash`). Twin of the Rust
 * `fuz_auth::AccountWithPasswordHash`.
 */
export interface AccountWithPasswordHash {
	id: Uuid;
	username: Username;
	password_hash: string;
}

/**
 * Account without sensitive fields, scoped to the authenticated user's own
 * session. What `query_account_summary` reads.
 */
export interface SessionAccount {
	id: Uuid;
	username: Username;
	email: Email | null;
	email_verified: boolean;
	created_at: string;
}

/** Actor — the entity that acts. Owns cells, holds role_grants, appears in audit trails. */
export interface Actor {
	id: Uuid;
	account_id: Uuid;
	name: string;
	created_at: string;
	updated_at: string | null;
	updated_by: Uuid | null;
	/** Soft-delete tombstone — set alongside the owning account's soft-delete. */
	deleted_at: string | null;
	/** Actor that performed the soft-delete. Paired with `deleted_at`. */
	deleted_by: Uuid | null;
}

/**
 * Maximum length of the optional free-form `revoked_reason` attached to a
 * revoked role_grant. Bounds the value at the schema layer so both the admin
 * input (when the route surfaces a reason field) and the revokee-facing
 * `role_grant_revoked` WS notification validate against the same ceiling.
 * Counted in UTF-16 code units.
 */
export const ROLE_GRANT_REVOKED_REASON_LENGTH_MAX = 500;

/** Role grant — time-bounded, revocable grant of a role to an actor. */
export interface RoleGrant {
	id: Uuid;
	actor_id: Uuid;
	role: string;
	/**
	 * Machine-readable kind tag for the polymorphic `scope_id`. Paired-null
	 * with `scope_id` per the `role_grant_scope_kind_paired` CHECK: both null
	 * (global) or both non-null (scoped). Consumer-declared via
	 * `create_scope_kind_registry(...)`; v1 keeps validation registry-membership
	 * only, with no INSERT-time `(role, scope_kind)` enforcement.
	 */
	scope_kind: string | null;
	/** Resource scope this grant applies to (e.g. a classroom id). `null` for global role_grants. */
	scope_id: Uuid | null;
	created_at: string;
	expires_at: string | null;
	revoked_at: string | null;
	revoked_by: Uuid | null;
	/** Optional free-form reason attached on revoke (rides on the `role_grant_revoked` WS notification to the revokee). */
	revoked_reason: string | null;
	granted_by: Uuid | null;
	/** Offer that produced this role_grant (set by `query_accept_offer`). `null` for direct grants. */
	source_offer_id: Uuid | null;
}

/**
 * Whether a role grant is live, from its wire fields — not revoked, and not
 * past `expires_at`.
 *
 * The client's predicate, over the grants a client holds (`AuthState`, an
 * admin listing row). The server never asks it: every `role_grant` a request
 * context holds came through `query_role_grant_find_active_for_actor`, whose
 * `role_grant_active_sql` predicate (`auth/role_grant_sql.ts`) decides
 * expiry on the database's clock on both spines, and a mutation's pre-commit
 * reconfirm (`confirm_role_grants_active`) refuses a grant revoked before
 * its commit or expired before its transaction began. The Rust twin's in-memory `RoleGrantRow` carries no timestamps.
 *
 * `expires_at` arrives second-truncated, so the expiry check is
 * `is_iso8601_seconds_live` (`timestamp.ts`): it admits through the end of
 * the second the stamp names, so the predicate can never report a grant
 * expired *before* the SQL gate would — a bare `expires_at > now` would deny
 * an admitted grant for up to a second.
 *
 * @param p - the grant's revocation + expiry fields
 * @param now - current time (defaults to `new Date()`, pass for testability and hot-path efficiency)
 * @returns `true` when the grant is neither revoked nor expired
 */
export const is_role_grant_active = (
	p: { revoked_at?: string | null; expires_at: string | null },
	now: Date = new Date()
): boolean =>
	!p.revoked_at && (!p.expires_at || is_iso8601_seconds_live(p.expires_at, now.getTime()));

/**
 * Whether `role_grants` holds a live global grant of `role` — `scope_id` is
 * `null` and the grant passes `is_role_grant_active`.
 *
 * This is the question a role gate asks. A scoped grant confers its role on
 * one resource only, and a scoped grant of a builtin role (`admin`, `keeper`)
 * confers nothing, so matching on the role name alone would read a grant for
 * one resource as authority everywhere. Server-side the same rule is
 * `has_scoped_role(ctx, role, null)` over a request context and
 * `query_account_has_global_role` in SQL; this is the form for a bare list of
 * grants — `AuthState.role_grants`, an admin listing row.
 *
 * The scope match is `scope_id === null`, so a grant decoded without the
 * field is not read as global. Client-side the answer shapes the UI and
 * nothing else: the server re-checks every request.
 *
 * @param role_grants - the grants to search, e.g. `AuthState.role_grants`
 * @param role - the role to check
 * @param now - current time (defaults to `new Date()`, pass for testability)
 * @returns `true` iff a live grant of `role` with no scope is present
 */
export const has_global_role = (
	role_grants: ReadonlyArray<{
		role: string;
		scope_id: string | null;
		revoked_at?: string | null;
		expires_at: string | null;
	}>,
	role: string,
	now: Date = new Date()
): boolean =>
	role_grants.some((p) => p.role === role && p.scope_id === null && is_role_grant_active(p, now));

/**
 * A session's storage key — the blake3 hash of its raw token, branded so a
 * bare `string` can't stand in for one. `Blake3Hash` (`primitive_schemas.ts`)
 * is the shape; this is the meaning. Mint only via `hash_session_token`, or a
 * parse of this schema at an external boundary.
 *
 * The raw token itself is never typed — it stays a `string` that exists only
 * long enough to be hashed.
 */
export const SessionId = brand(Blake3Hash, 'SessionId');
export type SessionId = Infer<typeof SessionId>;

/**
 * Server-side auth session row, keyed by blake3 hash of the session token.
 * The wire shape `AuthSessionJson` less `is_current`, which no column holds —
 * the session list computes it per request.
 */
export type AuthSession = Omit<AuthSessionJson, 'is_current'>;

/** API token for CLI/programmatic access. */
export interface ApiToken {
	id: string;
	account_id: Uuid;
	name: string;
	token_hash: string;
	expires_at: string | null;
	last_used_at: string | null;
	last_used_ip: string | null;
	created_at: string;
	/**
	 * The token's authority narrowing (`api_token.scope`, `NOT NULL`). Stored as
	 * JSONB; read back through `parse_token_scope`, which is fail-closed — an
	 * unreadable document refuses the credential rather than widening it.
	 */
	scope: unknown;
}

// Client-safe schemas — for route output validation and ActionSpec outputs.

/**
 * `SessionAccount` — account without sensitive fields, a `@fuzdev/fuz_schema`
 * schema. Its `username` is `UsernameCanonical`, the lowercase an account row
 * holds.
 */
export const SessionAccountJson = object({
	id: Uuid,
	username: UsernameCanonical,
	email: nullable(Email),
	email_verified: boolean,
	created_at: Timestamp
});
export type SessionAccountJson = Infer<typeof SessionAccountJson>;

/** `AuthSession` — id is the blake3 hash, safe for client. A `@fuzdev/fuz_schema` schema. */
export const AuthSessionJson = object({
	id: SessionId,
	account_id: Uuid,
	created_at: Timestamp,
	expires_at: Timestamp,
	is_current: meta(boolean, {
		description:
			'Whether this is the session the request authenticated with — `false` on every row for a non-session credential.'
	})
});
export type AuthSessionJson = Infer<typeof AuthSessionJson>;

/** Client-safe API token listing (excludes `token_hash`), a `@fuzdev/fuz_schema` schema. */
export const ClientApiTokenJson = object({
	id: ApiTokenId,
	account_id: Uuid,
	name: string,
	expires_at: nullable(Timestamp),
	last_used_at: nullable(Timestamp),
	last_used_ip: nullable(string),
	created_at: Timestamp,
	/**
	 * Human-readable scope label (`full` / `full (grandfathered)` /
	 * `N methods`). A label rather than the document so the list stays a display
	 * surface — nothing authorizes off this, and a grandfathered token reads
	 * differently from a deliberately-full one.
	 */
	scope: string
});
export type ClientApiTokenJson = Infer<typeof ClientApiTokenJson>;

/** The role_grant summary returned in admin account listings, a `@fuzdev/fuz_schema` schema. */
export const RoleGrantSummaryJson = object({
	id: Uuid,
	role: RoleName,
	scope_kind: nullable(ScopeKindName),
	scope_id: nullable(Uuid),
	created_at: Timestamp,
	expires_at: nullable(Timestamp),
	granted_by: nullable(Uuid)
});
export type RoleGrantSummaryJson = Infer<typeof RoleGrantSummaryJson>;

/** The actor summary returned in admin account listings, a `@fuzdev/fuz_schema` schema. */
export const ActorSummaryJson = object({
	id: Uuid,
	name: string
});
export type ActorSummaryJson = Infer<typeof ActorSummaryJson>;

/**
 * Admin-facing account data — `SessionAccountJson`'s entries with audit
 * fields, a `@fuzdev/fuz_schema` schema.
 */
export const AdminAccountJson = object({
	...SessionAccountJson.def,
	updated_at: Timestamp,
	updated_by: nullable(Uuid),
	/**
	 * Soft-delete tombstone, non-null when the account is deleted. Surfaced
	 * so the admin UI can mark tombstoned rows (shown only when the listing
	 * is requested with `include_deleted`) and offer reactivation via
	 * `account_undelete`. Active listings always carry `null` here.
	 */
	deleted_at: nullable(Timestamp)
});
export type AdminAccountJson = Infer<typeof AdminAccountJson>;

/**
 * A pending role_grant offer surfaced in admin account listings, a
 * `@fuzdev/fuz_schema` schema.
 *
 * Deliberately narrower than `RoleGrantOfferJson`: omits `message` and
 * `decline_reason` so cross-admin visibility of the listing does not expose
 * grantor-authored text that the audit log also withholds. Full offer
 * payloads remain available through the offer-specific RPC surface and the
 * audit log when admins need them.
 *
 * `from_username` is resolved server-side so multi-admin deployments can see
 * at a glance whose pending offer is blocking a "+ {role}" button; the
 * resolution runs inside the listing query's parallel batch.
 */
export const PendingOfferSummaryJson = object({
	id: Uuid,
	role: RoleName,
	scope_kind: nullable(ScopeKindName),
	scope_id: nullable(Uuid),
	from_actor_id: Uuid,
	from_username: string,
	created_at: Timestamp,
	expires_at: Timestamp
});
export type PendingOfferSummaryJson = Infer<typeof PendingOfferSummaryJson>;

/**
 * An admin account listing entry (account + actor + role_grants + pending
 * offers), a `@fuzdev/fuz_schema` schema.
 */
export const AdminAccountEntryJson = object({
	account: AdminAccountJson,
	actor: nullable(ActorSummaryJson),
	role_grants: array(RoleGrantSummaryJson),
	pending_offers: array(PendingOfferSummaryJson)
});
export type AdminAccountEntryJson = Infer<typeof AdminAccountEntryJson>;

// Input types

export interface CreateAccountInput {
	username: Username;
	password_hash: string;
	email?: Email | null;
}

export interface CreateRoleGrantInput {
	actor_id: Uuid;
	role: string;
	/**
	 * Machine-readable kind for the `scope_id`. Required iff `scope_id` is
	 * set; must be null/omitted when `scope_id` is null. The DB-level
	 * `role_grant_scope_kind_paired` CHECK rejects mismatched pairs.
	 */
	scope_kind?: string | null;
	/** Scope the grant applies to. `null` / omitted grants a global role_grant. */
	scope_id?: Uuid | null;
	expires_at?: Date | null;
	granted_by: Uuid | null;
	/** Offer id that produced this role_grant. Set by `query_accept_offer`; leave unset for direct grants. */
	source_offer_id?: Uuid | null;
}

/**
 * Convert an `Account` to a `SessionAccount` by stripping sensitive fields.
 *
 * @param account - the full account record
 * @returns the client-safe account
 */
export const to_session_account = (account: Account): SessionAccount => ({
	id: account.id,
	username: account.username,
	email: account.email,
	email_verified: account.email_verified,
	created_at: account.created_at
});

/**
 * Convert an `Account` to an `AdminAccountJson` for admin listings.
 *
 * @param account - the full account record
 * @returns the admin-safe account with audit fields
 */
export const to_admin_account = (account: Account): AdminAccountJson => ({
	...to_session_account(account),
	updated_at: account.updated_at,
	updated_by: account.updated_by,
	deleted_at: account.deleted_at
});

/**
 * The `admin_session_list` cursor grammar: `session_cd`, newest first by
 * `created_at`, over the session's digest. Twin of the Rust
 * `ADMIN_SESSION_LIST_CURSOR_GRAMMAR`.
 */
export const ADMIN_SESSION_LIST_CURSOR_GRAMMAR: ListPageCursorGrammar = {
	tags: ['session_cd'],
	id_kind: 'hash'
};
