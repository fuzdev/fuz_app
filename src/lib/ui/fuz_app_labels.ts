/**
 * The text fuz_app's UI components show on their own — the auth forms' fields
 * and buttons, the role-grant inbox, `ConfirmButton`'s defaults — and the
 * wording of an `AuthError`. Content a caller passes in (a button's `label`, a
 * formatted role) isn't here.
 *
 * An app in another language sets `fuz_app_labels_context` once, at its root.
 * Every key is required, so a label fuz_app adds is a type error where an app
 * translates, rather than English left silently on its pages. A label with a
 * value in it is a function of that value.
 *
 * @module
 */

import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';
import { format_relative_time } from './ui_format.ts';
import type { AuthError } from './auth_state.svelte.ts';

export interface FuzAppLabels {
	// fields, shared by the auth forms
	/** `LoginForm`'s login field, unless the caller passes `username_label`. */
	username_or_email: string;
	username: string;
	/** The username rule, under the field while the value breaks it. */
	username_rule: (min: number, max: number) => string;
	email: string;
	email_optional: string;
	password: string;
	/** A new password's field title, naming its minimum length. */
	new_password: (min: number) => string;
	password_too_short: (min: number) => string;
	confirm_password: string;
	passwords_do_not_match: string;
	bootstrap_token: string;
	bootstrap_token_placeholder: string;

	// buttons
	log_in: string;
	log_out: string;
	sign_up: string;
	/** `BootstrapForm`'s submit. */
	create_account: string;
	/** `ConfirmButton`'s confirm button title with no `title` of its own. */
	confirm: string;
	/** `ConfirmButton`'s confirm button title, given the trigger's `title`. */
	confirm_action: (title: string) => string;
	cancel: string;

	// `RoleGrantOfferInbox`
	pending_offers: string;
	no_pending_offers: string;
	/** An offer's sender, given its formatted actor. */
	offer_from: (actor: string) => string;
	/** When an offer lapses, given its `expires_at` (ISO 8601) — the app formats the time. */
	offer_expires: (expires_at: string) => string;
	offer_for_another_actor: string;
	accept: string;
	decline: string;
	decline_offer: string;
	decline_reason: string;
	decline_reason_placeholder: string;
	confirm_decline: string;
	/** The scope a global offer shows. */
	global_scope: string;

	// `AuthError`, as `format_auth_error` words it
	rate_limited_moment: string;
	rate_limited_seconds: (seconds: number) => string;
	rate_limited_minutes: (minutes: number) => string;
	/** A `429` that didn't say how long. */
	rate_limited: string;
	invalid_credentials: string;
	no_matching_invite: string;
	username_or_email_taken: string;
	/** A failed response with no message of its own, given its status. */
	response_error: (status: number) => string;
	connection_failed: string;
}

const plural = (count: number, one: string, other: string): string => (count === 1 ? one : other);

/** fuz_app's labels in English, what every component reads when no app sets its own. */
export const FUZ_APP_LABELS_EN: FuzAppLabels = {
	username_or_email: 'username or email',
	username: 'username',
	username_rule: (min, max) =>
		`${min}-${max} chars, starts with a letter, ends with letter/number, middle allows dash/underscore`,
	email: 'email',
	email_optional: 'email (optional)',
	password: 'password',
	new_password: (min) => `password (min ${min} characters)`,
	password_too_short: (min) => `password must be at least ${min} characters`,
	confirm_password: 'confirm password',
	passwords_do_not_match: 'passwords do not match',
	bootstrap_token: 'bootstrap token',
	bootstrap_token_placeholder: 'paste token',

	log_in: 'log in',
	log_out: 'log out',
	sign_up: 'sign up',
	create_account: 'create account',
	confirm: 'confirm',
	confirm_action: (title) => `confirm ${title}`,
	cancel: 'cancel',

	pending_offers: 'Pending Offers',
	no_pending_offers: 'No pending offers.',
	offer_from: (actor) => `from ${actor}`,
	offer_expires: (expires_at) => `expires ${format_relative_time(expires_at)}`,
	offer_for_another_actor: 'for another of your actors — act as it to accept or decline',
	accept: 'accept',
	decline: 'decline',
	decline_offer: 'decline offer',
	decline_reason: 'reason (optional)',
	decline_reason_placeholder: 'optional reason',
	confirm_decline: 'confirm decline',
	global_scope: 'global',

	rate_limited_moment: 'Too many attempts. Try again in a moment.',
	rate_limited_seconds: (seconds) =>
		`Too many attempts. Try again in ${seconds} ${plural(seconds, 'second', 'seconds')}.`,
	rate_limited_minutes: (minutes) =>
		`Too many attempts. Try again in ${minutes} ${plural(minutes, 'minute', 'minutes')}.`,
	rate_limited: 'Too many attempts. Try again later.',
	invalid_credentials: 'Invalid credentials',
	no_matching_invite: 'No matching invite found for these credentials.',
	username_or_email_taken: 'Username or email is already in use.',
	response_error: (status) => `Error: ${status}`,
	connection_failed: 'Connection failed'
};

/**
 * The labels fuz_app's components read, as a getter: a component calls it
 * while rendering, so a getter that reads reactive state (the app's locale)
 * swaps every label in place when that state changes. Unset, it returns
 * `FUZ_APP_LABELS_EN`. fuz_ui's own components read `fuz_ui_labels_context`.
 */
export const fuz_app_labels_context = create_context<() => FuzAppLabels>(
	() => () => FUZ_APP_LABELS_EN
);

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
			if (seconds === null) return labels.rate_limited;
			if (seconds <= 5) return labels.rate_limited_moment;
			if (seconds < 60) return labels.rate_limited_seconds(Math.ceil(seconds));
			return labels.rate_limited_minutes(Math.ceil(seconds / 60));
		}
		case 'invalid_credentials':
			return labels.invalid_credentials;
		case 'no_matching_invite':
			return labels.no_matching_invite;
		case 'username_or_email_taken':
			return labels.username_or_email_taken;
		case 'response':
			return error.message ?? labels.response_error(error.status);
		case 'connection':
			return labels.connection_failed;
	}
};
