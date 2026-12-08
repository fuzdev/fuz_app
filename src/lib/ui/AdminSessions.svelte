<script lang="ts">
	/**
	 * Cross-account active session list, a keyset page at a time through
	 * `ListPager` with "load more", with per-account revoke-all controls for
	 * sessions and tokens. Listing (`admin_session_list`) and both
	 * revoke-all mutations (`admin_session_revoke_all`,
	 * `admin_token_revoke_all`) reuse `admin_accounts_rpc_context` — a single
	 * adapter backs both `AdminSessionsState` and `AdminAccountsState`.
	 *
	 * @module
	 */

	import PendingButton from '@fuzdev/fuz_ui/PendingButton.svelte';

	import { AdminSessionsState } from './admin_sessions_state.svelte.ts';
	import { admin_accounts_rpc_context } from './admin_accounts_state.svelte.ts';
	import { format_datetime_local, truncate_uuid } from './ui_format.ts';
	import ConfirmButton from './ConfirmButton.svelte';
	import Datatable from './Datatable.svelte';
	import type { DatatableColumn } from './datatable.ts';
	import type { AdminSessionJson } from '../auth/audit_log_schema.ts';
	import { fuz_app_labels_context } from './fuz_app_labels.ts';
	import { format_request_error } from './request_error.ts';

	const get_labels = fuz_app_labels_context.get();
	const labels = $derived(get_labels());
	const get_rpc = admin_accounts_rpc_context.get();
	const admin_sessions = new AdminSessionsState({ get_rpc });

	void admin_sessions.pages.fetch();

	const columns: Array<DatatableColumn<AdminSessionJson>> = $derived([
		{ key: 'username', label: labels.admin_user(), width: 120 },
		{ key: 'id', label: labels.session(), width: 130 },
		{ key: 'created_at', label: labels.session_created(), width: 100 },
		{ key: 'expires_at', label: labels.session_expires(), width: 100 },
		{ key: 'account_id', label: '', width: 220 }
	]);
</script>

<section>
	<h1>{labels.admin_active_sessions()}</h1>
	{#if admin_sessions.active_count > 0}
		<p>
			<span class="chip palette_a">
				{admin_sessions.pages.has_more
					? labels.admin_active_session_count_at_least({ count: admin_sessions.active_count })
					: labels.active_session_count({ count: admin_sessions.active_count })}
			</span>
		</p>
	{/if}

	{#if admin_sessions.pages.list.loading}
		<p class="text_50">{labels.loading_sessions()}</p>
	{:else if admin_sessions.pages.list.error}
		<p class="color_c_50">{format_request_error(admin_sessions.pages.list.error, labels)}</p>
	{:else}
		<Datatable {columns} rows={admin_sessions.pages.items} row_key={(row) => row.id} height="400px">
			{#snippet cell(column, row)}
				{#if column.key === 'id'}
					<code class="font_size_sm text_50">{truncate_uuid(row.id)}</code>
				{:else if column.key === 'created_at'}
					<span title={format_datetime_local(row.created_at)}>
						{labels.relative_time({ timestamp: row.created_at })}
					</span>
				{:else if column.key === 'expires_at'}
					<span title={format_datetime_local(row.expires_at)}>
						{labels.relative_time({ timestamp: row.expires_at })}
					</span>
				{:else if column.key === 'account_id'}
					{@const revoke_sessions_error = admin_sessions.revoke_sessions.error(row.account_id)}
					{@const revoke_tokens_error = admin_sessions.revoke_tokens.error(row.account_id)}
					<ConfirmButton
						onconfirm={() => admin_sessions.submit_revoke_sessions(row.account_id)}
						title={labels.admin_revoke_sessions_username({ username: row.username })}
						class="sized_sm"
						label={labels.admin_revoke_sessions()}
						pending={admin_sessions.revoke_sessions.loading(row.account_id)}
					/>
					{#if revoke_sessions_error}
						<span class="color_c_50 font_size_sm">
							{format_request_error(revoke_sessions_error, labels)}
						</span>
					{/if}
					<ConfirmButton
						onconfirm={() => admin_sessions.submit_revoke_tokens(row.account_id)}
						title={labels.admin_revoke_tokens_username({ username: row.username })}
						class="sized_sm"
						label={labels.admin_revoke_tokens()}
						pending={admin_sessions.revoke_tokens.loading(row.account_id)}
					/>
					{#if revoke_tokens_error}
						<span class="color_c_50 font_size_sm">
							{format_request_error(revoke_tokens_error, labels)}
						</span>
					{/if}
				{:else if column.format}
					{column.format(row[column.key], row)}
				{:else}
					{row[column.key]}
				{/if}
			{/snippet}
		</Datatable>
		{#if admin_sessions.pages.has_more}
			<PendingButton
				pending={admin_sessions.pages.more.loading}
				onclick={() => admin_sessions.pages.fetch_more()}
			>
				{labels.admin_load_more()}
			</PendingButton>
		{/if}
		{#if admin_sessions.pages.more.error}
			<p class="color_c_50">{format_request_error(admin_sessions.pages.more.error, labels)}</p>
		{/if}
	{/if}
</section>
