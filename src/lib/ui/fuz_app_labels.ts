/**
 * The text fuz_app's account-facing UI components show on their own — the auth
 * forms, `LogoutButton`, `AccountSessions`, the role-grant offer inbox, form,
 * and history, `ConfirmButton`'s defaults, `Datatable`'s empty state — and the
 * wording of a failed request (`RequestError`, `AuthError`), which every
 * component showing one renders through `format_request_error`, the admin
 * components included. The admin components' other text is still English.
 * Content a caller passes in (a button's `label`, a formatted role) isn't
 * here.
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
 * Naming: a field's title is its bare key and a differing placeholder takes
 * `_placeholder`; where a label has a bare form and a variant carrying more,
 * the variant is the bare key suffixed by what it adds (`response_error`,
 * `response_error_code`); a server refusal's label is its error code
 * (`role_grant_offer_self_target`), and a failure category's is its JSON-RPC
 * error code name prefixed `request_` (`request_forbidden`). The keys are disjoint from
 * `FuzUiLabels`', so one flat set of messages can serve both.
 *
 * @module
 */

import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';
import { format_relative_time } from './ui_format.ts';
import type { AuthError } from './auth_state.svelte.ts';
import { format_request_error } from './request_error.ts';

export interface FuzAppLabels {
	// fields, shared by the auth forms
	/** `LoginForm`'s login field, unless the caller passes `username_label`. */
	username_or_email: () => string;
	username: () => string;
	/** The username rule, under the field while the value breaks it. */
	username_rule: (params: { min: number; max: number }) => string;
	/** `SignupForm`'s email field, which is optional. */
	email: () => string;
	email_placeholder: () => string;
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

	// `Datatable`
	/** `Datatable`'s empty state, unless the caller passes an `empty` snippet. */
	no_data: () => string;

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
	/** An accept or decline refused because the offer's time ran out. */
	role_grant_offer_expired: () => string;
	/** An accept or decline refused because the offer was declined, retracted, or superseded. */
	role_grant_offer_terminal: () => string;

	// `RoleGrantOfferForm`
	role: () => string;
	offer_message: () => string;
	offer_message_placeholder: () => string;
	send_offer: () => string;
	role_grant_offer_self_target: () => string;
	role_grant_offer_role_not_grantable: () => string;
	role_grant_offer_not_authorized: () => string;
	role_grant_builtin_scoped: () => string;
	role_grant_offer_actor_account_mismatch: () => string;
	role_grant_offer_actor_mismatch: () => string;

	// `RoleGrantOfferHistory`
	offer_history: () => string;
	loading_offer_history: () => string;
	offer_direction: () => string;
	offer_scope: () => string;
	offer_status: () => string;
	offer_time: () => string;
	offer_sent: () => string;
	offer_received: () => string;
	/** A sent offer's recipient, given its formatted account. */
	offer_to: (params: { account: string }) => string;
	offer_status_pending: () => string;
	offer_status_accepted: () => string;
	offer_status_declined: () => string;
	offer_status_retracted: () => string;
	offer_status_superseded: () => string;
	offer_status_expired: () => string;

	// `AccountSessions`
	sessions: () => string;
	/** The count of active sessions beside the heading. */
	active_session_count: (params: { count: number }) => string;
	loading_sessions: () => string;
	session: () => string;
	session_created: () => string;
	session_expires: () => string;
	session_current: () => string;
	session_active: () => string;
	revoke: () => string;
	revoking: () => string;
	revoke_all: () => string;
	/** The revoke-all confirm's title. */
	revoke_all_sessions: () => string;
	logging_out: () => string;

	// formatting
	/** A time relative to now, given its ISO 8601 `timestamp` ("in 3d", "2h ago"). */
	relative_time: (params: { timestamp: string }) => string;

	// `RequestError`, as `format_request_error` words it
	rate_limited_moment: () => string;
	/** A `429`'s wait under a minute, in whole seconds. */
	rate_limited_seconds: (params: { count: number }) => string;
	/** A `429`'s wait of a minute or more, in whole minutes. */
	rate_limited_minutes: (params: { count: number }) => string;
	/** A `429` that didn't say how long. */
	rate_limited: () => string;
	/**
	 * A failed response's category message followed by its code, when the code
	 * is more specific than the category ("Not found. (role_grant_not_found)").
	 */
	error_with_code: (params: { message: string; code: string }) => string;
	/** A server-side failure (`internal_error`). */
	request_internal_error: () => string;
	/**
	 * A request the server refused as it stands: `invalid_request`, and the
	 * codes sharing its `400` (`parse_error`, `invalid_params`), and
	 * `validation_error`.
	 */
	request_invalid_request: () => string;
	request_unauthenticated: () => string;
	request_forbidden: () => string;
	/** `not_found`, and `method_not_found`, which shares its `404`. */
	request_not_found: () => string;
	request_conflict: () => string;
	request_service_unavailable: () => string;
	request_timeout: () => string;
	/** `request_cancelled`, which the prefix would double. */
	request_cancelled: () => string;
	/** A failed response with no code whose status no category answers (a proxy's `502`). */
	response_error: (params: { status: number }) => string;
	/** A failed response whose status no category answers, given its status and code. */
	response_error_code: (params: { status: number; code: string }) => string;
	connection_error: () => string;

	// `AuthError`, as `format_auth_error` words its own kinds
	invalid_credentials: () => string;
	/** `BootstrapForm`'s `401`: the token isn't the one on disk. */
	invalid_bootstrap_token: () => string;
	no_matching_invite: () => string;
	username_or_email_taken: () => string;
}

const plural = (count: number, one: string, other: string): string => (count === 1 ? one : other);

/** fuz_app's labels in English, what every component reads when no app sets its own. */
export const FUZ_APP_LABELS_EN: FuzAppLabels = {
	username_or_email: () => 'username or email',
	username: () => 'username',
	username_rule: ({ min, max }) =>
		`${min}-${max} chars, starts with a letter, ends with letter/number, middle allows dash/underscore`,
	email: () => 'email (optional)',
	email_placeholder: () => 'email',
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

	// `Datatable`
	no_data: () => 'no data',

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
	role_grant_offer_expired: () => 'This offer has expired.',
	role_grant_offer_terminal: () => 'This offer was already answered or withdrawn.',

	role: () => 'role',
	offer_message: () => 'message (optional)',
	offer_message_placeholder: () => 'optional note for the recipient',
	send_offer: () => 'send offer',
	role_grant_offer_self_target: () => 'You cannot offer a role_grant to yourself.',
	role_grant_offer_role_not_grantable: () => 'That role cannot be offered through this form.',
	role_grant_offer_not_authorized: () => 'You are not authorized to offer that role.',
	role_grant_builtin_scoped: () => 'That role can only be offered globally, not within a scope.',
	role_grant_offer_actor_account_mismatch: () => 'That actor is not on the recipient account.',
	role_grant_offer_actor_mismatch: () =>
		'This offer is for a different actor on the recipient account.',

	offer_history: () => 'Offer History',
	loading_offer_history: () => 'loading history...',
	offer_direction: () => 'direction',
	offer_scope: () => 'scope',
	offer_status: () => 'status',
	offer_time: () => 'time',
	offer_sent: () => 'sent',
	offer_received: () => 'received',
	offer_to: ({ account }) => `to ${account}`,
	offer_status_pending: () => 'pending',
	offer_status_accepted: () => 'accepted',
	offer_status_declined: () => 'declined',
	offer_status_retracted: () => 'retracted',
	offer_status_superseded: () => 'superseded',
	offer_status_expired: () => 'expired',

	sessions: () => 'Sessions',
	active_session_count: ({ count }) => `${count} active`,
	loading_sessions: () => 'loading sessions...',
	session: () => 'session',
	session_created: () => 'created',
	session_expires: () => 'expires',
	session_current: () => 'current',
	session_active: () => 'active',
	revoke: () => 'revoke',
	revoking: () => 'revoking…',
	revoke_all: () => 'revoke all',
	revoke_all_sessions: () => 'revoke all sessions',
	logging_out: () => 'logging out…',

	relative_time: ({ timestamp }) => format_relative_time(timestamp),

	rate_limited_moment: () => 'Too many attempts. Try again in a moment.',
	rate_limited_seconds: ({ count }) =>
		`Too many attempts. Try again in ${count} ${plural(count, 'second', 'seconds')}.`,
	rate_limited_minutes: ({ count }) =>
		`Too many attempts. Try again in ${count} ${plural(count, 'minute', 'minutes')}.`,
	rate_limited: () => 'Too many attempts. Try again later.',
	error_with_code: ({ message, code }) => `${message} (${code})`,
	request_internal_error: () => 'Something went wrong.',
	request_invalid_request: () => 'The request was not accepted.',
	request_unauthenticated: () => 'You need to log in.',
	request_forbidden: () => 'You are not allowed to do that.',
	request_not_found: () => 'Not found.',
	request_conflict: () => 'That conflicts with what already exists.',
	request_service_unavailable: () => 'The service is unavailable. Try again later.',
	request_timeout: () => 'The request took too long. Try again.',
	request_cancelled: () => 'The request was cancelled.',
	response_error: ({ status }) => `Error: ${status}`,
	response_error_code: ({ status, code }) => `Error ${status}: ${code}`,
	connection_error: () => 'Connection failed',

	invalid_credentials: () => 'Invalid credentials',
	invalid_bootstrap_token: () => 'That bootstrap token is not valid.',
	no_matching_invite: () => 'No matching invite found for these credentials.',
	username_or_email_taken: () => 'Username or email is already in use.'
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
 * An `AuthError` in the labels' language: its auth-only kinds here, the rest
 * as `format_request_error` words them.
 *
 * @param error - what failed
 * @param labels - the wording, usually `fuz_app_labels_context`'s
 */
export const format_auth_error = (error: AuthError, labels: FuzAppLabels): string => {
	switch (error.kind) {
		case 'invalid_credentials':
			return labels.invalid_credentials();
		case 'invalid_bootstrap_token':
			return labels.invalid_bootstrap_token();
		case 'no_matching_invite':
			return labels.no_matching_invite();
		case 'username_or_email_taken':
			return labels.username_or_email_taken();
		default:
			return format_request_error(error, labels);
	}
};
