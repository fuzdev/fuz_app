/**
 * Wires a typed throwing RPC client to the four RPC contexts the admin components read. In the
 * admin shell's layout:
 *
 * ```ts
 * // `api` is from `create_frontend_rpc_client`
 * provide_admin_rpc_contexts(create_admin_rpc_adapters(api));
 * ```
 *
 * `AccountSessions` isn't an admin component, and its `account_sessions_rpc_context` is set apart
 * (`create_account_sessions_rpc_adapter`).
 *
 * @module
 */

import type {
	AdminAccountFindInput,
	AdminAccountFindOutput,
	AccountDeleteInput,
	AccountDeleteOutput,
	AccountUndeleteInput,
	AccountUndeleteOutput,
	AccountLockoutClearInput,
	AccountLockoutClearOutput,
	AdminSessionFindInput,
	AdminSessionFindOutput,
	AdminSessionRevokeAllInput,
	AdminSessionRevokeAllOutput,
	AdminTokenRevokeAllInput,
	AdminTokenRevokeAllOutput,
	AuditLogFindInput,
	AuditLogFindOutput,
	AuditLogRoleGrantHistoryInput,
	AuditLogRoleGrantHistoryOutput,
	InviteCreateInput,
	InviteCreateOutput,
	InviteDeleteInput,
	InviteDeleteOutput,
	InviteFindInput,
	InviteFindOutput,
	AppSettingsGetInput,
	AppSettingsGetOutput,
	AppSettingsUpdateInput,
	AppSettingsUpdateOutput
} from '../auth/admin_action_specs.ts';
import type {
	RoleGrantOfferCreateInput,
	RoleGrantOfferCreateOutput,
	RoleGrantOfferRetractInput,
	RoleGrantOfferRetractOutput,
	RoleGrantRevokeInput,
	RoleGrantRevokeOutput
} from '../auth/role_grant_offer_action_specs.ts';
import {
	admin_accounts_rpc_context,
	type AdminAccountsRpc
} from './admin_accounts_state.svelte.ts';
import { admin_invites_rpc_context, type AdminInvitesRpc } from './admin_invites_state.svelte.ts';
import { audit_log_rpc_context, type AuditLogRpc } from './audit_log_state.svelte.ts';
import { app_settings_rpc_context, type AppSettingsRpc } from './app_settings_state.svelte.ts';
import { format_scope_context, type FormatScope } from './format_scope.ts';

/**
 * The wire methods `create_admin_rpc_adapters` calls. The `api` of `create_frontend_rpc_client`, a
 * `ThrowingApi<FrontendActionsApi>`, has them when its specs include the admin and role grant
 * offer actions.
 *
 * For a client of your own, each method resolves to the action's output, or throws an `Error`
 * with the JSON-RPC error's `code` and `data`, which the state classes read (`to_request_error`).
 */
export interface AdminRpcApi {
	admin_account_find: (input?: AdminAccountFindInput) => Promise<AdminAccountFindOutput>;
	account_delete: (input: AccountDeleteInput) => Promise<AccountDeleteOutput>;
	account_undelete: (input: AccountUndeleteInput) => Promise<AccountUndeleteOutput>;
	account_lockout_clear: (input: AccountLockoutClearInput) => Promise<AccountLockoutClearOutput>;
	admin_session_find: (input?: AdminSessionFindInput) => Promise<AdminSessionFindOutput>;
	admin_session_revoke_all: (
		input: AdminSessionRevokeAllInput
	) => Promise<AdminSessionRevokeAllOutput>;
	admin_token_revoke_all: (input: AdminTokenRevokeAllInput) => Promise<AdminTokenRevokeAllOutput>;
	audit_log_find: (input?: AuditLogFindInput) => Promise<AuditLogFindOutput>;
	audit_log_role_grant_history: (
		input?: AuditLogRoleGrantHistoryInput
	) => Promise<AuditLogRoleGrantHistoryOutput>;
	invite_find: (input?: InviteFindInput) => Promise<InviteFindOutput>;
	invite_create: (input: InviteCreateInput) => Promise<InviteCreateOutput>;
	invite_delete: (input: InviteDeleteInput) => Promise<InviteDeleteOutput>;
	app_settings_get: (input?: AppSettingsGetInput) => Promise<AppSettingsGetOutput>;
	app_settings_update: (input: AppSettingsUpdateInput) => Promise<AppSettingsUpdateOutput>;
	role_grant_offer_create: (
		input: RoleGrantOfferCreateInput
	) => Promise<RoleGrantOfferCreateOutput>;
	role_grant_offer_retract: (
		input: RoleGrantOfferRetractInput
	) => Promise<RoleGrantOfferRetractOutput>;
	role_grant_revoke: (input: RoleGrantRevokeInput) => Promise<RoleGrantRevokeOutput>;
}

export interface AdminRpcAdapters {
	admin_accounts: AdminAccountsRpc;
	admin_invites: AdminInvitesRpc;
	audit_log: AuditLogRpc;
	app_settings: AppSettingsRpc;
}

/**
 * The four admin RPC adapters over a typed throwing RPC client. Each method passes its params to
 * one action. `admin_accounts.create_role_grant` makes an offer (`role_grant_offer_create`), not a
 * grant.
 */
export const create_admin_rpc_adapters = (api: AdminRpcApi): AdminRpcAdapters => ({
	admin_accounts: {
		find_accounts: (params) => api.admin_account_find(params),
		delete_account: (params) => api.account_delete(params),
		undelete_account: (params) => api.account_undelete(params),
		clear_lockout: (params) => api.account_lockout_clear(params),
		find_sessions: (params) => api.admin_session_find(params),
		create_role_grant: (params) => api.role_grant_offer_create(params),
		revoke_role_grant: (params) => api.role_grant_revoke(params),
		retract_offer: (params) => api.role_grant_offer_retract(params),
		revoke_all_sessions: (params) => api.admin_session_revoke_all(params),
		revoke_all_tokens: (params) => api.admin_token_revoke_all(params)
	},
	admin_invites: {
		find: (params) => api.invite_find(params),
		create: (params) => api.invite_create(params),
		delete: (params) => api.invite_delete(params)
	},
	audit_log: {
		find: (params) => api.audit_log_find(params),
		role_grant_history: (params) => api.audit_log_role_grant_history(params)
	},
	app_settings: {
		get: (params) => api.app_settings_get(params),
		update: (params) => api.app_settings_update(params)
	}
});

export interface ProvideAdminRpcContextsOptions {
	/**
	 * Labels the scope of a role grant or an offer, set as `format_scope_context`, whose default
	 * shows the truncated uuid.
	 */
	format_scope?: FormatScope;
}

/**
 * Set the four admin RPC contexts, and `format_scope_context` when `options.format_scope` is given.
 *
 * Call it while a component above the admin ones initializes, such as the admin shell's layout,
 * since it sets Svelte contexts.
 */
export const provide_admin_rpc_contexts = (
	adapters: AdminRpcAdapters,
	options?: ProvideAdminRpcContextsOptions
): void => {
	admin_accounts_rpc_context.set(() => adapters.admin_accounts);
	admin_invites_rpc_context.set(() => adapters.admin_invites);
	audit_log_rpc_context.set(() => adapters.audit_log);
	app_settings_rpc_context.set(() => adapters.app_settings);
	if (options?.format_scope) {
		const { format_scope } = options;
		format_scope_context.set(() => format_scope);
	}
};
