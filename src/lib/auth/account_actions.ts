/**
 * Account RPC action handlers — self-service operations for the authenticated
 * account.
 *
 * Seven `request_response` actions bound to handlers:
 *
 * - Session reads: `account_verify`, `account_session_list`.
 * - Session mutations: `account_session_revoke`, `account_session_revoke_all`.
 * - API token management: `account_token_create`, `account_token_list`,
 *   `account_token_revoke`.
 *
 * The action specs themselves live in `auth/account_action_specs.ts`. Every spec
 * declares `auth: {account: 'required', actor: 'none'}` so the dispatcher
 * enforces account-grain auth before the handler runs. Revoke operations are
 * account-scoped (via
 * `query_session_revoke_for_account` / `query_revoke_api_token_for_account`)
 * so passing another account's session or token id returns `revoked: false`
 * rather than revealing whether the id exists.
 *
 * Every handler that ends a credential closes the connections it opened,
 * after the handler's transaction commits (`queue_connection_close` on
 * `deps.connection_closer`): the two session revokes, the token revoke, and
 * `account_token_create` for the tokens its cap evicts.
 *
 * Counterpart to `auth/account_routes.ts`, which keeps the cookie-lifecycle flows
 * (`login`, `logout`, `password`, `signup`, `bootstrap`) on REST.
 *
 * @module
 */

import { to_error_message } from '@fuzdev/fuz_util/error.ts';

import { rpc_action, type ActionAuthContext, type RpcAction } from '../actions/action_types.ts';
import { jsonrpc_errors } from '../http/jsonrpc_errors.ts';
import { ERROR_AUTHENTICATION_REQUIRED } from '../http/error_schemas.ts';
import { queue_connection_close } from '../actions/connection_closer.ts';
import type { SessionAccountJson } from './account_schema.ts';
import { query_account_lock_live, query_account_summary } from './account_queries.ts';
import {
	query_session_is_live,
	query_session_list_for_account,
	query_session_revoke_for_account,
	query_session_revoke_all_for_account
} from './session_queries.ts';
import {
	query_api_token_enforce_limit,
	query_api_token_list_for_account,
	query_create_api_token,
	query_revoke_api_token_for_account
} from './api_token_queries.ts';
import {
	parse_stored_token_scope,
	serialize_token_scope,
	token_scope_from_input,
	token_scope_label
} from './token_scope.ts';
import { token_lifetime_to_expires_at } from './token_lifetime.ts';
import { generate_api_token } from './api_token.ts';
import { DEFAULT_MAX_TOKENS } from './account_route_schema.ts';
import type { RevokingActionFactoryDeps } from './deps.ts';
import { to_iso8601_seconds } from '../timestamp.ts';
import {
	account_verify_action_spec,
	account_session_list_action_spec,
	account_session_revoke_action_spec,
	account_session_revoke_all_action_spec,
	account_token_create_action_spec,
	account_token_list_action_spec,
	account_token_revoke_action_spec,
	ERROR_TOKEN_SCOPE_INVALID,
	type VerifyInput,
	type SessionListInput,
	type SessionListOutput,
	type SessionRevokeInput,
	type SessionRevokeOutput,
	type SessionRevokeAllInput,
	type SessionRevokeAllOutput,
	type TokenCreateInput,
	type TokenCreateOutput,
	type TokenListInput,
	type TokenListOutput,
	type TokenRevokeInput,
	type TokenRevokeOutput
} from './account_action_specs.ts';

/** Options for `create_account_actions`. */
export interface AccountActionOptions {
	/**
	 * Max API tokens per account. When set, `account_token_create` enforces the
	 * cap via `query_api_token_enforce_limit` inside the same transaction —
	 * the oldest others are evicted once the cap is exceeded, never the token
	 * just minted. Default `DEFAULT_MAX_TOKENS`; pass `null` to disable the cap.
	 * Anything but `null` or a positive safe integer throws at construction.
	 */
	max_tokens?: number | null;
}

/**
 * Create the self-service account RPC actions.
 *
 * @param deps - `RevokingActionFactoryDeps` (`log`, `audit`,
 *   `connection_closer`). `audit.emit` writes a success row in the request
 *   transaction and a failure row via the captured pool; the bound emitter encapsulates `on_audit_event` fan-out and the
 *   optional `AuditLogConfig`. `connection_closer` closes a revoked
 *   credential's live connections after the revocation commits.
 * @param options - per-factory configuration
 * @returns the `RpcAction` array to spread into a `create_rpc_endpoint` call
 * @throws Error when `max_tokens` is neither `null` nor a positive safe integer
 */
export const create_account_actions = (
	deps: RevokingActionFactoryDeps,
	options: AccountActionOptions = {}
): Array<RpcAction> => {
	const { max_tokens = DEFAULT_MAX_TOKENS } = options;
	if (max_tokens !== null && (!Number.isSafeInteger(max_tokens) || max_tokens < 1)) {
		throw new Error(
			`create_account_actions: max_tokens must be null or a positive safe integer, got ${max_tokens}`
		);
	}
	const { connection_closer } = deps;

	// The account's summary read, live: the answer is the account itself, so
	// one deleted or purged since the credential leg is the dead credential's
	// 401, not a description of a removed account. The credential's own row is
	// the identity pair alone. Twin of the Rust verify's summary read.
	const verify_handler = async (
		_input: VerifyInput,
		ctx: ActionAuthContext
	): Promise<SessionAccountJson> => {
		const account = await query_account_summary(ctx, ctx.auth.account.id);
		if (!account) {
			throw jsonrpc_errors.unauthenticated('unauthenticated', {
				reason: ERROR_AUTHENTICATION_REQUIRED
			});
		}
		return account;
	};

	const session_list_handler = async (
		_input: SessionListInput,
		ctx: ActionAuthContext
	): Promise<SessionListOutput> => {
		const sessions = await query_session_list_for_account(ctx, ctx.auth.account.id);
		// no column holds it: the caller's own session is the one its credential hashes to
		return {
			sessions: sessions.map((session) => ({
				...session,
				is_current: session.id === ctx.session_hash
			}))
		};
	};

	const session_revoke_handler = async (
		input: SessionRevokeInput,
		ctx: ActionAuthContext
	): Promise<SessionRevokeOutput> => {
		const revoked = await query_session_revoke_for_account(
			ctx,
			input.session_id,
			ctx.auth.account.id
		);
		// Close the connections this session opened, once the revoke has
		// committed — queued, so it never runs before the commit or for a
		// revoke that rolled back, and it does not depend on the audit write
		// below. Only on success: a failed revoke carries a caller-supplied
		// session_id, and closing on it would let any account close another's
		// connections by guessing a hash. The audit listener repeats the close
		// on the announced row; closing is idempotent.
		if (revoked) {
			queue_connection_close(ctx, connection_closer, {
				kind: 'session',
				session_hash: input.session_id
			});
		}
		await deps.audit.emit(ctx, {
			event_type: 'session_revoke',
			outcome: revoked ? 'success' : 'failure',
			account_id: ctx.auth.account.id,
			ip: ctx.client_ip,
			// `credential_type` defense in depth — see `docs/security.md` §Credential-channel gating.
			metadata: { session_id: input.session_id, credential_type: ctx.credential_type ?? undefined }
		});
		return { ok: true, revoked };
	};

	const session_revoke_all_handler = async (
		_input: SessionRevokeAllInput,
		ctx: ActionAuthContext
	): Promise<SessionRevokeAllOutput> => {
		const count = await query_session_revoke_all_for_account(ctx, ctx.auth.account.id);
		// Post-commit close — see session_revoke_handler. Queued regardless of
		// `count` (today `count >= 1` always — the caller is using a session
		// it is revoking), symmetric with the admin revoke-all handlers in
		// `admin_actions.ts`, where `count: 0` is a real outcome.
		queue_connection_close(ctx, connection_closer, {
			kind: 'account',
			account_id: ctx.auth.account.id
		});
		await deps.audit.emit(ctx, {
			event_type: 'session_revoke_all',
			account_id: ctx.auth.account.id,
			ip: ctx.client_ip,
			metadata: { count, credential_type: ctx.credential_type ?? undefined }
		});
		return { ok: true, count };
	};

	const token_create_handler = async (
		input: TokenCreateInput,
		ctx: ActionAuthContext
	): Promise<TokenCreateOutput> => {
		const { token, id, token_hash } = generate_api_token();
		// `input.scope` is required by `TokenCreateInput` — default-deny at mint.
		// There is deliberately no permissive fallback here: an omitted scope is
		// a validation error upstream, not a full-authority token.
		const scope = token_scope_from_input(input.scope);
		// Over the stored-document cap is a malformed request, refused before
		// any write (the insert would otherwise throw it as a 500), with the
		// reason the schema declares for every other `scope` refusal. Twin of
		// the Rust spine's `invalid_params` on `TokenScopeError::TooLarge`.
		try {
			serialize_token_scope(scope);
		} catch (err) {
			throw jsonrpc_errors.invalid_params(`invalid scope: ${to_error_message(err)}`, {
				reason: ERROR_TOKEN_SCOPE_INVALID
			});
		}
		// `input.lifetime` is required for the same reason — an omitted lifetime
		// is a validation error, never an eternal token.
		const expires_at = token_lifetime_to_expires_at(input.lifetime);
		// The session that authorized this was read before the transaction. A
		// delete or a password change committed since mints nothing — refused as
		// the dead session it now is, the two losers one answer — and one still
		// to commit waits on the account lock and then revokes the token: both
		// write the account row before they revoke (`query_account_lock_live`,
		// then `query_session_is_live`, which sees a revoke committed before
		// the lock was granted).
		const session_hash = ctx.session_hash;
		if (
			!(await query_account_lock_live(ctx, ctx.auth.account.id)) ||
			session_hash === null ||
			!(await query_session_is_live(ctx, session_hash, ctx.auth.account.id))
		) {
			throw jsonrpc_errors.unauthenticated('unauthenticated', {
				reason: ERROR_AUTHENTICATION_REQUIRED
			});
		}
		await query_create_api_token(
			ctx,
			id,
			ctx.auth.account.id,
			input.name,
			token_hash,
			scope,
			expires_at
		);
		if (max_tokens != null) {
			const evicted = await query_api_token_enforce_limit(ctx, ctx.auth.account.id, id, max_tokens);
			// The cap deleted the evicted rows; the connections they opened end
			// only when closed, and only after the commit — the same post-commit
			// close the revocations use. No audit row: there is no eviction
			// event, and `token_create` records the mint that caused it.
			for (const api_token_id of evicted) {
				queue_connection_close(ctx, connection_closer, { kind: 'token', api_token_id });
			}
		}
		await deps.audit.emit(ctx, {
			event_type: 'token_create',
			account_id: ctx.auth.account.id,
			ip: ctx.client_ip,
			metadata: {
				token_id: id,
				name: input.name,
				credential_type: ctx.credential_type ?? undefined
			}
		});
		return {
			ok: true,
			token,
			id,
			name: input.name,
			// the canonical wire shape, matching what `token_list` reads back
			// through `api_token`'s ISO-8601 projection
			expires_at: expires_at === null ? null : to_iso8601_seconds(expires_at)
		};
	};

	const token_list_handler = async (
		_input: TokenListInput,
		ctx: ActionAuthContext
	): Promise<TokenListOutput> => {
		const rows = await query_api_token_list_for_account(ctx, ctx.auth.account.id);
		// Project the stored document down to its display label. Display-only, so
		// an unreadable document degrades to a marker rather than failing the
		// list — the opposite of the resolve path, and deliberately so: this is
		// the surface an operator uses to *find* a bad token.
		const tokens = rows.map(({ scope, ...rest }) => {
			const parsed = parse_stored_token_scope(scope);
			return { ...rest, scope: parsed ? token_scope_label(parsed) : 'unreadable' };
		});
		return { tokens };
	};

	const token_revoke_handler = async (
		input: TokenRevokeInput,
		ctx: ActionAuthContext
	): Promise<TokenRevokeOutput> => {
		const revoked = await query_revoke_api_token_for_account(
			ctx,
			input.token_id,
			ctx.auth.account.id
		);
		// Post-commit close, on success only — see session_revoke_handler.
		if (revoked) {
			queue_connection_close(ctx, connection_closer, {
				kind: 'token',
				api_token_id: input.token_id
			});
		}
		await deps.audit.emit(ctx, {
			event_type: 'token_revoke',
			outcome: revoked ? 'success' : 'failure',
			account_id: ctx.auth.account.id,
			ip: ctx.client_ip,
			metadata: { token_id: input.token_id, credential_type: ctx.credential_type ?? undefined }
		});
		return { ok: true, revoked };
	};

	return [
		rpc_action(account_verify_action_spec, verify_handler),
		rpc_action(account_session_list_action_spec, session_list_handler),
		rpc_action(account_session_revoke_action_spec, session_revoke_handler),
		rpc_action(account_session_revoke_all_action_spec, session_revoke_all_handler),
		rpc_action(account_token_create_action_spec, token_create_handler),
		rpc_action(account_token_list_action_spec, token_list_handler),
		rpc_action(account_token_revoke_action_spec, token_revoke_handler)
	];
};
