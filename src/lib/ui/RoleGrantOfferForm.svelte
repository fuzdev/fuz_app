<script lang="ts">
	/**
	 * Grantor-side role_grant offer form.
	 *
	 * Caller supplies `to_account_id`, the subset of roles the grantor may
	 * offer (typically filtered by admin-grant-path — `RoleSpec.grant_paths`
	 * includes `'admin'`), an optional scope — `scope_kind` and `scope_id`
	 * together, or neither for a global offer — and an optional `on_created`
	 * callback for post-submit UX. A refusal reads in the labels' language:
	 * the reasons a grantor can act on (self-target, role-not-grantable,
	 * not-authorized, a scoped builtin role, actor mismatches) as their own
	 * labels, any other failure as `format_request_error` words it.
	 *
	 * @module
	 */

	import PendingButton from '@fuzdev/fuz_ui/PendingButton.svelte';

	import type { Uuid } from '../primitive_schemas.ts';
	import {
		role_grant_offers_state_context,
		type RoleGrantOfferScope
	} from './role_grant_offers_state.svelte.ts';
	import { FormState } from './form_state.svelte.ts';
	import { fuz_app_labels_context } from './fuz_app_labels.ts';
	import {
		format_request_error,
		type RequestError,
		type RequestErrorReasons
	} from './request_error.ts';
	import {
		ROLE_GRANT_OFFER_MESSAGE_LENGTH_MAX,
		type RoleGrantOfferJson
	} from '../auth/role_grant_offer_schema.ts';
	import {
		ERROR_ROLE_GRANT_BUILTIN_SCOPED,
		ERROR_ROLE_GRANT_OFFER_ACTOR_ACCOUNT_MISMATCH,
		ERROR_ROLE_GRANT_OFFER_ACTOR_MISMATCH,
		ERROR_ROLE_GRANT_OFFER_NOT_AUTHORIZED,
		ERROR_ROLE_GRANT_OFFER_ROLE_NOT_GRANTABLE,
		ERROR_ROLE_GRANT_OFFER_SELF_TARGET
	} from '../auth/role_grant_offer_action_specs.ts';

	// `scope` is the offer's resource scope, `RoleGrantOfferScope`: `scope_kind`
	// and `scope_id` together, or neither (the default) for a global offer
	const {
		to_account_id,
		to_actor_id = null,
		roles,
		on_created,
		format_role = (role: string) => role,
		...scope
	}: {
		to_account_id: Uuid;
		/**
		 * Narrow the offer to a specific actor on `to_account_id`. Omit
		 * (or `null`, the default) for the account-grain default — any
		 * actor on the recipient account may accept.
		 */
		to_actor_id?: Uuid | null;
		/** Roles the caller may offer — caller filters upstream (default: admin-grant-path). */
		roles: Array<string>;
		on_created?: (offer: RoleGrantOfferJson) => void;
		format_role?: (role: string) => string;
	} & RoleGrantOfferScope = $props();

	const role_grant_offers = role_grant_offers_state_context.get();
	const get_labels = fuz_app_labels_context.get();
	const labels = $derived(get_labels());
	const form_state = new FormState<'role' | 'message'>();

	let role: string | undefined = $state.raw();
	const selected_role = $derived(role ?? roles[0] ?? '');
	let message = $state.raw('');
	// the failure as data, worded at render so a language switch reaches it
	let local_error: RequestError | null = $state.raw(null);

	const submitting = $derived(role_grant_offers.create.loading);

	// the refusals a grantor can act on, in their own words
	const reasons: RequestErrorReasons = {
		[ERROR_ROLE_GRANT_OFFER_SELF_TARGET]: () => labels.role_grant_offer_self_target(),
		[ERROR_ROLE_GRANT_OFFER_ROLE_NOT_GRANTABLE]: () => labels.role_grant_offer_role_not_grantable(),
		[ERROR_ROLE_GRANT_OFFER_NOT_AUTHORIZED]: () => labels.role_grant_offer_not_authorized(),
		[ERROR_ROLE_GRANT_BUILTIN_SCOPED]: () => labels.role_grant_builtin_scoped(),
		[ERROR_ROLE_GRANT_OFFER_ACTOR_ACCOUNT_MISMATCH]: () =>
			labels.role_grant_offer_actor_account_mismatch(),
		[ERROR_ROLE_GRANT_OFFER_ACTOR_MISMATCH]: () => labels.role_grant_offer_actor_mismatch()
	};

	const error_message = $derived(local_error && format_request_error(local_error, labels, reasons));

	const handle_submit = async (): Promise<void> => {
		// while submitting the textarea is `readonly` and the button `aria-disabled` —
		// `disabled` would drop focus to `<body>` — so clicks still land here
		if (submitting) return;
		form_state.attempt();
		local_error = null;
		if (!selected_role) {
			form_state.focus('role');
			return;
		}
		const offer = await role_grant_offers.submit_create({
			to_account_id,
			to_actor_id,
			role: selected_role,
			...scope,
			message: message.trim() || null
		});
		if (offer) {
			message = '';
			form_state.reset();
			on_created?.(offer);
			return;
		}
		local_error = role_grant_offers.create.error;
	};
</script>

<form
	class="width_atmost_md"
	onsubmit={(e) => {
		e.preventDefault();
		void handle_submit();
	}}
	{@attach form_state.form()}
>
	<label>
		<div class="title">{labels.role()}</div>
		<!-- a select has no `readonly`, but disabling it can't drop focus: the only
			submit is the button, which has focus when the select disables -->
		<select
			name="role"
			value={selected_role}
			onchange={(e) => (role = e.currentTarget.value)}
			disabled={submitting}
		>
			{#each roles as role_option (role_option)}
				<option value={role_option}>{format_role(role_option)}</option>
			{/each}
		</select>
	</label>

	<label>
		<div class="title">{labels.offer_message()}</div>
		<textarea
			name="message"
			bind:value={message}
			maxlength={ROLE_GRANT_OFFER_MESSAGE_LENGTH_MAX}
			placeholder={labels.offer_message_placeholder()}
			readonly={submitting}></textarea>
	</label>

	<div class="row gap_sm">
		<PendingButton
			pending={submitting}
			disabled={!selected_role}
			aria-disabled={submitting}
			onclick={handle_submit}
		>
			{labels.send_offer()}
		</PendingButton>
	</div>

	{#if error_message}
		<p class="color_c_50 font_size_sm mt_xs mb_0">{error_message}</p>
	{/if}
</form>
