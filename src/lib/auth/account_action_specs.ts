/**
 * The self-service account actions' specs, schemas, and error reasons.
 *
 * Client-safe: the handlers and their query imports are in `auth/account_actions.ts`.
 *
 * @module
 */

import { meta } from '@fuzdev/fuz_schema/meta.ts';
import {
	array,
	boolean,
	integer,
	literal,
	min_value,
	nullable,
	number,
	object,
	pipe,
	string,
	void as fuz_void,
	with_default,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';

import { bounded_string, Timestamp } from '../primitive_schemas.ts';
import type {} from '../id_access.ts';
import { TokenScopeInput } from './token_scope.ts';
import { TokenLifetimeInput } from './token_lifetime.ts';

import type { RequestResponseActionSpec } from '../actions/action_spec.ts';
import {
	AuthSessionJson,
	ClientApiTokenJson,
	SessionAccountJson,
	SessionId
} from './account_schema.ts';
import { ApiTokenId } from './api_token.ts';

// -- Input/output schemas ---------------------------------------------------

export const AccountVerifyInput = fuz_void;
export type AccountVerifyInput = Infer<typeof AccountVerifyInput>;

export const AccountSessionFindInput = fuz_void;
export type AccountSessionFindInput = Infer<typeof AccountSessionFindInput>;

export const AccountSessionFindOutput = object({
	sessions: array(AuthSessionJson)
});
export type AccountSessionFindOutput = Infer<typeof AccountSessionFindOutput>;

export const AccountSessionRevokeInput = object({
	session_id: meta(SessionId, {
		id_access: { kind: 'own', grain: 'account' },
		description: 'Session id (blake3 hash) to revoke.'
	})
});
export type AccountSessionRevokeInput = Infer<typeof AccountSessionRevokeInput>;

/** Output for `account_session_revoke`. `revoked` is `false` when the account has no such session, whether or not another account does. */
export const AccountSessionRevokeOutput = object({
	ok: literal(true),
	revoked: boolean
});
export type AccountSessionRevokeOutput = Infer<typeof AccountSessionRevokeOutput>;

export const AccountSessionRevokeAllInput = fuz_void;
export type AccountSessionRevokeAllInput = Infer<typeof AccountSessionRevokeAllInput>;

/** Output for `account_session_revoke_all`. `count` is the number of sessions revoked, the caller's own included. */
export const AccountSessionRevokeAllOutput = object({
	ok: literal(true),
	count: pipe(number, integer, min_value(0))
});
export type AccountSessionRevokeAllOutput = Infer<typeof AccountSessionRevokeAllOutput>;

/**
 * Maximum length of an API token's `name`, in UTF-16 code units (what
 * `String.length` measures; enforced by `bounded_string`). The name is copied into the
 * `token_create` audit row, so it is bounded where it enters. Same value as
 * the Rust spine's `API_TOKEN_NAME_LENGTH_MAX`.
 */
export const API_TOKEN_NAME_LENGTH_MAX = 255;

/**
 * The `error.data.reason` when `account_token_create` refuses its `scope`: missing,
 * malformed, or too large to store. With other faults in the input the reason can be another
 * or none (`resolve_issues_invalid_reason`).
 */
export const ERROR_TOKEN_SCOPE_INVALID = 'token_scope_invalid' as const;

/**
 * The `error.data.reason` when `account_token_create` refuses its `lifetime`: missing,
 * malformed, or out of range. With other faults in the input the reason can be another or
 * none (`resolve_issues_invalid_reason`).
 */
export const ERROR_TOKEN_LIFETIME_INVALID = 'token_lifetime_invalid' as const;

/**
 * Input for `account_token_create`. `scope` and `lifetime` are required on purpose, so that
 * no caller gets full authority or a token that never expires by omission. One who wants
 * them spells `{kind: 'full'}` and `{kind: 'eternal'}`.
 */
export const AccountTokenCreateInput = object({
	name: meta(with_default(bounded_string({ max: API_TOKEN_NAME_LENGTH_MAX }), 'CLI token'), {
		description: `Human-friendly label; shown in the token list. At most ${API_TOKEN_NAME_LENGTH_MAX} characters.`
	}),
	scope: meta(TokenScopeInput, {
		description:
			"What the token may do. `{kind:'full'}` for full account authority, or " +
			"`{kind:'methods',methods:[…]}` to narrow it to named RPC methods — a " +
			'narrowed token is RPC-only and reaches no non-RPC surface that reads ' +
			'account data or carries authority.',
		invalid_reason: ERROR_TOKEN_SCOPE_INVALID
	}),
	lifetime: meta(TokenLifetimeInput, {
		description:
			"How long the token lives. `{kind:'eternal'}` never expires; " +
			"`{kind:'ttl',days:N}` expires N days from mint.",
		invalid_reason: ERROR_TOKEN_LIFETIME_INVALID
	})
});
export type AccountTokenCreateInput = Infer<typeof AccountTokenCreateInput>;

export const AccountTokenCreateOutput = object({
	ok: literal(true),
	token: meta(string, { description: 'Raw token — shown once, store securely.' }),
	id: ApiTokenId,
	name: string,
	expires_at: meta(nullable(Timestamp), {
		description: 'ISO 8601 expiry, or `null` for an eternal token.'
	})
});
export type AccountTokenCreateOutput = Infer<typeof AccountTokenCreateOutput>;

export const AccountTokenFindInput = fuz_void;
export type AccountTokenFindInput = Infer<typeof AccountTokenFindInput>;

export const AccountTokenFindOutput = object({
	tokens: array(ClientApiTokenJson)
});
export type AccountTokenFindOutput = Infer<typeof AccountTokenFindOutput>;

export const AccountTokenRevokeInput = object({
	token_id: meta(ApiTokenId, {
		id_access: { kind: 'own', grain: 'account' },
		description: 'Public API token id (e.g. `tok_<12 chars>`).'
	})
});
export type AccountTokenRevokeInput = Infer<typeof AccountTokenRevokeInput>;

/** Output for `account_token_revoke`. `revoked` is `false` when the account has no such token, whether or not another account does. */
export const AccountTokenRevokeOutput = object({
	ok: literal(true),
	revoked: boolean
});
export type AccountTokenRevokeOutput = Infer<typeof AccountTokenRevokeOutput>;

// -- Action specs -----------------------------------------------------------

export const account_verify_action_spec = {
	method: 'account_verify',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'none' },
	side_effects: false,
	input: AccountVerifyInput,
	output: SessionAccountJson,
	async: true,
	description: 'Verify the current session and echo the caller account.'
} satisfies RequestResponseActionSpec;

export const account_session_find_action_spec = {
	method: 'account_session_find',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'none' },
	side_effects: false,
	input: AccountSessionFindInput,
	output: AccountSessionFindOutput,
	async: true,
	description: 'List auth sessions for the current account.'
} satisfies RequestResponseActionSpec;

/**
 * Session-only (`docs/security.md` §Credential-channel gating): a leaked API token could
 * otherwise list the sessions and revoke each, which is `account_session_revoke_all`.
 */
export const account_session_revoke_action_spec = {
	method: 'account_session_revoke',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'none', credential_types: ['session'] },
	side_effects: true,
	input: AccountSessionRevokeInput,
	output: AccountSessionRevokeOutput,
	async: true,
	description: 'Revoke a single auth session for the current account (IDOR-guarded).',
	rate_limit: 'account'
} satisfies RequestResponseActionSpec;

/** Session-only (`docs/security.md` §Credential-channel gating). */
export const account_session_revoke_all_action_spec = {
	method: 'account_session_revoke_all',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'none', credential_types: ['session'] },
	side_effects: true,
	input: AccountSessionRevokeAllInput,
	output: AccountSessionRevokeAllOutput,
	async: true,
	description: 'Revoke every auth session for the current account.',
	rate_limit: 'account'
} satisfies RequestResponseActionSpec;

/**
 * Session-only (`docs/security.md` §Credential-channel gating).
 *
 * `rate_limit: 'account'` bounds how fast tokens are created, which `max_tokens` doesn't: a
 * create past the cap evicts an old token and succeeds, and each writes a `token_create`
 * audit row.
 */
export const account_token_create_action_spec = {
	method: 'account_token_create',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'none', credential_types: ['session'] },
	side_effects: true,
	input: AccountTokenCreateInput,
	output: AccountTokenCreateOutput,
	async: true,
	description: 'Create an API token for the current account. Raw token is returned once.',
	rate_limit: 'account'
} satisfies RequestResponseActionSpec;

export const account_token_find_action_spec = {
	method: 'account_token_find',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'none' },
	side_effects: false,
	input: AccountTokenFindInput,
	output: AccountTokenFindOutput,
	async: true,
	description: 'List API tokens for the current account. Hashes are never returned.'
} satisfies RequestResponseActionSpec;

/** Session-only (`docs/security.md` §Credential-channel gating). */
export const account_token_revoke_action_spec = {
	method: 'account_token_revoke',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'none', credential_types: ['session'] },
	side_effects: true,
	input: AccountTokenRevokeInput,
	output: AccountTokenRevokeOutput,
	async: true,
	description: 'Revoke an API token for the current account (IDOR-guarded).',
	rate_limit: 'account'
} satisfies RequestResponseActionSpec;

/** The self-service account action specs, for codegen and frontend registries. */
export const all_account_action_specs: Array<RequestResponseActionSpec> = [
	account_verify_action_spec,
	account_session_find_action_spec,
	account_session_revoke_action_spec,
	account_session_revoke_all_action_spec,
	account_token_create_action_spec,
	account_token_find_action_spec,
	account_token_revoke_action_spec
];
