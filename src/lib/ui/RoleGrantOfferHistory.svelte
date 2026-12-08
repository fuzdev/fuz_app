<script lang="ts">
	/**
	 * Both-directions role_grant offer history table.
	 *
	 * Shows every offer involving the current account — recipient or grantor
	 * — including terminal rows (accepted, declined, retracted, superseded,
	 * expired). Backed by the `role_grant_offer_history` RPC action; seeded
	 * via `RoleGrantOffersState.fetch_history()`.
	 *
	 * Consumers plug in optional `format_actor` / `format_scope` callbacks
	 * for display names.
	 */

	import { role_grant_offers_state_context } from './role_grant_offers_state.svelte.ts';
	import Datatable from './Datatable.svelte';
	import type { DatatableColumn } from './datatable.ts';
	import { format_datetime_local, truncate_uuid } from './ui_format.ts';
	import { fuz_app_labels_context } from './fuz_app_labels.ts';
	import { format_request_error } from './request_error.ts';
	import { is_iso8601_seconds_live } from '../timestamp.ts';
	import type { RoleGrantOfferJson } from '../auth/role_grant_offer_schema.ts';
	import { format_scope_context, resolve_scope_label, type FormatScope } from './format_scope.ts';

	const {
		current_actor_id,
		format_actor = truncate_uuid,
		format_scope,
		format_role = (role: string) => role
	}: {
		/**
		 * Used to label a row as sent vs received. When `null`, with no viewer to
		 * compare against, the direction shows as `-` beside the sender.
		 */
		current_actor_id: string | null;
		format_actor?: (from_actor_id: string) => string;
		/**
		 * Display label for an offer's scope. Bypasses `format_scope_context`
		 * when supplied — return `null` to fall back to a truncated uuid (or
		 * the labels' `global_scope` for null scope_id). Omit to use the context value directly.
		 */
		format_scope?: FormatScope;
		format_role?: (role: string) => string;
	} = $props();

	const role_grant_offers = role_grant_offers_state_context.get();
	const get_format_scope = format_scope_context.get();
	const format_scope_from_context = $derived(get_format_scope());

	const get_labels = fuz_app_labels_context.get();
	const labels = $derived(get_labels());

	const now = Date.now();

	type OfferStatus = 'pending' | 'accepted' | 'declined' | 'retracted' | 'superseded' | 'expired';

	const status_of = (offer: RoleGrantOfferJson): OfferStatus => {
		if (offer.accepted_at) return 'accepted';
		if (offer.declined_at) return 'declined';
		if (offer.retracted_at) return 'retracted';
		if (offer.superseded_at) return 'superseded';
		// end-of-second comparison, see `RoleGrantOffersState.incoming`
		if (!is_iso8601_seconds_live(offer.expires_at, now)) return 'expired';
		return 'pending';
	};

	const status_chip_class = (status: OfferStatus): string => {
		switch (status) {
			case 'accepted':
				return 'chip palette_b';
			case 'pending':
				return 'chip palette_a';
			case 'declined':
			case 'retracted':
			case 'superseded':
			case 'expired':
				return 'chip palette_c';
		}
	};

	const scope_label = (scope_id: string | null, role: string): string =>
		resolve_scope_label(
			scope_id,
			role,
			format_scope ?? format_scope_from_context,
			labels.global_scope()
		);

	const columns: Array<DatatableColumn<RoleGrantOfferJson>> = $derived([
		{ key: 'from_actor_id', label: labels.offer_direction(), width: 110 },
		{ key: 'role', label: labels.role(), width: 140 },
		{ key: 'scope_id', label: labels.offer_scope(), width: 160 },
		{ key: 'created_at', label: labels.offer_status(), width: 120 },
		{ key: 'expires_at', label: labels.offer_time(), width: 110 }
	]);
</script>

<section>
	<h2>{labels.offer_history()}</h2>

	{#if role_grant_offers.list_history.loading}
		<p class="text_50">{labels.loading_offer_history()}</p>
	{:else if role_grant_offers.list_history.error}
		<p class="color_c_50">
			{format_request_error(role_grant_offers.list_history.error, labels)}
		</p>
	{:else}
		<Datatable {columns} rows={role_grant_offers.history} row_key={(row) => row.id} height="400px">
			{#snippet cell(column, row)}
				{#if column.key === 'from_actor_id'}
					{#if current_actor_id === null}
						-
						<span class="text_50 font_size_sm">
							{labels.offer_from({ actor: format_actor(row.from_actor_id) })}
						</span>
					{:else if row.from_actor_id === current_actor_id}
						<span class="chip">{labels.offer_sent()}</span>
						<span class="text_50 font_size_sm">
							{labels.offer_to({ account: truncate_uuid(row.to_account_id) })}
						</span>
					{:else}
						<span class="chip">{labels.offer_received()}</span>
						<span class="text_50 font_size_sm">
							{labels.offer_from({ actor: format_actor(row.from_actor_id) })}
						</span>
					{/if}
				{:else if column.key === 'role'}
					{format_role(row.role)}
				{:else if column.key === 'scope_id'}
					<span class="text_50">{scope_label(row.scope_id, row.role)}</span>
				{:else if column.key === 'created_at'}
					{@const status = status_of(row)}
					<span class={status_chip_class(status)}>{labels[`offer_status_${status}`]()}</span>
				{:else if column.key === 'expires_at'}
					<span title={format_datetime_local(row.created_at)}>
						{labels.relative_time({ timestamp: row.created_at })}
					</span>
				{/if}
			{/snippet}
		</Datatable>
	{/if}
</section>
