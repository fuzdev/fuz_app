/**
 * The auth entities, as rows and as client-safe wire schemas: accounts, actors, role grants,
 * sessions, and API tokens.
 *
 * A `*Json` schema is the wire shape. The tables' DDL is in `auth/migrations/`, and the
 * design is in `docs/identity.md`.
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
 * An account, the authentication identity: you log in as an account.
 *
 * It is the row without `password_hash`, so a handler holding one has no hash to leak.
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
	 * When the account was soft-deleted, `null` while it is live. Auth resolution treats a
	 * deleted account as absent. A purge removes the row instead.
	 */
	deleted_at: string | null;
	/** The actor that soft-deleted the account. No foreign key holds it, so the actor may be gone. */
	deleted_by: Uuid | null;
}

/**
 * The account a request context holds (`query_account_by_id`): the identity pair alone, so a
 * handler reading `ctx.auth.account` holds no secret and no audit column. Twin of the Rust
 * `fuz_auth::AccountRow`.
 */
export interface AccountRow {
	id: Uuid;
	username: Username;
}

/**
 * The login lookup's row, with the password hash (`query_account_with_password_hash`). Twin
 * of the Rust `fuz_auth::AccountWithPasswordHash`.
 */
export interface AccountWithPasswordHash {
	id: Uuid;
	username: Username;
	password_hash: string;
}

/** An account as its own user sees it, without the audit columns (`query_account_summary`). */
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
 * Longest reason a revoke takes, and its `role_grant_revoked` notification carries, in
 * UTF-16 code units. Retune it with the Rust `ROLE_GRANT_REVOKED_REASON_LENGTH_MAX`
 * (`fuz_auth/src/role_grant_offer_action_specs.rs`).
 */
export const ROLE_GRANT_REVOKED_REASON_LENGTH_MAX = 500;

/** A revocable grant of a role to an actor, with an optional expiry. */
export interface RoleGrant {
	id: Uuid;
	actor_id: Uuid;
	role: string;
	/**
	 * What kind of thing `scope_id` names, from the consumer's `create_scope_kind_registry`.
	 * `null` exactly when `scope_id` is, held by the `role_grant_scope_kind_paired` CHECK.
	 */
	scope_kind: string | null;
	/** The resource the grant applies to, such as a classroom. `null` for a global grant. */
	scope_id: Uuid | null;
	created_at: string;
	expires_at: string | null;
	revoked_at: string | null;
	revoked_by: Uuid | null;
	/**
	 * Why the grant was revoked, `null` when no reason was given: free text from the revoker,
	 * or a fixed value such as `expired`.
	 */
	revoked_reason: string | null;
	granted_by: Uuid | null;
	/** The offer whose accept created this grant. `null` for a direct grant. */
	source_offer_id: Uuid | null;
}

/**
 * Whether a role grant is live, from its wire fields: not revoked, and not past
 * `expires_at`, which counts as live through the end of the second it names
 * (`is_iso8601_seconds_live`).
 *
 * For the grants a client holds, such as `AuthState.role_grants`. A request context
 * on the server holds only active grants, judged by the database's clock
 * (`role_grant_active_sql`), and `confirm_role_grants_active` checks them again before a
 * mutation commits.
 */
export const is_role_grant_active = (
	p: { revoked_at?: string | null; expires_at: string | null },
	now: Date = new Date()
): boolean =>
	!p.revoked_at && (!p.expires_at || is_iso8601_seconds_live(p.expires_at, now.getTime()));

/**
 * Whether `role_grants` holds a live grant of `role` with no scope, which is what a role gate
 * asks. A scoped grant doesn't count: it confers its role on one scope alone.
 *
 * For a bare list of grants, such as `AuthState.role_grants`, to shape the UI: the server
 * checks each request itself. Its forms are `has_scoped_role` with a `null` scope, and
 * `query_account_has_active_global_role` in SQL.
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
 */
export const SessionId = brand(Blake3Hash, 'SessionId');
export type SessionId = Infer<typeof SessionId>;

/**
 * A session row: `AuthSessionJson` less `is_current`, which no column holds. The session list
 * computes it per request.
 */
export type AuthSession = Omit<AuthSessionJson, 'is_current'>;

/** An API token, for CLI and programmatic access. */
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
	 * What the token may be used for, a JSONB document. Read it through
	 * `parse_stored_token_scope`, and refuse the credential when that answers `null`.
	 */
	scope: unknown;
}

// Client-safe schemas — for route output validation and ActionSpec outputs.

/** `SessionAccount` on the wire. */
export const SessionAccountJson = object({
	id: Uuid,
	username: UsernameCanonical,
	email: nullable(Email),
	email_verified: boolean,
	created_at: Timestamp
});
export type SessionAccountJson = Infer<typeof SessionAccountJson>;

/** A session on the wire. Its `id` is the hash of its token, not the token, so it is safe to send. */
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

/** An API token on the wire, without its `token_hash`. */
export const ClientApiTokenJson = object({
	id: ApiTokenId,
	account_id: Uuid,
	name: string,
	expires_at: nullable(Timestamp),
	last_used_at: nullable(Timestamp),
	last_used_ip: nullable(string),
	created_at: Timestamp,
	/**
	 * A label for display, not the scope document: `full`, `full (grandfathered)`,
	 * `N methods`, or `unreadable` for a stored document that doesn't parse, whose token
	 * the server refuses.
	 */
	scope: string
});
export type ClientApiTokenJson = Infer<typeof ClientApiTokenJson>;

/** An active role grant, sent beside the actor that holds it. */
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

export const ActorSummaryJson = object({
	id: Uuid,
	name: string
});
export type ActorSummaryJson = Infer<typeof ActorSummaryJson>;

/** An account as an admin sees it: `SessionAccountJson` with audit fields. */
export const AdminAccountJson = object({
	...SessionAccountJson.def,
	updated_at: Timestamp,
	updated_by: nullable(Uuid),
	/**
	 * When the account was soft-deleted. Always `null` in a listing without
	 * `include_deleted`. `account_undelete` clears it.
	 */
	deleted_at: nullable(Timestamp)
});
export type AdminAccountJson = Infer<typeof AdminAccountJson>;

/**
 * A pending role grant offer in the admin account listing. It leaves out the offer's
 * `message`, which would show every admin the grantors' notes. `from_username` is the
 * account of the actor that made the offer.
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
 * An entry of the admin account listing: an account, its oldest actor alone (`null` when it
 * has none), that actor's active role grants, and the pending offers made to the account
 * (`query_admin_account_list`).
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
	 * The kind of `scope_id`, required exactly when `scope_id` is set. The
	 * `role_grant_scope_kind_paired` CHECK rejects a mismatched pair.
	 */
	scope_kind?: string | null;
	/** The scope the grant applies to. `null` or omitted makes a global grant. */
	scope_id?: Uuid | null;
	expires_at?: Date | null;
	granted_by: Uuid | null;
	/** The offer whose accept creates the grant. Leave it unset for a direct grant. */
	source_offer_id?: Uuid | null;
}

export const to_session_account = (account: Account): SessionAccount => ({
	id: account.id,
	username: account.username,
	email: account.email,
	email_verified: account.email_verified,
	created_at: account.created_at
});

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
