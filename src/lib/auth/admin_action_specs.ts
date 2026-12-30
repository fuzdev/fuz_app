/**
 * The admin actions' specs, schemas, limits, and error reasons. The handlers are in
 * `auth/admin_actions.ts`.
 *
 * An action on a missing account or invite answers 404, with `account_not_found` or
 * `invite_not_found` as its `data.reason`. A tombstoned account counts as missing, except to
 * `account_purge` and `account_undelete`. So does a live one to `account_undelete`, and a
 * claimed invite to `invite_delete`. The `deleted`, `purged`, and `undeleted` of an output
 * are always `true`.
 *
 * The finds are rate limited too, since walking their pages reads every account's rows.
 *
 * An input that accepts `{}` can be omitted, and reads as `{}`.
 *
 * Twin of the Rust `fuz_auth/src/admin_action_specs.rs`.
 *
 * @module
 */

import { meta } from '@fuzdev/fuz_schema/meta.ts';
import {
	array,
	boolean,
	check_at,
	integer,
	literal,
	max_value,
	message,
	min_value,
	nullable,
	number,
	object,
	optional,
	pipe,
	with_default_fn,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';

import { ActingActor, Email, Username, Uuid } from '../primitive_schemas.ts';
import type {} from '../id_access.ts';
import type { RequestResponseActionSpec } from '../actions/action_spec.ts';
import { ROLE_ADMIN, ROLE_KEEPER, RoleName } from './role_schema.ts';
import { CREDENTIAL_TYPE_DAEMON_TOKEN } from './credential_type_schema.ts';
import { NAME_LENGTH_MAX } from './name_schema.ts';
import { ADMIN_SESSION_FIND_CURSOR_GRAMMAR, AdminAccountEntryJson } from './account_schema.ts';
import {
	AdminSessionJson,
	AUDIT_LOG_FIND_LIMIT_DEFAULT,
	AuditEventTypeName,
	AuditLogEventWithUsernamesJson,
	AuditOutcome,
	RoleGrantHistoryEventJson
} from './audit_log_schema.ts';
import {
	INVITE_FIND_CURSOR_GRAMMAR,
	InviteJson,
	InviteWithUsernamesJson
} from './invite_schema.ts';
import { find_page_cursor_schema, find_page_output } from '../db/find_page.ts';
import { AppSettingsWithUsernameJson } from './app_settings_schema.ts';
import {
	ERROR_CURSOR_INVALID,
	ERROR_LIMIT_INVALID,
	ERROR_OFFSET_INVALID,
	ERROR_OUTCOME_INVALID,
	ERROR_SINCE_SEQ_INVALID
} from '../http/error_schemas.ts';

export const AUDIT_LOG_FIND_LIMIT_MAX = 200;

export const ADMIN_ACCOUNT_FIND_LIMIT_DEFAULT = 50;
export const ADMIN_ACCOUNT_FIND_LIMIT_MAX = 200;

export const INVITE_FIND_LIMIT_DEFAULT = 50;
export const INVITE_FIND_LIMIT_MAX = 200;

export const ADMIN_SESSION_FIND_LIMIT_DEFAULT = 50;
export const ADMIN_SESSION_FIND_LIMIT_MAX = 200;

/** The message `invite_create` fails with when it is given neither `email` nor `username`. */
export const INVITE_TARGET_REQUIRED_MESSAGE = 'at least one of email or username is required';

// -- Input/output schemas ---------------------------------------------------

/**
 * A page's `limit`, an integer in `[1, max]`. Absent or `null` passes through as given,
 * so each handler applies its own default.
 */
const page_limit = (max: number, description: string) =>
	meta(optional(nullable(pipe(number, integer, min_value(1), max_value(max)))), {
		description,
		invalid_reason: ERROR_LIMIT_INVALID
	});

/**
 * A page's `offset`, or the audit find's `since_seq`: an integer from zero to
 * `Number.MAX_SAFE_INTEGER`, absent, or `null`.
 */
const SafeCount = optional(
	nullable(pipe(number, integer, min_value(0), max_value(Number.MAX_SAFE_INTEGER)))
);

export const InviteFindCursor = find_page_cursor_schema(INVITE_FIND_CURSOR_GRAMMAR);
export type InviteFindCursor = Infer<typeof InviteFindCursor>;

export const AdminSessionFindCursor = find_page_cursor_schema(ADMIN_SESSION_FIND_CURSOR_GRAMMAR);
export type AdminSessionFindCursor = Infer<typeof AdminSessionFindCursor>;

const PageOffset = meta(SafeCount, {
	description: 'Pagination offset.',
	invalid_reason: ERROR_OFFSET_INVALID
});

export const AdminAccountFindInput = with_default_fn(
	object({
		acting: ActingActor,
		limit: page_limit(
			ADMIN_ACCOUNT_FIND_LIMIT_MAX,
			`Max accounts to return (default ${ADMIN_ACCOUNT_FIND_LIMIT_DEFAULT}, max ${
				ADMIN_ACCOUNT_FIND_LIMIT_MAX
			}).`
		),
		offset: PageOffset,
		include_deleted: meta(optional(nullable(boolean)), {
			description:
				'Include soft-deleted (tombstoned) accounts in the listing. Default false (active only). Used by the admin UI to surface accounts for reactivation via `account_undelete`.'
		})
	}),
	() => ({})
);
export type AdminAccountFindInput = Infer<typeof AdminAccountFindInput>;

/**
 * A page of accounts, oldest first. `grantable_roles` is the same on every page: the
 * roles whose `RoleSpec.grant_paths` includes `'admin'`.
 */
export const AdminAccountFindOutput = object({
	accounts: array(AdminAccountEntryJson),
	grantable_roles: array(RoleName)
});
export type AdminAccountFindOutput = Infer<typeof AdminAccountFindOutput>;

export const AdminSessionFindInput = with_default_fn(
	object({
		acting: ActingActor,
		limit: page_limit(
			ADMIN_SESSION_FIND_LIMIT_MAX,
			`Max sessions to return (default ${ADMIN_SESSION_FIND_LIMIT_DEFAULT}, max ${
				ADMIN_SESSION_FIND_LIMIT_MAX
			}).`
		),
		// The cursor names a session by its hash, which the id-access census detects as
		// an id field, so it declares its `id_access`. The census doesn't detect the uuid
		// in an `InviteFindCursor`, since that schema is a `regex`.
		cursor: meta(optional(nullable(AdminSessionFindCursor)), {
			description: "The previous page's `next_cursor`; absent or null for the first page.",
			invalid_reason: ERROR_CURSOR_INVALID,
			id_access: { kind: 'admin', gate: 'role' }
		})
	}),
	() => ({})
);
export type AdminSessionFindInput = Infer<typeof AdminSessionFindInput>;

/** A page of the unexpired sessions of every account, newest first. */
export const AdminSessionFindOutput = find_page_output(AdminSessionJson, AdminSessionFindCursor);
export type AdminSessionFindOutput = Infer<typeof AdminSessionFindOutput>;

export const AdminSessionRevokeAllInput = object({
	account_id: meta(Uuid, {
		id_access: { kind: 'admin', gate: 'role' },
		description: 'Account whose sessions to revoke.'
	}),
	acting: ActingActor
});
export type AdminSessionRevokeAllInput = Infer<typeof AdminSessionRevokeAllInput>;

export const AdminSessionRevokeAllOutput = object({
	ok: literal(true),
	count: pipe(number, integer, min_value(0))
});
export type AdminSessionRevokeAllOutput = Infer<typeof AdminSessionRevokeAllOutput>;

export const AdminTokenRevokeAllInput = object({
	account_id: meta(Uuid, {
		id_access: { kind: 'admin', gate: 'role' },
		description: 'Account whose API tokens to revoke.'
	}),
	acting: ActingActor
});
export type AdminTokenRevokeAllInput = Infer<typeof AdminTokenRevokeAllInput>;

export const AdminTokenRevokeAllOutput = object({
	ok: literal(true),
	count: pipe(number, integer, min_value(0))
});
export type AdminTokenRevokeAllOutput = Infer<typeof AdminTokenRevokeAllOutput>;

/**
 * Input for `audit_log_find`. A row has to match every filter given.
 *
 * `since_seq` fills the gap after a dropped stream: pass the highest `seq` seen, and only
 * rows above it match. The page is still the newest `limit` of them, so read a longer gap
 * with `offset`. A row that commits late can have a `seq` below one already seen, and
 * this misses it. To catch it, pass a lower `since_seq` and drop repeats by `id`.
 */
export const AuditLogFindInput = with_default_fn(
	object({
		event_type: meta(optional(nullable(AuditEventTypeName)), {
			description: `Filter by event type. Accepts builtin or consumer-registered names (regex-validated, at most ${NAME_LENGTH_MAX} characters).`
		}),
		outcome: meta(optional(nullable(AuditOutcome)), {
			description: 'Filter by outcome (`success` or `failure`).',
			invalid_reason: ERROR_OUTCOME_INVALID
		}),
		account_id: meta(optional(nullable(Uuid)), {
			id_access: { kind: 'admin', gate: 'role' },
			description: 'Filter by account id — matches the actor or the target account.'
		}),
		limit: page_limit(
			AUDIT_LOG_FIND_LIMIT_MAX,
			`Max rows to return (default ${AUDIT_LOG_FIND_LIMIT_DEFAULT}, max ${AUDIT_LOG_FIND_LIMIT_MAX}).`
		),
		offset: PageOffset,
		since_seq: meta(SafeCount, {
			description: 'Gap-fill from this seq forward. Used for SSE reconnection.',
			invalid_reason: ERROR_SINCE_SEQ_INVALID
		}),
		acting: ActingActor
	}),
	() => ({})
);
export type AuditLogFindInput = Infer<typeof AuditLogFindInput>;

/** A page of audit events, highest `seq` first. */
export const AuditLogFindOutput = object({
	events: array(AuditLogEventWithUsernamesJson)
});
export type AuditLogFindOutput = Infer<typeof AuditLogFindOutput>;

export const AuditLogRoleGrantHistoryInput = with_default_fn(
	object({
		limit: page_limit(
			AUDIT_LOG_FIND_LIMIT_MAX,
			`Max rows to return (default ${AUDIT_LOG_FIND_LIMIT_DEFAULT}, max ${AUDIT_LOG_FIND_LIMIT_MAX}).`
		),
		offset: PageOffset,
		acting: ActingActor
	}),
	() => ({})
);
export type AuditLogRoleGrantHistoryInput = Infer<typeof AuditLogRoleGrantHistoryInput>;

/**
 * A page of the `role_grant_create` and `role_grant_revoke` events, highest `seq` first.
 * Failure rows are included, but not every refused attempt writes one.
 */
export const AuditLogRoleGrantHistoryOutput = object({
	events: array(RoleGrantHistoryEventJson)
});
export type AuditLogRoleGrantHistoryOutput = Infer<typeof AuditLogRoleGrantHistoryOutput>;

/**
 * Input for `invite_create`, which needs an `email`, a `username`, or both. With neither
 * it fails with `INVITE_TARGET_REQUIRED_MESSAGE`, a `check` issue at `email`. The check
 * runs only once every field has passed.
 */
export const InviteCreateInput = pipe(
	object({
		email: meta(optional(nullable(Email)), { description: 'Invitee email.' }),
		username: meta(optional(nullable(Username)), { description: 'Invitee username.' }),
		acting: ActingActor
	}),
	message(
		check_at('email', (v) => v.email != null || v.username != null),
		INVITE_TARGET_REQUIRED_MESSAGE
	)
);
export type InviteCreateInput = Infer<typeof InviteCreateInput>;

export const InviteCreateOutput = object({
	ok: literal(true),
	invite: InviteJson
});
export type InviteCreateOutput = Infer<typeof InviteCreateOutput>;

export const InviteFindInput = with_default_fn(
	object({
		acting: ActingActor,
		limit: page_limit(
			INVITE_FIND_LIMIT_MAX,
			`Max invites to return (default ${INVITE_FIND_LIMIT_DEFAULT}, max ${INVITE_FIND_LIMIT_MAX}).`
		),
		cursor: meta(optional(nullable(InviteFindCursor)), {
			description: "The previous page's `next_cursor`; absent or null for the first page.",
			invalid_reason: ERROR_CURSOR_INVALID
		})
	}),
	() => ({})
);
export type InviteFindInput = Infer<typeof InviteFindInput>;

/** A page of invites, newest first, the claimed ones included. */
export const InviteFindOutput = find_page_output(InviteWithUsernamesJson, InviteFindCursor);
export type InviteFindOutput = Infer<typeof InviteFindOutput>;

export const InviteDeleteInput = object({
	invite_id: meta(Uuid, {
		id_access: { kind: 'admin', gate: 'role' },
		description: 'Invite to delete. Must be unclaimed.'
	}),
	acting: ActingActor
});
export type InviteDeleteInput = Infer<typeof InviteDeleteInput>;

export const InviteDeleteOutput = object({
	ok: literal(true)
});
export type InviteDeleteOutput = Infer<typeof InviteDeleteOutput>;

export const AppSettingsGetInput = with_default_fn(object({ acting: ActingActor }), () => ({}));
export type AppSettingsGetInput = Infer<typeof AppSettingsGetInput>;

export const AppSettingsGetOutput = object({
	settings: AppSettingsWithUsernameJson
});
export type AppSettingsGetOutput = Infer<typeof AppSettingsGetOutput>;

export const AppSettingsUpdateInput = object({
	open_signup: meta(boolean, { description: 'New value for the open signup toggle.' }),
	acting: ActingActor
});
export type AppSettingsUpdateInput = Infer<typeof AppSettingsUpdateInput>;

export const AppSettingsUpdateOutput = object({
	ok: literal(true),
	settings: AppSettingsWithUsernameJson
});
export type AppSettingsUpdateOutput = Infer<typeof AppSettingsUpdateOutput>;

/** `data.reason` on an `account_purge` without `confirm: true`. */
export const ERROR_PURGE_NOT_CONFIRMED = 'purge_not_confirmed' as const;

/**
 * `data.reason` (403) on an `account_delete` or `account_purge` of an account with an
 * active global keeper grant, whose removal would end keeper access (`docs/security.md`
 * §Authorization).
 */
export const ERROR_CANNOT_DELETE_KEEPER = 'cannot_delete_keeper' as const;

/**
 * `data.reason` (403) on an `account_delete` or `account_purge` of the last active admin
 * (`docs/security.md` §Last-admin guard). Tombstoned admins don't count.
 */
export const ERROR_CANNOT_DELETE_LAST_ADMIN = 'cannot_delete_last_admin' as const;

export const AccountDeleteInput = with_default_fn(
	object({
		account_id: meta(optional(nullable(Uuid)), {
			id_access: { kind: 'self_or_admin' },
			description: 'Account to soft-delete. Omit for self-delete; another account requires admin.'
		}),
		acting: ActingActor
	}),
	() => ({})
);
export type AccountDeleteInput = Infer<typeof AccountDeleteInput>;

export const AccountDeleteOutput = object({
	ok: literal(true),
	deleted: boolean
});
export type AccountDeleteOutput = Infer<typeof AccountDeleteOutput>;

export const AccountPurgeInput = object({
	account_id: meta(Uuid, {
		id_access: { kind: 'admin', gate: 'role' },
		description: 'Account to hard-purge.'
	}),
	confirm: meta(optional(boolean), {
		description: 'Must be `true` — fail-loud guard against an accidental irreversible purge.'
	}),
	acting: ActingActor
});
export type AccountPurgeInput = Infer<typeof AccountPurgeInput>;

export const AccountPurgeOutput = object({
	ok: literal(true),
	purged: boolean
});
export type AccountPurgeOutput = Infer<typeof AccountPurgeOutput>;

export const AccountUndeleteInput = object({
	account_id: meta(Uuid, {
		id_access: { kind: 'admin', gate: 'role' },
		description: 'Soft-deleted account to reactivate.'
	}),
	acting: ActingActor
});
export type AccountUndeleteInput = Infer<typeof AccountUndeleteInput>;

export const AccountUndeleteOutput = object({
	ok: literal(true),
	undeleted: boolean
});
export type AccountUndeleteOutput = Infer<typeof AccountUndeleteOutput>;

export const AccountLockoutClearInput = object({
	account_id: meta(Uuid, {
		id_access: { kind: 'admin', gate: 'role' },
		description: 'Account whose login and password-change failure buckets to clear.'
	}),
	acting: ActingActor
});
export type AccountLockoutClearInput = Infer<typeof AccountLockoutClearInput>;

export const AccountLockoutClearOutput = object({
	ok: literal(true)
});
export type AccountLockoutClearOutput = Infer<typeof AccountLockoutClearOutput>;

// -- Action specs -----------------------------------------------------------

export const admin_account_find_action_spec = {
	method: 'admin_account_find',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', roles: [ROLE_ADMIN] },
	side_effects: false,
	input: AdminAccountFindInput,
	output: AdminAccountFindOutput,
	async: true,
	description: 'List all accounts with their actors, role_grants, and pending offers. Admin-only.',
	rate_limit: 'account'
} satisfies RequestResponseActionSpec;

export const admin_session_find_action_spec = {
	method: 'admin_session_find',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', roles: [ROLE_ADMIN] },
	side_effects: false,
	input: AdminSessionFindInput,
	output: AdminSessionFindOutput,
	async: true,
	description: 'List every active auth session across all accounts. Admin-only.',
	rate_limit: 'account'
} satisfies RequestResponseActionSpec;

/**
 * Revoke every session of an account, and close its live connections in the server process
 * that handles the call, those an API token opened included.
 */
export const admin_session_revoke_all_action_spec = {
	method: 'admin_session_revoke_all',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', roles: [ROLE_ADMIN] },
	side_effects: true,
	input: AdminSessionRevokeAllInput,
	output: AdminSessionRevokeAllOutput,
	async: true,
	description: 'Revoke all sessions for an account. Admin-only.',
	rate_limit: 'account'
} satisfies RequestResponseActionSpec;

/**
 * Revoke every API token of an account, and close its live connections in the server process
 * that handles the call, those a session opened included.
 */
export const admin_token_revoke_all_action_spec = {
	method: 'admin_token_revoke_all',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', roles: [ROLE_ADMIN] },
	side_effects: true,
	input: AdminTokenRevokeAllInput,
	output: AdminTokenRevokeAllOutput,
	async: true,
	description: 'Revoke all API tokens for an account. Admin-only.',
	rate_limit: 'account'
} satisfies RequestResponseActionSpec;

export const audit_log_find_action_spec = {
	method: 'audit_log_find',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', roles: [ROLE_ADMIN] },
	side_effects: false,
	input: AuditLogFindInput,
	output: AuditLogFindOutput,
	async: true,
	description: 'List audit log events with optional filters. Admin-only.',
	rate_limit: 'account'
} satisfies RequestResponseActionSpec;

export const audit_log_role_grant_history_action_spec = {
	method: 'audit_log_role_grant_history',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', roles: [ROLE_ADMIN] },
	side_effects: false,
	input: AuditLogRoleGrantHistoryInput,
	output: AuditLogRoleGrantHistoryOutput,
	async: true,
	description: 'List role_grant grant and revoke events with usernames. Admin-only.',
	rate_limit: 'account'
} satisfies RequestResponseActionSpec;

/**
 * Create an invite. One with both an email and a username admits only a signup that gives
 * both.
 *
 * It answers 409 when an account has either (`invite_account_exists_email`,
 * `invite_account_exists_username`), a tombstoned account included, or when an unclaimed
 * invite does (`invite_duplicate`).
 */
export const invite_create_action_spec = {
	method: 'invite_create',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', roles: [ROLE_ADMIN] },
	side_effects: true,
	input: InviteCreateInput,
	output: InviteCreateOutput,
	async: true,
	description: 'Create an invite addressed to an email, username, or both. Admin-only.',
	rate_limit: 'account'
} satisfies RequestResponseActionSpec;

export const invite_find_action_spec = {
	method: 'invite_find',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', roles: [ROLE_ADMIN] },
	side_effects: false,
	input: InviteFindInput,
	output: InviteFindOutput,
	async: true,
	description: 'List all invites with creator and claimer usernames. Admin-only.',
	rate_limit: 'account'
} satisfies RequestResponseActionSpec;

export const invite_delete_action_spec = {
	method: 'invite_delete',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', roles: [ROLE_ADMIN] },
	side_effects: true,
	input: InviteDeleteInput,
	output: InviteDeleteOutput,
	async: true,
	description: 'Delete an unclaimed invite. Admin-only.',
	rate_limit: 'account'
} satisfies RequestResponseActionSpec;

/**
 * Soft-delete the caller's own account, or another as an admin. `account_undelete`
 * reverses it in part.
 *
 * A self-delete needs a session. Over an API or daemon token it answers the dispatcher's
 * own 403 `credential_type_required`. The handler checks this, not the spec, so that an
 * admin can delete another account over any credential.
 */
export const account_delete_action_spec = {
	method: 'account_delete',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: true,
	input: AccountDeleteInput,
	output: AccountDeleteOutput,
	async: true,
	description:
		'Soft-delete an account (reversible tombstone): blocks auth, revokes sessions/tokens, soft-deletes its actor(s). Self-service for own account; admin required to delete another.',
	rate_limit: 'account'
} satisfies RequestResponseActionSpec;

/**
 * Hard-delete an account, tombstoned or not, with no way to undo it. The cells its actors
 * created stay, still naming them in `created_by` (`docs/security.md` §Authorization).
 */
export const account_purge_action_spec = {
	method: 'account_purge',
	kind: 'request_response',
	initiator: 'frontend',
	auth: {
		account: 'required',
		actor: 'required',
		roles: [ROLE_KEEPER],
		credential_types: [CREDENTIAL_TYPE_DAEMON_TOKEN]
	},
	side_effects: true,
	input: AccountPurgeInput,
	output: AccountPurgeOutput,
	async: true,
	description:
		'Hard-purge an account (irreversible cascading delete). Keeper-only + explicit confirm. Audit ids survive; identity snapshotted in metadata.',
	rate_limit: 'account'
} satisfies RequestResponseActionSpec;

/**
 * Restore a soft-deleted account and its actors. Its role grants are in force again. What
 * the delete ended stays ended: its sessions and API tokens, its pending offers, and its
 * unclaimed invites.
 */
export const account_undelete_action_spec = {
	method: 'account_undelete',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', roles: [ROLE_ADMIN] },
	side_effects: true,
	input: AccountUndeleteInput,
	output: AccountUndeleteOutput,
	async: true,
	description:
		'Reactivate a soft-deleted account (clears the deleted_at tombstone on the account + its actors). Admin-only. Does not restore revoked sessions/tokens — principals re-auth fresh.',
	rate_limit: 'account'
} satisfies RequestResponseActionSpec;

/**
 * Clear an account's failed-login and failed-password-change buckets
 * (`auth/account_rate_keys.ts`) once the transaction commits. Every other bucket stays,
 * such as the per-IP ones, and so do those of other server processes.
 */
export const account_lockout_clear_action_spec = {
	method: 'account_lockout_clear',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', roles: [ROLE_ADMIN] },
	side_effects: true,
	input: AccountLockoutClearInput,
	output: AccountLockoutClearOutput,
	async: true,
	description:
		"Clear an account's login and password-change failure buckets, ending a lockout. Admin-only.",
	rate_limit: 'account'
} satisfies RequestResponseActionSpec;

export const app_settings_get_action_spec = {
	method: 'app_settings_get',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', roles: [ROLE_ADMIN] },
	side_effects: false,
	input: AppSettingsGetInput,
	output: AppSettingsGetOutput,
	async: true,
	description: 'Read global app settings. Admin-only.'
	// no `rate_limit`, as on the Rust twin: it reads one row behind the admin role, and the
	// rate census asks a class only of a write or an anonymous call. The admin listings
	// carry `'account'` to bound scraping.
} satisfies RequestResponseActionSpec;

export const app_settings_update_action_spec = {
	method: 'app_settings_update',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', roles: [ROLE_ADMIN] },
	side_effects: true,
	input: AppSettingsUpdateInput,
	output: AppSettingsUpdateOutput,
	async: true,
	description: 'Update global app settings (currently just the open signup toggle). Admin-only.',
	rate_limit: 'account'
} satisfies RequestResponseActionSpec;

/** The specs of the actions `create_admin_actions` builds, for codegen and frontend registries. */
export const all_admin_action_specs: Array<RequestResponseActionSpec> = [
	admin_account_find_action_spec,
	admin_session_find_action_spec,
	admin_session_revoke_all_action_spec,
	admin_token_revoke_all_action_spec,
	audit_log_find_action_spec,
	audit_log_role_grant_history_action_spec,
	invite_create_action_spec,
	invite_find_action_spec,
	invite_delete_action_spec,
	account_delete_action_spec,
	account_purge_action_spec,
	account_undelete_action_spec,
	account_lockout_clear_action_spec,
	app_settings_get_action_spec,
	app_settings_update_action_spec
];
