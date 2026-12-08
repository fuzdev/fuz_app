/**
 * The text some of fuz_app's UI components show on their own — the auth forms'
 * fields and buttons, `LogoutButton`, the role-grant inbox, `ConfirmButton`'s
 * defaults — and the wording of an `AuthError`. The admin components and the
 * role-grant offer form and history still show English. Content a caller
 * passes in (a button's `label`, a formatted role) isn't here.
 *
 * An app in another language sets `fuz_app_labels_context` once, at its root.
 * Every key is required, so a label fuz_app adds is a type error where an app
 * translates, rather than English left silently on its pages.
 *
 * The shape is fuz_ui's (`FuzUiLabels`): every label is a function, of
 * nothing (`log_in()`) or of one object of named values
 * (`username_rule({min, max})`, `count` where a plural turns on it), so an
 * app's compiled messages satisfy the type as they are. The one formatter,
 * `relative_time`, is the app's to supply beside them.
 *
 * @module
 */

import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';
import { format_relative_time } from './ui_format.ts';
import type { AuthError } from './auth_state.svelte.ts';

export interface FuzAppLabels {
	// fields, shared by the auth forms
	/** `LoginForm`'s login field, unless the caller passes `username_label`. */
	username_or_email: () => string;
	username: () => string;
	/** The username rule, under the field while the value breaks it. */
	username_rule: (params: { min: number; max: number }) => string;
	email: () => string;
	email_optional: () => string;
	password: () => string;
	/** A new password's field title, naming its minimum length. */
	new_password: (params: { min: number }) => string;
	password_too_short: (params: { min: number }) => string;
	confirm_password: () => string;
	passwords_do_not_match: () => string;
	bootstrap_token: () => string;
	bootstrap_token_placeholder: () => string;

	// buttons
	log_in: () => string;
	log_out: () => string;
	sign_up: () => string;
	/** `BootstrapForm`'s submit. */
	create_account: () => string;
	/** `ConfirmButton`'s confirm button title with no `title` of its own. */
	confirm: () => string;
	/** `ConfirmButton`'s confirm button title, given the trigger's `title`. */
	confirm_action: (params: { title: string }) => string;
	cancel: () => string;

	// `RoleGrantOfferInbox`
	pending_offers: () => string;
	no_pending_offers: () => string;
	/** An offer's sender, given its formatted actor. */
	offer_from: (params: { actor: string }) => string;
	/** When an offer lapses, given its `expires_at` as `relative_time` words it. */
	offer_expires: (params: { time: string }) => string;
	offer_for_another_actor: () => string;
	accept: () => string;
	decline: () => string;
	decline_offer: () => string;
	decline_reason: () => string;
	decline_reason_placeholder: () => string;
	confirm_decline: () => string;
	/** The scope a global offer shows. */
	global_scope: () => string;

	// formatting
	/** A time relative to now, given its ISO 8601 `timestamp` ("in 3d", "2h ago"). */
	relative_time: (params: { timestamp: string }) => string;

	// `AuthError`, as `format_auth_error` words it
	rate_limited_moment: () => string;
	/** A `429`'s wait under a minute, in whole seconds. */
	rate_limited_seconds: (params: { count: number }) => string;
	/** A `429`'s wait of a minute or more, in whole minutes. */
	rate_limited_minutes: (params: { count: number }) => string;
	/** A `429` that didn't say how long. */
	rate_limited: () => string;
	invalid_credentials: () => string;
	no_matching_invite: () => string;
	username_or_email_taken: () => string;
	/** Any other failed response with no `error` code, given its status. */
	response_error: (params: { status: number }) => string;
	/** Any other failed response, given its status and its body's `error` code. */
	response_error_code: (params: { status: number; code: string }) => string;
	connection_failed: () => string;
}

const plural = (count: number, one: string, other: string): string => (count === 1 ? one : other);

/** fuz_app's labels in English, what every component reads when no app sets its own. */
export const FUZ_APP_LABELS_EN: FuzAppLabels = {
	username_or_email: () => 'username or email',
	username: () => 'username',
	username_rule: ({ min, max }) =>
		`${min}-${max} chars, starts with a letter, ends with letter/number, middle allows dash/underscore`,
	email: () => 'email',
	email_optional: () => 'email (optional)',
	password: () => 'password',
	new_password: ({ min }) => `password (min ${min} characters)`,
	password_too_short: ({ min }) => `password must be at least ${min} characters`,
	confirm_password: () => 'confirm password',
	passwords_do_not_match: () => 'passwords do not match',
	bootstrap_token: () => 'bootstrap token',
	bootstrap_token_placeholder: () => 'paste token',

	log_in: () => 'log in',
	log_out: () => 'log out',
	sign_up: () => 'sign up',
	create_account: () => 'create account',
	confirm: () => 'confirm',
	confirm_action: ({ title }) => `confirm ${title}`,
	cancel: () => 'cancel',

	pending_offers: () => 'Pending Offers',
	no_pending_offers: () => 'No pending offers.',
	offer_from: ({ actor }) => `from ${actor}`,
	offer_expires: ({ time }) => `expires ${time}`,
	offer_for_another_actor: () => 'for another of your actors — act as it to accept or decline',
	accept: () => 'accept',
	decline: () => 'decline',
	decline_offer: () => 'decline offer',
	decline_reason: () => 'reason (optional)',
	decline_reason_placeholder: () => 'optional reason',
	confirm_decline: () => 'confirm decline',
	global_scope: () => 'global',

	relative_time: ({ timestamp }) => format_relative_time(timestamp),

	rate_limited_moment: () => 'Too many attempts. Try again in a moment.',
	rate_limited_seconds: ({ count }) =>
		`Too many attempts. Try again in ${count} ${plural(count, 'second', 'seconds')}.`,
	rate_limited_minutes: ({ count }) =>
		`Too many attempts. Try again in ${count} ${plural(count, 'minute', 'minutes')}.`,
	rate_limited: () => 'Too many attempts. Try again later.',
	invalid_credentials: () => 'Invalid credentials',
	no_matching_invite: () => 'No matching invite found for these credentials.',
	username_or_email_taken: () => 'Username or email is already in use.',
	response_error: ({ status }) => `Error: ${status}`,
	response_error_code: ({ status, code }) => `Error ${status}: ${code}`,
	connection_failed: () => 'Connection failed'
};

const get_labels_en = (): FuzAppLabels => FUZ_APP_LABELS_EN;

/**
 * The labels fuz_app's components read, as a getter: a component calls it
 * while rendering, so a getter that reads reactive state (the app's locale)
 * swaps every label in place when that state changes. Unset, it returns
 * `FUZ_APP_LABELS_EN`. fuz_ui's own components read `fuz_ui_labels_context`.
 */
export const fuz_app_labels_context = create_context<() => FuzAppLabels>(() => get_labels_en);

/**
 * An `AuthError` in the labels' language. A short wait reads as one — the
 * spines answer `retry_after: 1` when the cap is held only by attempts still
 * in flight — rather than rounding up to a minute.
 *
 * @param error - what failed
 * @param labels - the wording, usually `fuz_app_labels_context`'s
 */
export const format_auth_error = (error: AuthError, labels: FuzAppLabels): string => {
	switch (error.kind) {
		case 'rate_limited': {
			const seconds = error.retry_after;
			if (seconds === null) return labels.rate_limited();
			if (seconds <= 5) return labels.rate_limited_moment();
			if (seconds < 60) return labels.rate_limited_seconds({ count: Math.ceil(seconds) });
			return labels.rate_limited_minutes({ count: Math.ceil(seconds / 60) });
		}
		case 'invalid_credentials':
			return labels.invalid_credentials();
		case 'no_matching_invite':
			return labels.no_matching_invite();
		case 'username_or_email_taken':
			return labels.username_or_email_taken();
		case 'response':
			return error.code === null
				? labels.response_error({ status: error.status })
				: labels.response_error_code({ status: error.status, code: error.code });
		case 'connection':
			return labels.connection_failed();
	}
};
