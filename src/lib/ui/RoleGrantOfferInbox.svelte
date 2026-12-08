<script lang="ts">
	/**
	 * Recipient-side pending offer inbox.
	 *
	 * Renders `RoleGrantOffersState.incoming` (pending, soonest-expiry first)
	 * with per-row accept + decline-with-reason controls, each row showing its
	 * own pending state and error. A row targeted to another of the account's
	 * actors keeps both controls disabled, since only its target may decide it.
	 * Grantor and scope rendering are delegated via optional callback props —
	 * consumers plug in display names once they know what a `from_actor_id` /
	 * `scope_id` represents in their domain (usernames, classroom names, etc.).
	 */

	import PendingButton from '@fuzdev/fuz_ui/PendingButton.svelte';
	import { SvelteMap } from 'svelte/reactivity';

	import { role_grant_offers_state_context } from './role_grant_offers_state.svelte.ts';
	import ConfirmButton from './ConfirmButton.svelte';
	import { format_datetime_local, truncate_uuid } from './ui_format.ts';
	import { fuz_app_labels_context } from './fuz_app_labels.ts';
	import { format_request_error, type RequestErrorReasons } from './request_error.ts';
	import { ROLE_GRANT_OFFER_MESSAGE_LENGTH_MAX } from '../auth/role_grant_offer_schema.ts';
	import {
		ERROR_ROLE_GRANT_OFFER_EXPIRED,
		ERROR_ROLE_GRANT_OFFER_TERMINAL
	} from '../auth/role_grant_offer_action_specs.ts';
	import { format_scope_context, resolve_scope_label, type FormatScope } from './format_scope.ts';

	const {
		format_actor = truncate_uuid,
		format_scope,
		format_role = (role: string) => role
	}: {
		/** Display label for `from_actor_id`. Defaults to a truncated uuid. */
		format_actor?: (from_actor_id: string) => string;
		/**
		 * Display label for an offer's scope. Bypasses `format_scope_context`
		 * when supplied — return `null` to fall back to a truncated uuid (or
		 * `'global'` for null scope_id). Omit to use the context value directly.
		 */
		format_scope?: FormatScope;
		/** Display label for a role constant. Defaults to identity. */
		format_role?: (role: string) => string;
	} = $props();

	const role_grant_offers = role_grant_offers_state_context.get();
	const get_format_scope = format_scope_context.get();
	const format_scope_from_context = $derived(get_format_scope());

	const get_labels = fuz_app_labels_context.get();
	const labels = $derived(get_labels());

	const scope_label = (scope_id: string | null, role: string): string =>
		resolve_scope_label(
			scope_id,
			role,
			format_scope ?? format_scope_from_context,
			labels.global_scope()
		);

	const decline_reasons: SvelteMap<string, string> = new SvelteMap();

	// the refusals an accept or decline answers that a recipient can act on
	const row_error_reasons: RequestErrorReasons = {
		[ERROR_ROLE_GRANT_OFFER_EXPIRED]: () => labels.role_grant_offer_expired(),
		[ERROR_ROLE_GRANT_OFFER_TERMINAL]: () => labels.role_grant_offer_terminal()
	};
</script>

<section class="role-grant-offer-inbox">
	<h2>{labels.pending_offers()}</h2>

	{#if role_grant_offers.list.error}
		<p class="color_c_50">{format_request_error(role_grant_offers.list.error, labels)}</p>
	{/if}

	{#if role_grant_offers.incoming.length === 0}
		<p class="text_50">{labels.no_pending_offers()}</p>
	{:else}
		<ul class="unstyled column gap_md">
			{#each role_grant_offers.incoming as offer (offer.id)}
				{@const accepting = role_grant_offers.accept.loading(offer.id)}
				{@const declining = role_grant_offers.decline.loading(offer.id)}
				{@const for_another_actor = role_grant_offers.is_for_another_actor(offer)}
				{@const row_error =
					role_grant_offers.accept.error(offer.id) ?? role_grant_offers.decline.error(offer.id)}
				<li class="box p_md column gap_sm">
					<div class="row gap_sm">
						<span class="chip palette_a">{format_role(offer.role)}</span>
						<span class="text_50 font_size_sm">{scope_label(offer.scope_id, offer.role)}</span>
						<span class="text_50 font_size_sm">
							{labels.offer_from({ actor: format_actor(offer.from_actor_id) })}
						</span>
						<span
							class="text_50 font_size_sm ml_auto"
							title={format_datetime_local(offer.expires_at)}
						>
							{labels.offer_expires({
								time: labels.relative_time({ timestamp: offer.expires_at })
							})}
						</span>
					</div>

					{#if offer.message}
						<p>{offer.message}</p>
					{/if}

					{#if for_another_actor}
						<p class="text_50 font_size_sm">
							{labels.offer_for_another_actor()}
						</p>
					{/if}

					<div class="row gap_sm">
						<PendingButton
							pending={accepting}
							disabled={accepting || declining || for_another_actor}
							onclick={() => role_grant_offers.submit_accept(offer.id)}
							class="palette_b"
						>
							{labels.accept()}
						</PendingButton>

						<ConfirmButton
							title={labels.decline_offer()}
							position="bottom"
							pending={declining}
							disabled={accepting || declining || for_another_actor}
							onconfirm={() => {
								const reason = decline_reasons.get(offer.id) ?? '';
								void role_grant_offers.submit_decline(offer.id, reason || null);
								decline_reasons.delete(offer.id);
							}}
						>
							{#snippet children(_popover, _confirm)}
								{labels.decline()}
							{/snippet}
							{#snippet popover_content(popover, confirm)}
								<div class="p_sm">
									<label>
										<div class="title">{labels.decline_reason()}</div>
										<textarea
											name="decline-reason"
											maxlength={ROLE_GRANT_OFFER_MESSAGE_LENGTH_MAX}
											placeholder={labels.decline_reason_placeholder()}
											value={decline_reasons.get(offer.id) ?? ''}
											oninput={(e) =>
												decline_reasons.set(offer.id, (e.target as HTMLTextAreaElement).value)}
										></textarea>
									</label>
									<div class="row gap_sm">
										<button
											type="button"
											class="palette_c background-color:var(--paper_100)"
											onclick={confirm}
										>
											{labels.confirm_decline()}
										</button>
										<button type="button" onclick={() => popover.hide()}>{labels.cancel()}</button>
									</div>
								</div>
							{/snippet}
						</ConfirmButton>
					</div>

					{#if row_error}
						<p class="color_c_50">{format_request_error(row_error, labels, row_error_reasons)}</p>
					{/if}
				</li>
			{/each}
		</ul>
	{/if}
</section>
