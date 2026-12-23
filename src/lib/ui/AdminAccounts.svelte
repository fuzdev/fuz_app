<!--
@component

The admin accounts table: each account with its role grants and pending offers, and the
buttons to offer a role, revoke a grant, retract an offer, delete or reactivate the account,
and clear its lockout (`AdminAccountsState`).

It lists one page, the oldest `ADMIN_ACCOUNT_LIST_LIMIT_DEFAULT` accounts, and doesn't show when
there are more.

The grants are those of the account's oldest actor (`AdminAccountEntryJson`). A `+ role`
button makes a global offer, which the account has to accept. It is hidden when that offer
would be redundant (`can_offer_global_role`).

Needs `admin_accounts_rpc_context`. Labels scopes through `format_scope_context`.
-->
<script lang="ts">
	import {
		AdminAccountsState,
		admin_accounts_rpc_context,
		can_offer_global_role,
		grant_key
	} from './admin_accounts_state.svelte.ts';
	import ConfirmButton from '@fuzdev/fuz_ui/ConfirmButton.svelte';
	import Datatable from './Datatable.svelte';
	import type { DatatableColumn } from './datatable.ts';
	import type { AdminAccountEntryJson } from '../auth/account_schema.ts';
	import { format_datetime_local } from './ui_format.ts';
	import { format_scope_context, resolve_scope_label } from './format_scope.ts';
	import { fuz_app_texts_context } from './fuz_app_texts.ts';
	import { format_request_error } from './request_error.ts';

	const get_texts = fuz_app_texts_context.get();
	const texts = $derived(get_texts());
	const get_rpc = admin_accounts_rpc_context.get();
	const admin_accounts = new AdminAccountsState({ get_rpc });
	const get_format_scope = format_scope_context.get();
	const format_scope = $derived(get_format_scope());

	// `null` global label: global role_grants render no scope chip — the implicit default in admin tables.
	const scope_label = (scope_id: string | null, role: string): string | null =>
		resolve_scope_label(scope_id, role, format_scope, null);

	void admin_accounts.fetch();

	const columns: Array<DatatableColumn<AdminAccountEntryJson>> = $derived([
		{ key: 'account', label: texts.username(), width: 180 },
		{ key: 'role_grants', label: texts.admin_role_grants(), width: 240 },
		{ key: 'actor', label: texts.admin_grant(), width: 200 },
		{ key: 'pending_offers', label: texts.admin_manage(), width: 140 }
	]);
</script>

<section>
	<h1>{texts.admin_accounts()}</h1>
	{#if admin_accounts.account_count > 0}
		<p>
			<span class="chip palette_a">
				{texts.admin_account_count({ count: admin_accounts.account_count })}
			</span>
		</p>
	{/if}

	<label class="row gap_xs font_size_sm">
		<input
			type="checkbox"
			checked={admin_accounts.show_deleted}
			onchange={(e) => admin_accounts.set_show_deleted(e.currentTarget.checked)}
		/>
		{texts.admin_show_deleted()}
	</label>
	<p class="text_50 font_size_sm">{texts.admin_soft_delete_note()}</p>

	{#if admin_accounts.list.loading}
		<p class="text_50">{texts.admin_loading_accounts()}</p>
	{:else if admin_accounts.list.error}
		<p class="negative_60">{format_request_error(admin_accounts.list.error, texts)}</p>
	{:else}
		<Datatable
			{columns}
			rows={admin_accounts.accounts}
			row_key={(row) => row.account.id}
			height="400px"
		>
			{#snippet cell(column, row)}
				{#if column.key === 'account'}
					<strong>{row.account.username}</strong>
					{#if row.account.email}
						<span class="text_50 font_size_sm">
							{row.account.email}
							{#if row.account.email_verified}
								<span class="chip font_size_sm palette_b">{texts.admin_email_verified()}</span>
							{:else}
								<span class="chip font_size_sm">{texts.admin_email_unverified()}</span>
							{/if}
						</span>
					{/if}
					<div class="text_50 font_size_sm" title={format_datetime_local(row.account.created_at)}>
						{texts.admin_joined({
							time: texts.relative_time({ timestamp: row.account.created_at })
						})}
					</div>
					{#if row.account.updated_at !== row.account.created_at}
						<div class="text_50 font_size_sm" title={format_datetime_local(row.account.updated_at)}>
							{texts.admin_updated({
								time: texts.relative_time({ timestamp: row.account.updated_at })
							})}
						</div>
					{/if}
				{:else if column.key === 'role_grants'}
					{#each row.role_grants as role_grant (role_grant.id)}
						{@const scope = scope_label(role_grant.scope_id, role_grant.role)}
						<div class="row">
							<span class="chip palette_b">{role_grant.role}</span>
							{#if scope !== null}
								<span class="text_50 font_size_sm" title={role_grant.scope_id ?? undefined}>
									{scope}
								</span>
							{/if}
							{#if role_grant.expires_at}
								<span
									class="text_50 font_size_sm"
									title={format_datetime_local(role_grant.expires_at)}
								>
									{texts.admin_expires({
										time: texts.relative_time({ timestamp: role_grant.expires_at })
									})}
								</span>
							{/if}
							{#if row.actor}
								{@const actor_id = row.actor.id}
								{@const revoke_error = admin_accounts.revoke.error(role_grant.id)}
								<ConfirmButton
									onconfirm={() => admin_accounts.submit_revoke(actor_id, role_grant.id)}
									title={texts.admin_revoke_role({ role: role_grant.role })}
									class="sized_sm"
									label={texts.revoke()}
									pending={admin_accounts.revoke.loading(role_grant.id)}
								/>
								{#if revoke_error}
									<span class="negative_60 font_size_sm">
										{format_request_error(revoke_error, texts)}
									</span>
								{/if}
							{/if}
						</div>
					{/each}
					{#each row.pending_offers as offer (offer.id)}
						{@const offer_scope = scope_label(offer.scope_id, offer.role)}
						{@const retract_error = admin_accounts.retract.error(offer.id)}
						<div class="row">
							<span
								class="chip"
								title={texts.admin_offer_awaiting({
									time: texts.relative_time({ timestamp: offer.expires_at })
								})}
							>
								{texts.admin_offer_pending({ role: offer.role, username: offer.from_username })}
							</span>
							{#if offer_scope !== null}
								<span class="text_50 font_size_sm" title={offer.scope_id ?? undefined}>
									{offer_scope}
								</span>
							{/if}
							<ConfirmButton
								onconfirm={() => admin_accounts.submit_retract(offer.id)}
								title={texts.admin_retract_offer()}
								class="sized_sm"
								label={texts.admin_retract()}
								pending={admin_accounts.retract.loading(offer.id)}
							/>
							{#if retract_error}
								<span class="negative_60 font_size_sm">
									{format_request_error(retract_error, texts)}
								</span>
							{/if}
						</div>
					{/each}
					{#if row.role_grants.length === 0 && row.pending_offers.length === 0}
						<span class="text_50">{texts.admin_none()}</span>
					{/if}
				{:else if column.key === 'actor'}
					{#each admin_accounts.grantable_roles as role (role)}
						{@const key = grant_key(row.account.id, role)}
						{@const grant_error = admin_accounts.grant.error(key)}
						{#if can_offer_global_role(row, role)}
							<ConfirmButton
								onconfirm={() => admin_accounts.submit_grant(row.account.id, role)}
								title={texts.admin_offer_role({ role })}
								class="sized_sm"
								label={`+ ${role}`}
								pending={admin_accounts.grant.loading(key)}
							>
								{#snippet popover_content(_popover, do_confirm)}
									<button
										type="button"
										class="palette_b background-color:var(--paper_100)"
										onclick={() => do_confirm()}
									>
										<span class="py_sm">
											{texts.admin_offer_role_to({ role, username: row.account.username })}
										</span>
									</button>
								{/snippet}
							</ConfirmButton>
							{#if grant_error}
								<span class="negative_60 font_size_sm">
									{format_request_error(grant_error, texts)}
								</span>
							{/if}
						{/if}
					{/each}
				{:else if column.key === 'pending_offers'}
					{#if row.account.deleted_at}
						{@const undelete_error = admin_accounts.undelete.error(row.account.id)}
						<span
							class="chip font_size_sm palette_c"
							title={format_datetime_local(row.account.deleted_at)}
						>
							{texts.admin_deleted({
								time: texts.relative_time({ timestamp: row.account.deleted_at })
							})}
						</span>
						<button
							type="button"
							class="sized_sm"
							disabled={admin_accounts.undelete.loading(row.account.id)}
							onclick={() => admin_accounts.submit_undelete(row.account.id)}
						>
							{texts.admin_reactivate()}
						</button>
						{#if undelete_error}
							<span class="negative_60 font_size_sm">
								{format_request_error(undelete_error, texts)}
							</span>
						{/if}
					{:else}
						{@const delete_error = admin_accounts.soft_delete.error(row.account.id)}
						{@const lockout_clear_error = admin_accounts.lockout_clear.error(row.account.id)}
						<ConfirmButton
							onconfirm={() => admin_accounts.submit_delete(row.account.id)}
							title={texts.admin_soft_delete({ username: row.account.username })}
							class="sized_sm"
							label={texts.admin_delete()}
							pending={admin_accounts.soft_delete.loading(row.account.id)}
						>
							{#snippet popover_content(_popover, do_confirm)}
								<button
									type="button"
									class="palette_c background-color:var(--paper_100)"
									onclick={() => do_confirm()}
								>
									<span class="py_sm">
										{texts.admin_soft_delete_reversible({ username: row.account.username })}
									</span>
								</button>
							{/snippet}
						</ConfirmButton>
						{#if delete_error}
							<span class="negative_60 font_size_sm">
								{format_request_error(delete_error, texts)}
							</span>
						{/if}
						<button
							type="button"
							class="sized_sm"
							title={texts.admin_clear_lockout_username({ username: row.account.username })}
							disabled={admin_accounts.lockout_clear.loading(row.account.id)}
							onclick={() => admin_accounts.submit_lockout_clear(row.account.id)}
						>
							{admin_accounts.lockout_clear.succeeded(row.account.id)
								? texts.admin_lockout_cleared()
								: texts.admin_clear_lockout()}
						</button>
						{#if lockout_clear_error}
							<span class="negative_60 font_size_sm">
								{format_request_error(lockout_clear_error, texts)}
							</span>
						{/if}
					{/if}
				{/if}
			{/snippet}
		</Datatable>
	{/if}
</section>
