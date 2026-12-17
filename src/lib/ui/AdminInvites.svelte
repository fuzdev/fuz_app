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
	import ConfirmButton from '@fuzdev/fuz_ui/ConfirmButton.svelte';
	import Datatable from './Datatable.svelte';
	import type { DatatableColumn } from './datatable.ts';
	import type { InviteWithUsernamesJson } from '../auth/invite_schema.ts';
	import { format_datetime_local, truncate_uuid } from './ui_format.ts';
	import OpenSignupToggle from './OpenSignupToggle.svelte';
	import { fuz_app_texts_context } from './fuz_app_texts.ts';
	import { format_request_error } from './request_error.ts';

	const get_texts = fuz_app_texts_context.get();
	const texts = $derived(get_texts());
	const get_rpc = admin_invites_rpc_context.get();
	const admin_invites = new AdminInvitesState({ get_rpc });

	let invite_email = $state.raw('');
	let invite_username = $state.raw('');

	// a list failure, else a create's: one line above the table
	const invites_error = $derived(admin_invites.pages.list.error ?? admin_invites.create.error);

	const has_input = $derived(!!(invite_email.trim() || invite_username.trim()));
	// the button stays focusable while creating (`PendingButton` swallows the
	// clicks); this also guards the form's own submit
	const can_create = $derived(has_input && !admin_invites.create.loading);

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

	const columns: Array<DatatableColumn<InviteWithUsernamesJson>> = $derived([
		{ key: 'email', label: texts.admin_invite_email(), width: 180, format: (v) => v ?? '-' },
		{ key: 'username', label: texts.username(), width: 140, format: (v) => v ?? '-' },
		{ key: 'claimed_at', label: texts.admin_invite_status(), width: 160 },
		{ key: 'created_at', label: texts.admin_created(), width: 100 },
		{ key: 'created_by', label: texts.admin_created_by(), width: 120 },
		{ key: 'id', label: texts.admin_actions(), width: 100 }
	]);
</script>

<section>
	<h1>{texts.admin_invites()}</h1>
	<fieldset>
		<legend>{texts.admin_signup()}</legend>
		<OpenSignupToggle />
	</fieldset>
	{#if admin_invites.invite_count > 0}
		{@const counts = {
			unclaimed: admin_invites.unclaimed_count,
			total: admin_invites.invite_count
		}}
		<p>
			<span class="chip palette_a">
				{admin_invites.pages.has_more
					? texts.admin_invite_counts_at_least(counts)
					: texts.admin_invite_counts(counts)}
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
			<legend>{texts.admin_invite_target()}</legend>
			<label class="flex-grow:1">
				<div class="title">{texts.admin_invite_email()}</div>
				<input
					type="email"
					bind:value={invite_email}
					placeholder={texts.admin_invite_email_placeholder()}
					disabled={admin_invites.create.loading}
				/>
			</label>
			<label class="flex-grow:1">
				<div class="title">{texts.username()}</div>
				<input
					type="text"
					bind:value={invite_username}
					placeholder={texts.admin_invite_username_placeholder()}
					disabled={admin_invites.create.loading}
				/>
			</label>
		</fieldset>
		<PendingButton
			pending={admin_invites.create.loading}
			disabled={!has_input}
			onclick={handle_create}
		>
			{texts.admin_create_invite()}
		</PendingButton>
	</form>

	{#if invites_error}
		<p class="negative_60">{format_request_error(invites_error, texts)}</p>
	{/if}

	{#if admin_invites.pages.list.loading}
		<p class="text_50">{texts.admin_loading_invites()}</p>
	{:else}
		<Datatable {columns} rows={admin_invites.pages.items} row_key={(row) => row.id} height="400px">
			{#snippet cell(column, row)}
				{#if column.key === 'claimed_at'}
					{#if row.claimed_at}
						<span class="chip palette_b">{texts.admin_invite_claimed()}</span>
						<span class="text_50 font_size_sm" title={format_datetime_local(row.claimed_at)}>
							{#if row.claimed_by_username}
								{texts.admin_claimed_by({ username: row.claimed_by_username })}
							{/if}
							{texts.relative_time({ timestamp: row.claimed_at })}
						</span>
					{:else}
						<span class="chip">{texts.admin_invite_unclaimed()}</span>
					{/if}
				{:else if column.key === 'created_at'}
					<span title={format_datetime_local(row.created_at)}>
						{texts.relative_time({ timestamp: row.created_at })}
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
							title={texts.admin_delete_invite()}
							class="sized_sm"
							label={texts.admin_delete()}
							pending={admin_invites.remove.loading(row.id)}
						/>
						{#if remove_error}
							<span class="negative_60 font_size_sm">
								{format_request_error(remove_error, texts)}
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
				{texts.admin_load_more()}
			</PendingButton>
		{/if}
		{#if admin_invites.pages.more.error}
			<p class="negative_60">{format_request_error(admin_invites.pages.more.error, texts)}</p>
		{/if}
	{/if}
</section>
