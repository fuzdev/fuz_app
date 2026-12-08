<script lang="ts">
	/**
	 * Admin invites manager — list (`invite_list`, a keyset page at a time
	 * through `ListPager`, with "load more"), create (`invite_create`), and
	 * delete (`invite_delete`) RPC actions through `admin_invites_rpc_context`.
	 * Its counts are of the loaded invites, `N+` while more pages exist.
	 * Embeds `OpenSignupToggle` so the same surface controls both the
	 * invite-only and open-signup flows.
	 *
	 * @module
	 */

	import PendingButton from '@fuzdev/fuz_ui/PendingButton.svelte';

	import { AdminInvitesState, admin_invites_rpc_context } from './admin_invites_state.svelte.ts';
	import ConfirmButton from './ConfirmButton.svelte';
	import Datatable from './Datatable.svelte';
	import type { DatatableColumn } from './datatable.ts';
	import type { InviteWithUsernamesJson } from '../auth/invite_schema.ts';
	import { format_relative_time, format_datetime_local, truncate_uuid } from './ui_format.ts';
	import OpenSignupToggle from './OpenSignupToggle.svelte';
	import { fuz_app_labels_context } from './fuz_app_labels.ts';
	import { format_request_error } from './request_error.ts';

	const get_labels = fuz_app_labels_context.get();
	const labels = $derived(get_labels());
	const get_rpc = admin_invites_rpc_context.get();
	const admin_invites = new AdminInvitesState({ get_rpc });

	let invite_email = $state.raw('');
	let invite_username = $state.raw('');

	// a list failure, else a create's: one line above the table
	const invites_error = $derived(admin_invites.pages.list.error ?? admin_invites.create.error);

	const can_create = $derived(
		(invite_email.trim() || invite_username.trim()) && !admin_invites.create.loading
	);

	const handle_create = async (): Promise<void> => {
		if (!can_create) return;
		const success = await admin_invites.submit_create(
			invite_email.trim() || undefined,
			invite_username.trim() || undefined
		);
		if (success) {
			invite_email = '';
			invite_username = '';
		}
	};

	void admin_invites.pages.fetch();

	const columns: Array<DatatableColumn<InviteWithUsernamesJson>> = [
		{ key: 'email', label: 'email', width: 180, format: (v) => v ?? '-' },
		{ key: 'username', label: 'username', width: 140, format: (v) => v ?? '-' },
		{ key: 'claimed_at', label: 'status', width: 160 },
		{ key: 'created_at', label: 'created', width: 100 },
		{ key: 'created_by', label: 'created by', width: 120 },
		{ key: 'id', label: 'actions', width: 100 }
	];
</script>

<section>
	<h1>Invites</h1>
	<fieldset>
		<legend>Signup</legend>
		<OpenSignupToggle />
	</fieldset>
	{#if admin_invites.invite_count > 0}
		{@const more = admin_invites.pages.has_more ? '+' : ''}
		<p>
			<span class="chip palette_a">
				{admin_invites.unclaimed_count}{more} unclaimed / {admin_invites.invite_count}{more} total
			</span>
		</p>
	{/if}

	<form
		class="width_atmost_md mb_lg"
		onsubmit={(e) => {
			e.preventDefault();
			void handle_create();
		}}
	>
		<fieldset class="row gap_sm">
			<legend>Invite Target</legend>
			<label class="flex-grow:1">
				<div class="title">email</div>
				<input
					type="email"
					bind:value={invite_email}
					placeholder="email (optional)"
					disabled={admin_invites.create.loading}
				/>
			</label>
			<label class="flex-grow:1">
				<div class="title">username</div>
				<input
					type="text"
					bind:value={invite_username}
					placeholder="username (optional)"
					disabled={admin_invites.create.loading}
				/>
			</label>
		</fieldset>
		<PendingButton
			pending={admin_invites.create.loading}
			disabled={!can_create}
			onclick={handle_create}
		>
			create invite
		</PendingButton>
	</form>

	{#if invites_error}
		<p class="color_c_50">{format_request_error(invites_error, labels)}</p>
	{/if}

	{#if admin_invites.pages.list.loading}
		<p class="text_50">loading invites...</p>
	{:else}
		<Datatable {columns} rows={admin_invites.pages.items} row_key={(row) => row.id} height="400px">
			{#snippet cell(column, row)}
				{#if column.key === 'claimed_at'}
					{#if row.claimed_at}
						<span class="chip palette_b">claimed</span>
						<span class="text_50 font_size_sm" title={format_datetime_local(row.claimed_at)}>
							{#if row.claimed_by_username}
								by {row.claimed_by_username}
							{/if}
							{format_relative_time(row.claimed_at)}
						</span>
					{:else}
						<span class="chip">unclaimed</span>
					{/if}
				{:else if column.key === 'created_at'}
					<span title={format_datetime_local(row.created_at)}>
						{format_relative_time(row.created_at)}
					</span>
				{:else if column.key === 'created_by'}
					<span class="text_50">
						{row.created_by_username ?? (row.created_by ? truncate_uuid(row.created_by) : '-')}
					</span>
				{:else if column.key === 'id'}
					{#if !row.claimed_at}
						{@const remove_error = admin_invites.remove.error(row.id)}
						<ConfirmButton
							onconfirm={() => admin_invites.submit_delete(row.id)}
							title="delete invite"
							class="sized_sm"
							label="delete"
							pending={admin_invites.remove.loading(row.id)}
						/>
						{#if remove_error}
							<span class="color_c_50 font_size_sm">
								{format_request_error(remove_error, labels)}
							</span>
						{/if}
					{:else}
						<span class="text_50">-</span>
					{/if}
				{:else if column.format}
					{column.format(row[column.key], row)}
				{:else}
					{row[column.key]}
				{/if}
			{/snippet}
		</Datatable>
		{#if admin_invites.pages.has_more}
			<PendingButton
				pending={admin_invites.pages.more.loading}
				onclick={() => admin_invites.pages.fetch_more()}
			>
				load more
			</PendingButton>
		{/if}
		{#if admin_invites.pages.more.error}
			<p class="color_c_50">{format_request_error(admin_invites.pages.more.error, labels)}</p>
		{/if}
	{/if}
</section>
