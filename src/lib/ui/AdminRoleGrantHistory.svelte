<script lang="ts">
	/**
	 * Role grant create/revoke history table. Consumes `audit_log_rpc_context`,
	 * calls `audit_log.fetch_role_grant_history()` once on mount (the
	 * `audit_log_role_grant_history` RPC). Uses `format_scope_context` to render
	 * scope ids as human labels.
	 *
	 * @module
	 */

	import { AuditLogState, audit_log_rpc_context } from './audit_log_state.svelte.ts';
	import { format_datetime_local, truncate_uuid } from './ui_format.ts';
	import Datatable from './Datatable.svelte';
	import type { DatatableColumn } from './datatable.ts';
	import type { RoleGrantHistoryEventJson } from '../auth/audit_log_schema.ts';
	import { format_scope_context, resolve_scope_label } from './format_scope.ts';
	import { fuz_app_labels_context } from './fuz_app_labels.ts';
	import { format_request_error } from './request_error.ts';

	const get_labels = fuz_app_labels_context.get();
	const labels = $derived(get_labels());
	const get_rpc = audit_log_rpc_context.get();
	const audit_log = new AuditLogState({ get_rpc });
	const get_format_scope = format_scope_context.get();
	const format_scope = $derived(get_format_scope());

	void audit_log.fetch_role_grant_history();

	const columns: Array<DatatableColumn<RoleGrantHistoryEventJson>> = $derived([
		{ key: 'event_type', label: labels.admin_action(), width: 100 },
		{ key: 'metadata', label: labels.role(), width: 160 },
		{ key: 'username', label: labels.admin_by(), width: 140 },
		{ key: 'target_username', label: labels.admin_target(), width: 140 },
		{ key: 'created_at', label: labels.admin_time(), width: 100 }
	]);

	// Metadata is `Record<string, unknown>`; narrow before reusing `resolve_scope_label`.
	const scope_label_from_metadata = (scope_id: unknown, role: string): string | null => {
		if (typeof scope_id !== 'string' || scope_id === '') return null;
		return resolve_scope_label(scope_id, role, format_scope, null);
	};
</script>

<section>
	<h1>{labels.admin_role_grant_history()}</h1>

	{#if audit_log.role_grant_history.loading}
		<p class="text_50">{labels.admin_loading_role_grant_history()}</p>
	{:else if audit_log.role_grant_history.error}
		<p class="color_c_50">{format_request_error(audit_log.role_grant_history.error, labels)}</p>
	{:else}
		<Datatable
			{columns}
			rows={audit_log.role_grant_history_events}
			row_key={(row) => row.id}
			height="400px"
		>
			{#snippet cell(column, row)}
				{#if column.key === 'event_type'}
					<span
						class="chip"
						class:palette_b={row.event_type === 'role_grant_create'}
						class:palette_c={row.event_type === 'role_grant_revoke'}
					>
						{row.event_type === 'role_grant_create'
							? labels.admin_role_grant_create()
							: labels.admin_role_grant_revoke()}
					</span>
				{:else if column.key === 'metadata'}
					{#if row.metadata}
						{@const role = typeof row.metadata.role === 'string' ? row.metadata.role : ''}
						<code>{role}</code>
						{@const scope = scope_label_from_metadata(row.metadata.scope_id, role)}
						{#if scope !== null}
							<span
								class="text_50 font_size_sm"
								title={typeof row.metadata.scope_id === 'string'
									? row.metadata.scope_id
									: undefined}
							>
								{scope}
							</span>
						{/if}
					{/if}
				{:else if column.key === 'username'}
					<!-- Prefer actor-grain id in the truncated fallback; account is
					     the second fallback for events with no actor binding. -->
					<span class="text_50">
						{row.username ?? truncate_uuid(row.actor_id ?? row.account_id ?? '?')}
					</span>
				{:else if column.key === 'target_username'}
					<span class="text_50">
						{row.target_username ??
							truncate_uuid(row.target_actor_id ?? row.target_account_id ?? '?')}
					</span>
				{:else if column.key === 'created_at'}
					<span title={format_datetime_local(row.created_at)}>
						{labels.relative_time({ timestamp: row.created_at })}
					</span>
				{:else if column.format}
					{column.format(row[column.key], row)}
				{:else}
					{row[column.key]}
				{/if}
			{/snippet}
		</Datatable>
	{/if}
</section>
