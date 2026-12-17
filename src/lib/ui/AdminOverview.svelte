<script lang="ts">
	/**
	 * Admin dashboard — summary panels (accounts, sessions, invites, recent
	 * activity, security, system) fed by parallel fetches on mount.
	 * Consumes the admin RPC contexts plus `auth_state_context`. Recent
	 * activity is the newest slice of the audit log; the security counts come
	 * from their own queries (failed logins filtered server-side, role grant
	 * changes from the role-grant history), each fetched up to
	 * `AUDIT_LOG_LIST_LIMIT_MAX` rows and counted over the last 24 hours
	 * (`SECURITY_WINDOW_HOURS`) — `N+` when the cap may cut the window off.
	 * The session and invite panels count the first page of their keyset
	 * lists, `N+` while more pages exist.
	 *
	 * @module
	 */

	import { onMount } from 'svelte';
	import { resolve } from '$app/paths';
	import { split_text } from '@fuzdev/fuz_util/texts.ts';

	import { auth_state_context } from './auth_state.svelte.ts';
	import { AdminAccountsState, admin_accounts_rpc_context } from './admin_accounts_state.svelte.ts';
	import { AdminSessionsState } from './admin_sessions_state.svelte.ts';
	import { AdminInvitesState, admin_invites_rpc_context } from './admin_invites_state.svelte.ts';
	import { AuditLogState, audit_log_rpc_context } from './audit_log_state.svelte.ts';
	import { AppSettingsState, app_settings_rpc_context } from './app_settings_state.svelte.ts';
	import { AUDIT_LOG_LIST_LIMIT_MAX } from '../auth/admin_action_specs.ts';
	import { format_datetime_local, count_in_window } from './ui_format.ts';
	import ConfirmButton from '@fuzdev/fuz_ui/ConfirmButton.svelte';
	import { fuz_app_texts_context } from './fuz_app_texts.ts';
	import { format_request_error } from './request_error.ts';

	const get_texts = fuz_app_texts_context.get();
	const texts = $derived(get_texts());
	const auth_state = auth_state_context.get();

	const get_accounts_rpc = admin_accounts_rpc_context.get();
	const get_invites_rpc = admin_invites_rpc_context.get();
	const get_audit_log_rpc = audit_log_rpc_context.get();
	const get_app_settings_rpc = app_settings_rpc_context.get();

	const accounts = new AdminAccountsState({ get_rpc: get_accounts_rpc });
	const sessions = new AdminSessionsState({ get_rpc: get_accounts_rpc });
	const invites = new AdminInvitesState({ get_rpc: get_invites_rpc });
	const audit_log = new AuditLogState({ get_rpc: get_audit_log_rpc });
	// the security counts, each from a query of its own rather than the recent slice
	const security_log = new AuditLogState({ get_rpc: get_audit_log_rpc });
	const app_settings = new AppSettingsState({ get_rpc: get_app_settings_rpc });

	// accounts - dynamic role breakdown; display only, and scope-blind on purpose:
	// an account counts under each role it holds at any scope, so a count is not
	// "who has this role globally" (that's `has_global_role` over the row's grants)
	const role_counts = $derived.by(() => {
		// eslint-disable-next-line svelte/prefer-svelte-reactivity
		const counts = new Map<string, number>();
		for (const entry of accounts.accounts) {
			const roles = new Set(entry.role_grants.map((p) => p.role));
			for (const role of roles) {
				counts.set(role, (counts.get(role) || 0) + 1);
			}
		}
		return Array.from(counts.entries());
	});
	const unroled_count = $derived(
		accounts.accounts.filter((a) => a.role_grants.length === 0).length
	);

	// sessions
	const unique_users = $derived(new Set(sessions.pages.items.map((s) => s.username)).size);
	// newest session by mint time — the listing is server-ordered
	// `created_at DESC` on both spines (a documented query contract, no
	// client re-sort), and sessions carry no activity signal (the lifetime is
	// a hard cap set at mint; see `docs/security.md` §Session Security)
	const most_recent = $derived(sessions.pages.items[0] ?? null);

	// audit log
	const recent_events = $derived(audit_log.events.slice(0, 8));
	const failed_logins = $derived(security_log.events);
	const role_grant_changes = $derived(security_log.role_grant_history_events);
	// the security counts cover this many hours back from when the rows arrive
	const SECURITY_WINDOW_HOURS = 24;
	const window_start = (): number => Date.now() - SECURITY_WINDOW_HOURS * 60 * 60 * 1000;
	const failed_logins_in_window = $derived(
		count_in_window(failed_logins, window_start(), AUDIT_LOG_LIST_LIMIT_MAX)
	);
	const role_grant_changes_in_window = $derived(
		count_in_window(role_grant_changes, window_start(), AUDIT_LOG_LIST_LIMIT_MAX)
	);

	// the security slots read as loading until their fetch starts on mount
	const security_list_pending = $derived(security_log.list.initial || security_log.list.loading);
	const role_grant_history_pending = $derived(
		security_log.role_grant_history.initial || security_log.role_grant_history.loading
	);

	onMount(() => {
		void Promise.all([
			accounts.fetch(),
			sessions.pages.fetch(),
			invites.pages.fetch(),
			audit_log.fetch({ limit: 8 }),
			security_log.fetch({
				event_type: 'login',
				outcome: 'failure',
				limit: AUDIT_LOG_LIST_LIMIT_MAX
			}),
			security_log.fetch_role_grant_history(AUDIT_LOG_LIST_LIMIT_MAX),
			app_settings.fetch()
		]);
	});
</script>

{#snippet open_signup_chip(open_signup: boolean)}
	{#if open_signup}
		<span class="chip palette_b">{texts.admin_signup_open()}</span>
	{:else}
		<span class="chip">{texts.admin_signup_invite_only()}</span>
	{/if}
{/snippet}

<!-- TODO: panels will be user-draggable/rearrangeable, hardcoded order for now -->
<div class="overview">
	<section>
		<div class="panel-header">
			<h3>{texts.admin_accounts()}</h3>
			<a href={resolve('/admin/accounts' as any)} class="text_50 font_size_sm">
				{texts.admin_view_all()} &rarr;
			</a>
		</div>
		{#if accounts.list.loading}
			<p class="text_50">{texts.admin_loading()}</p>
		{:else if accounts.list.error}
			<p class="negative_60">{format_request_error(accounts.list.error, texts)}</p>
		{:else}
			<div class="baseline-row gap_xs">
				<strong class="font_size_lg">{accounts.account_count}</strong>
				<span class="text_50">
					{texts.admin_overview_accounts({ count: accounts.account_count })}
				</span>
			</div>
			<div class="baseline-row gap_xs flex-wrap:wrap font_size_sm mt_xs">
				{#each role_counts as [role, count] (role)}
					<span>{count} {role}</span>
					<span class="text_50">&middot;</span>
				{/each}
				<span>{texts.admin_overview_unroled({ count: unroled_count })}</span>
			</div>
			{#if accounts.accounts.length > 0}
				<ul class="compact-list">
					{#each accounts.accounts.slice(0, 6) as entry (entry)}
						<li>
							<strong>{entry.account.username}</strong>
							{#each entry.role_grants as role_grant (role_grant.id)}
								<span class="chip font_size_sm">{role_grant.role}</span>
							{/each}
							{#if entry.role_grants.length === 0}
								<span class="text_50 font_size_sm">{texts.admin_no_roles()}</span>
							{/if}
						</li>
					{/each}
					{#if accounts.accounts.length > 6}
						<li class="text_50 font_size_sm">
							{texts.admin_more({ count: accounts.accounts.length - 6 })}
						</li>
					{/if}
				</ul>
			{/if}
		{/if}
	</section>

	<section>
		<div class="panel-header">
			<h3>{texts.sessions()}</h3>
			<a href={resolve('/admin/sessions' as any)} class="text_50 font_size_sm">
				{texts.admin_view_all()} &rarr;
			</a>
		</div>
		{#if sessions.pages.list.loading}
			<p class="text_50">{texts.admin_loading()}</p>
		{:else if sessions.pages.list.error}
			<p class="negative_60">{format_request_error(sessions.pages.list.error, texts)}</p>
		{:else}
			<div class="baseline-row gap_xs">
				<strong class="font_size_lg">
					{sessions.active_count}{sessions.pages.has_more ? '+' : ''}
				</strong>
				<span class="text_50">
					{texts.admin_overview_active({ count: sessions.active_count })}
				</span>
			</div>
			<div class="baseline-row gap_xs">
				<strong class="font_size_lg">{unique_users}{sessions.pages.has_more ? '+' : ''}</strong>
				<span class="text_50">
					{texts.admin_overview_unique_users({ count: unique_users })}
				</span>
			</div>
			{#if most_recent}
				<!-- one text split around its markup, inline so its own spacing holds -->
				<p class="font_size_sm mt_sm mb_0">
					{#each split_text(texts.admin_newest_session, ['username', 'time']) as piece, i (i)}
						{#if piece.slot === 'username'}
							<strong>{most_recent.username}</strong>
						{:else if piece.slot === 'time'}
							<span class="text_50" title={format_datetime_local(most_recent.created_at)}>
								{texts.relative_time({ timestamp: most_recent.created_at })}
							</span>
						{:else}
							<span class="text_50">{piece.text}</span>
						{/if}
					{/each}
				</p>
			{/if}
		{/if}
	</section>

	<section>
		<div class="panel-header">
			<h3>{texts.admin_invites()}</h3>
			<a href={resolve('/admin/invites' as any)} class="text_50 font_size_sm">
				{texts.admin_view_all()} &rarr;
			</a>
		</div>
		{#if invites.pages.list.loading}
			<p class="text_50">{texts.admin_loading()}</p>
		{:else if invites.pages.list.error}
			<p class="negative_60">{format_request_error(invites.pages.list.error, texts)}</p>
		{:else}
			{#if app_settings.settings}
				<div class="baseline-row gap_sm">
					<span class="text_50">{texts.admin_public_signup()}</span>
					{@render open_signup_chip(app_settings.settings.open_signup)}
				</div>
			{/if}
			<div class="baseline-row gap_xs">
				<strong class="font_size_lg">
					{invites.unclaimed_count}{invites.pages.has_more ? '+' : ''}
				</strong>
				<span class="text_50">
					{texts.admin_overview_unclaimed({ count: invites.unclaimed_count })}
				</span>
				<span class="text_50">/</span>
				<span>{invites.invite_count}{invites.pages.has_more ? '+' : ''}</span>
				<span class="text_50">
					{texts.admin_overview_total({ count: invites.invite_count })}
				</span>
			</div>
			{#if invites.pages.items.length > 0}
				<ul class="compact-list">
					{#each invites.pages.items.slice(0, 4) as invite (invite.id)}
						<li>
							<span>{invite.email || invite.username || '—'}</span>
							{#if invite.claimed_at}
								<span class="chip font_size_sm palette_b">{texts.admin_invite_claimed()}</span>
							{:else}
								<span class="chip font_size_sm">{texts.admin_invite_unclaimed()}</span>
							{/if}
						</li>
					{/each}
					{#if invites.pages.items.length > 4}
						<li class="text_50 font_size_sm">
							{#if invites.pages.has_more}
								{texts.admin_more_at_least({ count: invites.pages.items.length - 4 })}
							{:else}
								{texts.admin_more({ count: invites.pages.items.length - 4 })}
							{/if}
						</li>
					{/if}
				</ul>
			{/if}
		{/if}
	</section>

	<section>
		<div class="panel-header">
			<h3>{texts.admin_recent_activity()}</h3>
			<a href={resolve('/admin/audit-log' as any)} class="text_50 font_size_sm">
				{texts.admin_view_all()} &rarr;
			</a>
		</div>
		{#if audit_log.list.loading}
			<p class="text_50">{texts.admin_loading()}</p>
		{:else if audit_log.list.error}
			<p class="negative_60">{format_request_error(audit_log.list.error, texts)}</p>
		{:else if recent_events.length === 0}
			<p class="text_50">{texts.admin_no_events()}</p>
		{:else}
			<ul class="compact-list">
				{#each recent_events as event (event.id)}
					<li>
						<span class="text_50 font_size_sm" title={format_datetime_local(event.created_at)}>
							{texts.relative_time({ timestamp: event.created_at })}
						</span>
						<code class="font_size_sm">{event.event_type}</code>
						{#if event.outcome === 'failure'}
							<span class="chip font_size_sm palette_c">{texts.admin_event_failed()}</span>
						{/if}
					</li>
				{/each}
			</ul>
		{/if}
	</section>

	<section>
		<div class="panel-header">
			<h3>{texts.admin_security()}</h3>
			<a href={resolve('/admin/audit-log' as any)} class="text_50 font_size_sm">
				{texts.admin_view_audit_log()} &rarr;
			</a>
		</div>
		{#if security_list_pending}
			<p class="text_50">{texts.admin_loading()}</p>
		{:else if security_log.list.error}
			<p class="negative_60">{format_request_error(security_log.list.error, texts)}</p>
		{:else}
			<div class="baseline-row gap_xs">
				<strong class="font_size_lg" class:negative_60={failed_logins_in_window.count > 0}>
					{failed_logins_in_window.label}
				</strong>
				<span class="text_50">
					{texts.admin_failed_logins_in_window({
						count: failed_logins_in_window.count,
						hours: SECURITY_WINDOW_HOURS
					})}
				</span>
				{#if failed_logins[0]}
					<span
						class="text_50 font_size_sm"
						title={format_datetime_local(failed_logins[0].created_at)}
					>
						{texts.admin_latest({
							time: texts.relative_time({ timestamp: failed_logins[0].created_at })
						})}
					</span>
				{/if}
			</div>
		{/if}
		{#if role_grant_history_pending}
			<p class="text_50">{texts.admin_loading()}</p>
		{:else if security_log.role_grant_history.error}
			<p class="negative_60">
				{format_request_error(security_log.role_grant_history.error, texts)}
			</p>
		{:else}
			<div class="baseline-row gap_xs">
				<strong class="font_size_lg">{role_grant_changes_in_window.label}</strong>
				<span class="text_50">
					{texts.admin_role_grant_changes_in_window({
						count: role_grant_changes_in_window.count,
						hours: SECURITY_WINDOW_HOURS
					})}
				</span>
			</div>
			{#if role_grant_changes.length > 0}
				<ul class="compact-list">
					{#each role_grant_changes.slice(0, 4) as event (event.id)}
						<li class="font_size_sm">
							<span class="text_50" title={format_datetime_local(event.created_at)}>
								{texts.relative_time({ timestamp: event.created_at })}
							</span>
							<code>
								{event.event_type === 'role_grant_create'
									? texts.admin_role_grant_create()
									: texts.admin_role_grant_revoke()}
							</code>
							{#if event.metadata?.role}
								<span class="chip font_size_sm">{event.metadata.role}</span>
							{/if}
						</li>
					{/each}
				</ul>
			{/if}
		{/if}
	</section>

	<section>
		<div class="panel-header">
			<h3>{texts.admin_system()}</h3>
		</div>
		{#if app_settings.list.loading}
			<p class="text_50">{texts.admin_loading()}</p>
		{:else if app_settings.list.error}
			<p class="negative_60">{format_request_error(app_settings.list.error, texts)}</p>
		{:else}
			{#if app_settings.settings}
				<div class="baseline-row gap_sm">
					<span class="text_50">{texts.admin_public_signup()}</span>
					{@render open_signup_chip(app_settings.settings.open_signup)}
				</div>
			{/if}
			{#if app_settings.settings?.updated_at}
				<p class="font_size_sm mt_xs mb_0">
					{#each app_settings.settings.updated_by_username
						? split_text(texts.admin_last_changed_by, ['time', 'username'])
						: split_text(texts.admin_last_changed, ['time'])
					as piece, i (i)}
						{#if piece.slot === 'time'}
							<span title={format_datetime_local(app_settings.settings.updated_at)}>
								{texts.relative_time({ timestamp: app_settings.settings.updated_at })}
							</span>
						{:else if piece.slot === 'username'}
							<strong>{app_settings.settings.updated_by_username}</strong>
						{:else}
							<span class="text_50">{piece.text}</span>
						{/if}
					{/each}
				</p>
			{/if}
		{/if}
		{#if auth_state.account}
			<p class="mb_0">
				{#each split_text(texts.admin_logged_in_as_account, ['username']) as piece, i (i)}
					{#if piece.slot}
						<strong>{auth_state.account.username}</strong>
					{:else}
						<span class="text_50">{piece.text}</span>
					{/if}
				{/each}
			</p>
			<div class="mt_md">
				<ConfirmButton
					onconfirm={async () => {
						await auth_state.logout();
					}}
					title={texts.log_out()}
					label={texts.log_out()}
				>
					{#snippet popover_button_content()}
						<span class="p_md">{texts.log_out()}</span>
					{/snippet}
				</ConfirmButton>
			</div>
		{/if}
	</section>
</div>

<style>
	.overview {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
		gap: var(--space_lg);
	}

	.panel-header {
		display: flex;
		justify-content: space-between;
		align-items: baseline;
		margin-bottom: var(--space_md);
	}

	.baseline-row {
		display: flex;
		align-items: baseline;
	}

	.compact-list {
		list-style: none;
		padding: 0;
		margin: var(--space_sm) 0 0;
	}

	.compact-list li {
		display: flex;
		align-items: baseline;
		gap: var(--space_xs);
		padding: 2px 0;
	}
</style>
