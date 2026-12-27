<!--
@component

The logged-in account's sessions, each with a revoke button, and a confirmed revoke-all once
there is more than one.

This browser's own session (`is_current`) has a log-out button instead. A revoke-all that
succeeds logs out too (`AuthState.logout`), and checks the session when that logout fails, so
the page isn't left acting on a dead session.

Needs `account_sessions_rpc_context` and `auth_state_context`.
-->
<script lang="ts">
	import { auth_state_context } from './auth_state.svelte.ts';
	import ConfirmButton from '@fuzdev/fuz_ui/ConfirmButton.svelte';
	import {
		AccountSessionsState,
		account_sessions_rpc_context
	} from './account_sessions_state.svelte.ts';
	import { format_datetime_local, truncate_uuid } from './ui_format.ts';
	import { fuz_app_texts_context } from './fuz_app_texts.ts';
	import { format_request_error } from './request_error.ts';
	import Datatable from './Datatable.svelte';
	import type { DatatableColumn } from './datatable.ts';
	import type { AuthSessionJson } from '../auth/account_schema.ts';

	const auth_state = auth_state_context.get();
	const get_texts = fuz_app_texts_context.get();
	const texts = $derived(get_texts());
	const get_rpc = account_sessions_rpc_context.get();
	const account_sessions = new AccountSessionsState({ get_rpc });

	void account_sessions.fetch();

	let logging_out = $state(false);

	// in place of a revoke for the current session: a logout clears the cookie too
	const handle_logout = async (): Promise<void> => {
		logging_out = true;
		try {
			await auth_state.logout();
		} finally {
			logging_out = false;
		}
	};

	const handle_revoke_all = async (): Promise<void> => {
		await account_sessions.submit_revoke_all();
		// a superseded or aborted run revoked nothing this call can vouch for
		if (!account_sessions.revoke_all.succeeded) return;
		// the session is already dead, so a failed logout must not leave the tab signed in:
		// `check_session` signs it out on any answer but a live session's
		if (!(await auth_state.logout())) await auth_state.check_session();
	};

	const columns: Array<DatatableColumn<AuthSessionJson>> = $derived([
		{ key: 'id', label: texts.session(), width: 140 },
		{ key: 'created_at', label: texts.session_created(), width: 120 },
		{ key: 'expires_at', label: texts.session_expires(), width: 120 },
		{ key: 'account_id', label: '', width: 100 }
	]);
</script>

<section>
	<h2>
		{texts.sessions()}
		{#if account_sessions.active_count > 0}
			<span class="chip palette_a">
				{texts.active_session_count({ count: account_sessions.active_count })}
			</span>
		{/if}
	</h2>

	{#if account_sessions.load.loading}
		<p class="text_50">{texts.loading_sessions()}</p>
	{:else if account_sessions.load.error}
		<p class="negative_60">{format_request_error(account_sessions.load.error, texts)}</p>
	{:else}
		{@const revoke_all_error = account_sessions.revoke_all.error}
		{#if revoke_all_error}
			<p class="negative_60">{format_request_error(revoke_all_error, texts)}</p>
		{/if}
		{#if account_sessions.active_count > 1}
			<div class="mb_md">
				<ConfirmButton
					onconfirm={() => handle_revoke_all()}
					title={texts.revoke_all_sessions()}
					label={texts.revoke_all()}
					pending={account_sessions.revoke_all.loading}
				/>
			</div>
		{/if}
		<Datatable {columns} rows={account_sessions.sessions} row_key={(row) => row.id} height="300px">
			{#snippet cell(column, row)}
				{#if column.key === 'id'}
					{#if row.is_current}
						<span class="chip palette_a">{texts.session_current()}</span>
					{:else}
						<span class="chip palette_b">{texts.session_active()}</span>
					{/if}
					<code class="text_50">{truncate_uuid(row.id)}</code>
				{:else if column.key === 'created_at'}
					<span title={format_datetime_local(row.created_at)}>
						{texts.relative_time({ timestamp: row.created_at })}
					</span>
				{:else if column.key === 'expires_at'}
					<span title={format_datetime_local(row.expires_at)}>
						{texts.relative_time({ timestamp: row.expires_at })}
					</span>
				{:else if column.key === 'account_id'}
					{#if row.is_current}
						<button type="button" disabled={logging_out} onclick={() => handle_logout()}>
							{logging_out ? texts.logging_out() : texts.log_out()}
						</button>
					{:else}
						{@const revoking = account_sessions.revoke.loading(row.id)}
						{@const revoke_error = account_sessions.revoke.error(row.id)}
						<button
							type="button"
							disabled={revoking}
							onclick={() => account_sessions.submit_revoke(row.id)}
						>
							{revoking ? texts.revoking() : texts.revoke()}
						</button>
						{#if revoke_error}
							<span class="negative_60 font_size_sm">
								{format_request_error(revoke_error, texts)}
							</span>
						{/if}
					{/if}
				{:else if column.format}
					{column.format(row[column.key], row)}
				{:else}
					{row[column.key]}
				{/if}
			{/snippet}
		</Datatable>
	{/if}
</section>
