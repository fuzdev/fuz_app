/**
 * Audit log types and client-safe schemas: the event-type and outcome
 * vocabularies, the builtin metadata schemas, and the wire rows.
 *
 * Records auth mutations (login, logout, grant, revoke, etc.) for security
 * monitoring and operational visibility.
 *
 * The table is created by `auth/migrations/full_auth_schema.sql`. When
 * `actor_id` and `account_id` are both set, they refer to the same account
 * (derivable via `actor.account_id`). Denormalized for indexed audit queries;
 * do not let them disagree.
 *
 * The four identity columns carry no foreign key. An audit log is a historical
 * record, not a live relational entity, and `ON DELETE SET NULL` would erase
 * the attribution it exists to preserve. A soft-deleted account's ids
 * JOIN-resolve; after a hard purge the raw id survives, and the purge's audit
 * event snapshots the identity into metadata.
 *
 * @module
 */

import { meta } from '@fuzdev/fuz_schema/meta.ts';
import {
	array,
	boolean,
	format_issue,
	literal,
	loose_object,
	message,
	nullable,
	number,
	object,
	literals,
	optional,
	parse,
	pipe,
	record,
	regex,
	safe_integer,
	string,
	unknown,
	type AnySchema,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';

import { bounded_string, Email, Timestamp, Uuid } from '../primitive_schemas.ts';
import { assert_validation_schema } from '../schema_issues.ts';
import { AuthSessionJson, SessionId } from './account_schema.ts';
import { ApiTokenId } from './api_token.ts';
import { BUILTIN_CREDENTIAL_TYPES } from './credential_type_schema.ts';
import { NAME_LENGTH_MAX } from './name_schema.ts';

/**
 * The `credential_type` metadata field of the self-service credential-lifecycle
 * and password events. See `docs/security.md` §Credential-channel gating.
 */
const credential_type_meta = meta(optional(literals(BUILTIN_CREDENTIAL_TYPES)), {
	description:
		'Credential channel the request arrived on. Defense in depth — the spec gate restricts to `session`, but the row preserves what actually authenticated the request in case the gate is loosened or bypassed in a future refactor.'
});

/** Every builtin audit event type. Frozen, so an accidental mutation throws. */
export const AUDIT_EVENT_TYPES = Object.freeze([
	'login',
	'logout',
	'bootstrap',
	'signup',
	'password_change',
	'session_revoke',
	'session_revoke_all',
	'token_create',
	'token_revoke',
	'token_revoke_all',
	'role_grant_create',
	'role_grant_revoke',
	'role_grant_offer_create',
	'role_grant_offer_accept',
	'role_grant_offer_decline',
	'role_grant_offer_retract',
	'role_grant_offer_expire',
	'role_grant_offer_supersede',
	'invite_create',
	'invite_delete',
	'account_delete',
	'account_purge',
	'account_undelete',
	'actor_delete',
	'actor_purge',
	'actor_undelete',
	'app_settings_update',
	'db_admin_row_delete',
	'account_lockout_clear',
	'role_snapshot_refused'
] as const);

/** A builtin audit event type, one of `AUDIT_EVENT_TYPES`. */
export type AuditEventType = (typeof AUDIT_EVENT_TYPES)[number];

/**
 * What a **successful** audit row invalidates — the axis the revocation
 * listener (`create_revocation_guard`) dispatches on.
 *
 * - `none` — the row invalidates no live connection.
 * - `session` — one session: the connections whose session-token hash equals
 *   the row's `metadata.session_id`.
 * - `token` — one API token: the connections whose `api_token.id` equals the
 *   row's `metadata.token_id`.
 * - `account` — every connection of `target_account_id ?? account_id`.
 * - `role` — the target account's connections gated on the row's
 *   `metadata.role`, when the revoked grant was global
 *   (`to_global_role_revocation`).
 *
 * Twin of the Rust spine's `RevocationScope`.
 */
export type RevocationScope = 'none' | 'session' | 'token' | 'account' | 'role';

/**
 * The `RevocationScope` of every builtin audit event, which the revocation
 * listener reads. Typed over `AuditEventType`, so a new event type does not
 * compile until it declares its scope here.
 *
 * Twin of the Rust spine's `AuditEventType::revocation_scope`.
 */
export const audit_event_revocation_scopes: Readonly<Record<AuditEventType, RevocationScope>> =
	Object.freeze({
		login: 'none',
		logout: 'session',
		bootstrap: 'none',
		signup: 'none',
		password_change: 'account',
		session_revoke: 'session',
		session_revoke_all: 'account',
		token_create: 'none',
		token_revoke: 'token',
		token_revoke_all: 'account',
		role_grant_create: 'none',
		role_grant_revoke: 'role',
		role_grant_offer_create: 'none',
		role_grant_offer_accept: 'none',
		role_grant_offer_decline: 'none',
		role_grant_offer_retract: 'none',
		role_grant_offer_expire: 'none',
		role_grant_offer_supersede: 'none',
		invite_create: 'none',
		invite_delete: 'none',
		account_delete: 'account',
		account_purge: 'account',
		account_undelete: 'none',
		actor_delete: 'none',
		actor_purge: 'none',
		actor_undelete: 'none',
		app_settings_update: 'none',
		db_admin_row_delete: 'none',
		account_lockout_clear: 'none',
		role_snapshot_refused: 'none'
	});

/**
 * The `RevocationScope` of an `audit_log.event_type` string.
 *
 * An event type with no builtin entry — a consumer's own event — resolves to
 * `none`: an event fuz_app has never heard of must not close connections. A
 * consumer whose own event revokes closes the connections from its handler,
 * with `queue_connection_close`.
 */
export const to_revocation_scope = (event_type: string): RevocationScope =>
	Object.hasOwn(audit_event_revocation_scopes, event_type)
		? audit_event_revocation_scopes[event_type as AuditEventType]
		: 'none';

/**
 * The account and role a successful `role`-scope row took away, or `null` when
 * the row names no role or target, or revoked a scoped grant.
 *
 * A role gate (`register_action_ws`'s `required_roles`, the audit stream's
 * `require_role`) admits on global grants only, so revoking a scoped grant
 * takes away nothing a gate admitted on and closes nothing. A row with no
 * `metadata.scope_id` reads as global: when unsure, closing is the safe side.
 * The target is `target_account_id ?? account_id`, as for the `account` scope.
 *
 * Twin of the role arm of the Rust spine's
 * `ConnectionCloseTarget::from_audit_event`.
 *
 * @param event - a row whose outcome is `success` and scope is `role`, which
 *   this doesn't check
 */
export const to_global_role_revocation = (
	event: AuditLogEvent
): { account_id: Uuid; role: string } | null => {
	const role = event.metadata?.role;
	if (typeof role !== 'string' || role.length === 0) return null;
	const scope_id = event.metadata?.scope_id;
	if (scope_id !== undefined && scope_id !== null) return null;
	const account_id = event.target_account_id ?? event.account_id;
	if (!account_id) return null;
	return { account_id, role };
};

/**
 * The audit event type's own grammar, wider than the shared name grammar
 * (`auth/name_schema.ts`): it admits snake_case, dotted, and namespaced
 * consumer conventions. `AuditEventTypeName` adds the length cap.
 */
export const AUDIT_EVENT_TYPE_NAME_REGEX = /^[A-Za-z][A-Za-z0-9_./-]*$/;

/** The message of an audit event-type name past `NAME_LENGTH_MAX`. */
export const AUDIT_EVENT_TYPE_NAME_LENGTH_MESSAGE = `must be at most ${NAME_LENGTH_MAX} characters`;

/** The message of an audit event-type name off `AUDIT_EVENT_TYPE_NAME_REGEX`. */
export const AUDIT_EVENT_TYPE_NAME_PATTERN_MESSAGE =
	'must start with a letter; only letters, digits, _ . / - allowed';

/**
 * Valid audit event-type name strings: `AUDIT_EVENT_TYPE_NAME_REGEX`, at most
 * `NAME_LENGTH_MAX` UTF-16 code units. Twin of the Rust spine's
 * `is_valid_audit_event_type_name`.
 */
export const AuditEventTypeName = pipe(
	bounded_string({ max: NAME_LENGTH_MAX, max_message: AUDIT_EVENT_TYPE_NAME_LENGTH_MESSAGE }),
	message(regex(AUDIT_EVENT_TYPE_NAME_REGEX), AUDIT_EVENT_TYPE_NAME_PATTERN_MESSAGE)
);
export type AuditEventTypeName = Infer<typeof AuditEventTypeName>;

export const AuditOutcome = literals(['success', 'failure']);
export type AuditOutcome = Infer<typeof AuditOutcome>;

/**
 * The metadata schema of each builtin event type, a `loose_object` (nullable
 * for `login`, `bootstrap`, and `password_change`), so a consumer can add
 * fields while the known ones are validated. Frozen, so a test that swaps in a
 * stub schema throws.
 */
export const audit_metadata_schemas = Object.freeze({
	login: nullable(
		loose_object({
			username: meta(string, { description: 'Username submitted with the login attempt.' })
		})
	),
	logout: loose_object({
		session_id: meta(SessionId, {
			description: 'Blake3 hash identifying the session row the logout ended.'
		})
	}),
	bootstrap: nullable(
		loose_object({
			error: meta(string, { description: 'Error message for a failed bootstrap attempt.' })
		})
	),
	signup: loose_object({
		username: meta(string, { description: 'Username submitted at signup.' }),
		invite_id: meta(optional(Uuid), {
			description:
				'Invite consumed by this signup. Set on success and on `signup_conflict` failure rows when an invite was matched at attempt time.'
		}),
		open_signup: meta(optional(boolean), {
			description:
				'True when the signup occurred via the `open_signup` setting (no invite required). Set on success rows under `open_signup` and on failure rows when the attempt was made under `open_signup`.'
		}),
		reason: meta(optional(string), {
			description:
				'Failure category: `no_match` (no unclaimed invite matched), `signup_conflict` (username/email already exists, raised by the DB unique constraint), `internal_error` (catch-all for non-classified tx failures — Argon2 fault, session create error, DB outage mid-tx). Set only on `outcome=failure`.'
		}),
		email: meta(optional(Email), {
			description:
				'Email submitted at signup — recorded on failure rows for forensic correlation. Omitted on success rows because the email is already tied to the resulting account.'
		})
	}),
	password_change: nullable(
		loose_object({
			sessions_revoked: meta(optional(number), {
				description:
					'Number of sessions revoked as a side effect of the password change. Present on `outcome=success`.'
			}),
			tokens_revoked: meta(optional(number), {
				description:
					'Number of API tokens revoked as a side effect of the password change. Present on `outcome=success`.'
			}),
			reason: meta(optional(literal('concurrent_change')), {
				description:
					'Failure category. `concurrent_change` indicates the conditional write matched nothing: another password change committed first against the same starting hash, or a delete tombstoned the account (verify-write race loser). Absent for typed-wrong-password failures.'
			}),
			credential_type: credential_type_meta
		})
	),
	session_revoke: loose_object({
		session_id: meta(SessionId, {
			description: 'Blake3 hash identifying the revoked session row.'
		}),
		credential_type: credential_type_meta
	}),
	session_revoke_all: loose_object({
		count: meta(optional(number), {
			description:
				'Number of sessions revoked. Omitted on `outcome=failure` because no revocation was attempted.'
		}),
		reason: meta(optional(string), {
			description: 'Failure category. Set only on `outcome=failure`.'
		}),
		attempted_account_id: meta(optional(Uuid), {
			description:
				'Probed account id when the target lookup missed (`target_account_id` is null in that case: it names only an account acted on).'
		}),
		credential_type: credential_type_meta
	}),
	token_create: loose_object({
		token_id: meta(ApiTokenId, { description: 'Public id of the created API token (`tok_…`).' }),
		name: meta(string, { description: 'Operator-supplied label for the token.' }),
		credential_type: credential_type_meta
	}),
	token_revoke: loose_object({
		token_id: meta(ApiTokenId, { description: 'Public id of the revoked API token (`tok_…`).' }),
		credential_type: credential_type_meta
	}),
	token_revoke_all: loose_object({
		count: meta(optional(number), {
			description:
				'Number of tokens revoked. Omitted on `outcome=failure` because no revocation was attempted.'
		}),
		reason: meta(optional(string), {
			description: 'Failure category. Set only on `outcome=failure`.'
		}),
		attempted_account_id: meta(optional(Uuid), {
			description:
				'Probed account id when the target lookup missed (`target_account_id` is null in that case: it names only an account acted on).'
		})
	}),
	role_grant_create: loose_object({
		role: meta(string, { description: 'Role being granted.' }),
		role_grant_id: meta(optional(Uuid), {
			description:
				'Id of the resulting role_grant row. Omitted when the grant failed (e.g. admin-grant-path denial).'
		}),
		scope_kind: meta(optional(nullable(string)), {
			description: 'Kind tag paired with `scope_id`; null for a global grant. Absent on older rows.'
		}),
		scope_id: meta(optional(nullable(Uuid)), {
			description: 'Scope of the granted role_grant; null for global role_grants.'
		}),
		source_offer_id: meta(optional(Uuid), {
			description: 'Offer this grant resolved, when the grant originated from an accepted offer.'
		}),
		self_service: meta(optional(boolean), {
			description: 'True when the grant came from the self-service role toggle.'
		}),
		reason: meta(optional(string), {
			description:
				'Wire error reason of a refused self-service grant (`role_self_service_revoked`). Set only on `outcome=failure`.'
		})
	}),
	role_grant_revoke: loose_object({
		role: meta(string, { description: 'Role being revoked.' }),
		role_grant_id: meta(Uuid, { description: 'Id of the revoked role_grant row.' }),
		scope_kind: meta(optional(nullable(string)), {
			description: 'Kind tag paired with `scope_id`; null for a global grant. Absent on older rows.'
		}),
		scope_id: meta(optional(nullable(Uuid)), {
			description: 'Scope of the revoked role_grant; null for global role_grants.'
		}),
		reason: meta(optional(string), {
			description:
				'Optional admin-supplied or self-service reason text; `role_grant_revoked_with` on a grant a `revoked_with` cascade revoked; `scope_destroyed` on a grant a scope teardown revoked.'
		}),
		self_service: meta(optional(boolean), {
			description: 'True when the revoke came from the self-service role toggle.'
		}),
		cause_id: meta(optional(Uuid), {
			description:
				'The revoked anchor grant whose `RoleSpec.revoked_with` cascade revoked this one. Omitted on a direct revoke.'
		})
	}),
	role_grant_offer_create: loose_object({
		offer_id: meta(optional(Uuid), {
			description: 'Id of the created offer row. Omitted when the create failed before insert.'
		}),
		role: meta(string, { description: 'Role being offered.' }),
		scope_id: meta(optional(nullable(Uuid)), {
			description: 'Scope of the offered role; null for global offers.'
		}),
		to_account_id: meta(Uuid, { description: 'Account the offer is directed to.' })
	}),
	// A successful accept also writes a `role_grant_create` row: one for the
	// offer's lifecycle, one for the grant's.
	role_grant_offer_accept: loose_object({
		offer_id: meta(Uuid, { description: 'Id of the accepted (or refused) offer.' }),
		role_grant_id: meta(optional(Uuid), {
			description:
				'Id of the resulting role_grant row. Omitted on `outcome=failure` because no grant was minted.'
		}),
		role: meta(string, { description: 'Role granted by the offer.' }),
		scope_id: meta(optional(nullable(Uuid)), {
			description: 'Scope of the resulting role_grant; null for global role_grants.'
		}),
		reason: meta(optional(string), {
			description: 'Wire error reason of a refused accept. Set only on `outcome=failure`.'
		})
	}),
	role_grant_offer_decline: loose_object({
		offer_id: meta(Uuid, { description: 'Id of the declined offer.' }),
		role: meta(string, { description: 'Role that was offered.' }),
		scope_id: meta(optional(nullable(Uuid)), {
			description: 'Scope of the offered role; null for global offers.'
		}),
		reason: meta(optional(string), {
			description: 'Optional decline reason text from the recipient.'
		})
	}),
	role_grant_offer_retract: loose_object({
		offer_id: meta(Uuid, { description: 'Id of the retracted offer.' }),
		role: meta(string, { description: 'Role that was offered.' }),
		scope_id: meta(optional(nullable(Uuid)), {
			description: 'Scope of the offered role; null for global offers.'
		})
	}),
	role_grant_offer_expire: loose_object({
		offer_id: meta(Uuid, { description: 'Id of the expired offer.' }),
		role: meta(string, { description: 'Role that was offered.' }),
		scope_id: meta(optional(nullable(Uuid)), {
			description: 'Scope of the offered role; null for global offers.'
		})
	}),
	// Emitted when an offer is obsoleted by an external event. `reason`
	// distinguishes the trigger; `cause_id` points to the accepted offer
	// (for `sibling_accepted`), the revoked role_grant (for `role_grant_revoked`
	// — the recipient's grant of the offered role, or a grant of the grantor's),
	// the destroyed parent scope row (for `scope_destroyed`), or the removed
	// account of the grantor or the recipient (for `account_deleted`).
	role_grant_offer_supersede: loose_object({
		offer_id: meta(Uuid, { description: 'Id of the superseded offer.' }),
		role: meta(string, { description: 'Role that was offered.' }),
		scope_id: meta(optional(nullable(Uuid)), {
			description: 'Scope of the offered role; null for global offers.'
		}),
		reason: meta(
			literals(['sibling_accepted', 'role_grant_revoked', 'scope_destroyed', 'account_deleted']),
			{
				description:
					"Trigger that obsoleted the offer: a sibling offer was accepted, the resulting role_grant or one of the grantor's was revoked, the parent scope row was destroyed, or the grantor's account was deleted or purged, or the recipient's deleted."
			}
		),
		cause_id: meta(Uuid, {
			description:
				"Row that caused the supersede: accepted offer (`sibling_accepted`), revoked role_grant (`role_grant_revoked`), destroyed parent scope row (`scope_destroyed`), or the removed account, the grantor's or the recipient's (`account_deleted`)."
		})
	}),
	invite_create: loose_object({
		invite_id: meta(Uuid, { description: 'Id of the created invite.' }),
		email: meta(nullable(string), { description: 'Invited email address; null when not set.' }),
		username: meta(nullable(string), { description: 'Invited username; null when not set.' })
	}),
	invite_delete: loose_object({
		invite_id: meta(optional(Uuid), {
			description: 'Id of the deleted invite. Omitted on `outcome=failure`.'
		}),
		reason: meta(optional(string), {
			description: 'Failure category. Set only on `outcome=failure`.'
		}),
		attempted_invite_id: meta(optional(Uuid), {
			description:
				'Probed invite id when no unclaimed invite matched. Set only on `outcome=failure`.'
		})
	}),
	// Account/actor deletion snapshots identity into metadata so the identity
	// behind a now-orphaned audit id survives a purge (the `audit_log` id
	// columns carry no FK). `delete` = soft (reversible tombstone), `purge` =
	// hard (irreversible cascading removal). Known fields are optional so the
	// same schema validates the success snapshot and the failure shapes:
	// `reason`, with `attempted_account_id` when the account was not found
	// (`auth/admin_actions.ts` writes them).
	account_delete: loose_object({
		username: meta(optional(string), { description: 'Username at soft-delete time.' }),
		email: meta(optional(nullable(string)), {
			description: 'Email at soft-delete time; null when unset.'
		}),
		reason: meta(optional(string), {
			description: 'Failure category. Set only on `outcome=failure`.'
		}),
		attempted_account_id: meta(optional(Uuid), {
			description: 'Probed account id when the target was missing (`outcome=failure`).'
		})
	}),
	account_purge: loose_object({
		username: meta(optional(string), { description: 'Username at purge time.' }),
		email: meta(optional(nullable(string)), {
			description: 'Email at purge time; null when unset.'
		}),
		reason: meta(optional(string), {
			description: 'Failure category. Set only on `outcome=failure`.'
		}),
		attempted_account_id: meta(optional(Uuid), {
			description: 'Probed account id when the target was missing (`outcome=failure`).'
		})
	}),
	account_undelete: loose_object({
		username: meta(optional(string), { description: 'Username at reactivation time.' }),
		email: meta(optional(nullable(string)), {
			description: 'Email at reactivation time; null when unset.'
		}),
		reason: meta(optional(string), {
			description: 'Failure category. Set only on `outcome=failure`.'
		}),
		attempted_account_id: meta(optional(Uuid), {
			description: 'Probed account id when the target was missing/not-deleted (`outcome=failure`).'
		})
	}),
	actor_delete: loose_object({
		name: meta(optional(string), { description: 'Actor display name at soft-delete time.' })
	}),
	actor_purge: loose_object({
		name: meta(optional(string), { description: 'Actor display name at purge time.' })
	}),
	actor_undelete: loose_object({
		name: meta(optional(string), { description: 'Actor display name at reactivation time.' })
	}),
	app_settings_update: loose_object({
		setting: meta(string, { description: 'Name of the setting that changed.' }),
		old_value: meta(unknown, { description: 'Setting value before the update.' }),
		new_value: meta(unknown, { description: 'Setting value after the update.' })
	}),
	// A row deleted through the db-admin table browser (`http/db_routes.ts`).
	// Success only. A composite primary key is refused, so it is always one row
	// and needs no count.
	db_admin_row_delete: loose_object({
		table: meta(string, { description: 'Table the row was deleted from.' }),
		pk_column: meta(string, {
			description: 'Single primary-key column the `DELETE` filtered on.'
		}),
		id: meta(string, {
			description:
				"Primary-key value of the deleted row, as the row's canonical `::text` rendering."
		})
	}),
	account_lockout_clear: loose_object({
		reason: meta(optional(string), {
			description: 'Failure category. Set only on `outcome=failure`.'
		}),
		attempted_account_id: meta(optional(Uuid), {
			description:
				'Probed account id when the target lookup missed (`target_account_id` is null in that case: it names only an account acted on).'
		})
	}),
	// A request refused (403 `role_revoked`) because authority it was admitted
	// on ended before its commit, so its writes — and the success rows written
	// with them — rolled back. Always `outcome=failure`, on the pool; the acting
	// actor and its account in the columns.
	role_snapshot_refused: loose_object({
		surface: meta(literals(['action', 'route']), {
			description: 'What was dispatched: an RPC/WebSocket action, or a REST route.'
		}),
		name: meta(string, {
			description: 'The action method, or the route as `<METHOD> <path pattern>`.'
		}),
		revoked_grant_ids: meta(array(Uuid), {
			description: 'The snapshot grants found revoked or expired, in id order.'
		})
	})
}) satisfies Record<AuditEventType, AnySchema>;

/** Mapped type of metadata shapes per event type, inferred from the schemas. */
export type AuditMetadataMap = {
	[K in AuditEventType]: Infer<(typeof audit_metadata_schemas)[K]>;
};

/** Audit log row from the database. See `AuditLogEventJson` for `event_type` widening rationale. */
export interface AuditLogEvent {
	id: Uuid;
	seq: number;
	event_type: AuditEventTypeName;
	outcome: AuditOutcome;
	/**
	 * Operator: the actor that initiated the event.
	 *
	 * Null on events an account initiates with no actor, such as login, logout,
	 * password_change, and the revokes of its own sessions and tokens. Signup and
	 * bootstrap name the actor they create. Role grant events, offer events a
	 * request initiates, and every admin action's events, such as an invite's, an
	 * account removal's, or a revoke of another account's sessions, name the
	 * initiator's actor.
	 * `role_grant_offer_expire`, written by a sweep, names the actor that made
	 * the offer.
	 */
	actor_id: Uuid | null;
	/**
	 * The initiator's account. Null when there is none to name, such as a login
	 * with an unknown username, and on `role_grant_offer_expire`, which a sweep
	 * writes.
	 */
	account_id: Uuid | null;
	/**
	 * The account the event targets, which is the initiator's own on a
	 * self-service role toggle. Null when it targets none, as on
	 * `session_revoke`, and when an admin action such as a purge finds no
	 * account to act on, which puts the probed id in `metadata`. A refused
	 * `role_grant_assign` or `role_grant_offer_create` carries the id the caller
	 * sent, which may name no account.
	 *
	 * An `account`- or `role`-scoped connection close (`RevocationScope`) keys
	 * on `target_account_id ?? account_id`.
	 */
	target_account_id: Uuid | null;
	/**
	 * The actor the event is about, when it is about one.
	 *
	 * - `role_grant_create` and `role_grant_revoke`: the grantee, whoever
	 *   initiated. Null only on a refused `role_grant_assign` that names no
	 *   actor.
	 * - `role_grant_offer_accept`: the accepting actor.
	 * - `role_grant_offer_decline`: the actor that made the offer.
	 * - The actor the offer names, null when it names only an account:
	 *   `role_grant_offer_create`, `role_grant_offer_retract`,
	 *   `role_grant_offer_expire`, and `role_grant_offer_supersede`.
	 * - The removed or reactivated actor: `actor_delete`, `actor_purge`, and
	 *   `actor_undelete`.
	 * - Null on every other builtin event.
	 *
	 * On a success row with both targets, `target_actor_id` is an actor of
	 * `target_account_id`. A refused `role_grant_assign` or
	 * `role_grant_offer_create` row carries both ids as the caller sent them,
	 * so they can disagree.
	 */
	target_actor_id: Uuid | null;
	ip: string | null;
	created_at: string;
	metadata: Record<string, unknown> | null;
}

export interface AuditLogInput<T extends string = AuditEventType> {
	event_type: T;
	/** @default 'success' */
	outcome?: AuditOutcome;
	actor_id?: Uuid | null;
	account_id?: Uuid | null;
	target_account_id?: Uuid | null;
	target_actor_id?: Uuid | null;
	ip?: string | null;
	/**
	 * Builtin `T` narrows to `AuditMetadataMap[T]`; a consumer's event type
	 * widens to a generic record. Validated against
	 * `AuditLogConfig.metadata_schemas` at insert time, unless null or omitted.
	 */
	metadata?: T extends AuditEventType
		? (AuditMetadataMap[T] & Record<string, unknown>) | null
		: Record<string, unknown> | null;
}

/**
 * The grant a `role_grant_create` or `role_grant_revoke` row names, for
 * `role_grant_audit_metadata`.
 */
export interface RoleGrantAuditGrant {
	role: string;
	/** Absent only on a `role_grant_create` failure, which made no row. */
	role_grant_id?: Uuid;
	/** Paired with `scope_id`: both `null` for a global grant. */
	scope_kind: string | null;
	scope_id: Uuid | null;
}

/**
 * The metadata of a `role_grant_create` or `role_grant_revoke` row.
 *
 * Every such row carries the grant's `role`, its `role_grant_id` when it has
 * one, and its scope as `scope_kind` and `scope_id` (both `null` for a global
 * grant), so a reader of either event finds a scoped grant's kind beside its
 * id. Twin of the Rust spine's `role_grant_audit_metadata`.
 *
 * @param extra - the site's own fields (`reason`, `cause_id`,
 *   `source_offer_id`, `self_service`); a `null` or `undefined` one is left out
 */
export const role_grant_audit_metadata = <
	G extends RoleGrantAuditGrant,
	// eslint-disable-next-line @typescript-eslint/no-generated-empty-object-type
	E extends Record<string, unknown> = Record<never, never>
>(
	grant: G,
	extra?: E
): RoleGrantAuditMetadata<G> & E => {
	const metadata: Record<string, unknown> = { role: grant.role };
	if (grant.role_grant_id !== undefined) metadata.role_grant_id = grant.role_grant_id;
	metadata.scope_kind = grant.scope_kind;
	metadata.scope_id = grant.scope_id;
	if (extra) {
		for (const [key, value] of Object.entries(extra)) {
			if (value !== null && value !== undefined) metadata[key] = value;
		}
	}
	return metadata as RoleGrantAuditMetadata<G> & E;
};

/**
 * What `role_grant_audit_metadata` returns for `G`: `role_grant_id` is
 * required when `G` names one, so a `role_grant_revoke` row type-checks.
 */
export type RoleGrantAuditMetadata<G extends RoleGrantAuditGrant> = {
	role: string;
	scope_kind: string | null;
	scope_id: Uuid | null;
} & (G extends { role_grant_id: Uuid } ? { role_grant_id: Uuid } : { role_grant_id?: Uuid });

/**
 * The audit event types a backend recognizes, and their metadata schemas.
 * `create_audit_log_config` adds a consumer's own events to the builtins.
 */
export interface AuditLogConfig {
	/** All recognized event-type strings — fuz_app builtins plus consumer extras. */
	readonly event_types: ReadonlyArray<string>;
	/**
	 * Per-event-type metadata schemas. Missing entries skip metadata
	 * validation for that type (row still written; metadata stored as raw JSONB).
	 */
	readonly metadata_schemas: Readonly<Record<string, AnySchema>>;
}

/** Builtin fuz_app audit-log config — every existing event type and its metadata schema. */
export const builtin_audit_log_config: AuditLogConfig = Object.freeze({
	event_types: AUDIT_EVENT_TYPES,
	metadata_schemas: audit_metadata_schemas
});

export interface CreateAuditLogConfigOptions {
	/**
	 * The consumer's event types: each key an `AuditEventTypeName` that no
	 * builtin uses, its value a metadata schema (`@fuzdev/fuz_schema`), or
	 * `null` to register the type without validation. Metadata a schema refuses
	 * at insert time is logged and counted, and the row is written anyway (the
	 * drift counters in `auth/audit_log_queries.ts`).
	 */
	extra_events?: Readonly<Record<string, AnySchema | null>>;
}

/**
 * Build an `AuditLogConfig` of the builtins and `options.extra_events`, frozen.
 * With no extras it is `builtin_audit_log_config` itself.
 *
 * Call once at startup, and pass the result to `create_audit_emitter` as
 * `audit_log_config` in the consumer's `audit_factory`.
 *
 * @throws Error when an `extra_events` key collides with a builtin event type
 *   or fails `AuditEventTypeName` format validation, or its value is neither
 *   `null` nor a schema
 */
export const create_audit_log_config = (options?: CreateAuditLogConfigOptions): AuditLogConfig => {
	const extras = options?.extra_events;
	if (!extras) return builtin_audit_log_config;
	const extra_entries = Object.entries(extras);
	if (extra_entries.length === 0) return builtin_audit_log_config;
	const builtin_set: ReadonlySet<string> = new Set(AUDIT_EVENT_TYPES);
	const extra_keys: Array<string> = [];
	const metadata_schemas: Record<string, AnySchema> = { ...audit_metadata_schemas };
	for (const [t, schema] of extra_entries) {
		if (builtin_set.has(t)) {
			throw new Error(
				`extra_events key "${
					t
				}" collides with a builtin event type — pick a distinct string (e.g. "app_${t}")`
			);
		}
		const name_check = parse(AuditEventTypeName, t);
		if (!name_check.ok) {
			throw new Error(
				`extra_events key "${t}" has invalid format: ${format_issue(name_check.issues[0]!)}`
			);
		}
		extra_keys.push(t);
		if (schema !== null) {
			assert_validation_schema(schema, `extra_events key "${t}"`);
			metadata_schemas[t] = schema;
		}
	}
	return Object.freeze({
		event_types: Object.freeze([...AUDIT_EVENT_TYPES, ...extra_keys]),
		metadata_schemas: Object.freeze(metadata_schemas)
	});
};

/** Default page size for audit log listings. */
export const AUDIT_LOG_FIND_LIMIT_DEFAULT = 50;

export interface AuditLogFindOptions {
	/** @default AUDIT_LOG_FIND_LIMIT_DEFAULT */
	limit?: number;
	offset?: number;
	/**
	 * Any string, a builtin or a consumer's own type. An empty string filters
	 * nothing. With `event_type_in`, a row has to match both.
	 */
	event_type?: string;
	/** Matches any of these types. An empty array filters nothing. */
	event_type_in?: Array<string>;
	/** Matches the event's `account_id` or its `target_account_id`. */
	account_id?: Uuid;
	outcome?: AuditOutcome;
	/**
	 * When set, only return events with `seq` greater than this value, still
	 * newest first, so a gap wider than `limit` loses its oldest rows. Enables
	 * SSE reconnection gap fill. `seq` is assigned at INSERT; an in-transaction
	 * row commits later, so a row can become visible after a higher `seq` — a
	 * gap fill can miss one that commits while the stream is down.
	 */
	since_seq?: number;
}

/**
 * The client-safe wire row of an audit event.
 *
 * `event_type` is any `AuditEventTypeName`, not only a builtin, so a consumer's
 * types (`CreateAuditLogConfigOptions.extra_events`) parse as builtins do.
 * `seq` is an integer within `Number.MAX_SAFE_INTEGER`, the integers a JSON
 * number holds exactly.
 */
export const AuditLogEventJson = object({
	id: Uuid,
	seq: pipe(number, safe_integer),
	event_type: AuditEventTypeName,
	outcome: AuditOutcome,
	actor_id: nullable(Uuid),
	account_id: nullable(Uuid),
	target_account_id: nullable(Uuid),
	target_actor_id: nullable(Uuid),
	ip: nullable(string),
	created_at: Timestamp,
	metadata: nullable(record(unknown))
});
export type AuditLogEventJson = Infer<typeof AuditLogEventJson>;

/**
 * `AuditLogEventJson` with usernames. `username` is the initiator's, found
 * through `actor_id`, then `account_id`. `target_username` is the target's,
 * found the same way. `null` when neither id matches a row, such as after a
 * purge.
 */
export const AuditLogEventWithUsernamesJson = object({
	...AuditLogEventJson.def,
	username: nullable(string),
	target_username: nullable(string)
});
export type AuditLogEventWithUsernamesJson = Infer<typeof AuditLogEventWithUsernamesJson>;

/** Role_grant history events with resolved usernames. */
export const RoleGrantHistoryEventJson = object({
	...AuditLogEventJson.def,
	username: nullable(string),
	target_username: nullable(string)
});
export type RoleGrantHistoryEventJson = Infer<typeof RoleGrantHistoryEventJson>;

const { is_current: _, ...admin_session_entries } = AuthSessionJson.def;

/** Admin session listing (session + username, without `is_current`). */
export const AdminSessionJson = object({
	...admin_session_entries,
	username: string
});
export type AdminSessionJson = Infer<typeof AdminSessionJson>;
