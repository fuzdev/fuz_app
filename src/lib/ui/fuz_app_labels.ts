/**
 * The text fuz_app's UI components show on their own — the auth forms,
 * `LogoutButton`, `AccountSessions`, the role-grant offer inbox, form, and
 * history, `ConfirmButton`'s defaults, `Datatable`'s empty state, the admin
 * components (`AdminOverview`, `AdminAccounts`, `AdminSessions`,
 * `AdminInvites`, `AdminAuditLog`, `AdminRoleGrantHistory`, `AdminSettings`,
 * `OpenSignupToggle`, `AdminSurface`, `SurfaceExplorer`) — and the wording of
 * a failed request (`RequestError`, `AuthError`), which every component
 * showing one renders through `format_request_error`. Content a caller passes
 * in (a button's `label`, a formatted role) isn't here, nor is data: role
 * names, usernames, ids, audit event types, a surface's auth kinds (the
 * filter's options but `all`, and the route chips, `other` included) and
 * schemas. The audit log's metadata column words its summaries through the
 * `admin_audit_*` labels (`format_audit_metadata`), keeping the values in it
 * as data.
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
 * error code name prefixed `request_` (`request_forbidden`); a count shown
 * while more pages exist is suffixed `_at_least` (`admin_more_at_least`),
 * except a bare number standing alone (`AdminOverview`'s figures), whose `+`
 * isn't a label; a
 * sentence with a value rendered as markup is one label, split around it with
 * `split_label` (`admin_last_changed_by`); a label only the
 * admin components show is prefixed `admin_` (`SurfaceExplorer`'s
 * `admin_surface_`). The keys are disjoint from
 * `FuzUiLabels`', so one flat set of messages can serve both.
 *
 * @module
 */

import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';
import { format_relative_time } from './ui_format.ts';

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
	/** `BootstrapForm`'s username placeholder, an example name for the first keeper. */
	bootstrap_username_placeholder: () => string;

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

	// admin, shared by the admin components
	admin_loading: () => string;
	admin_retry: () => string;
	admin_load_more: () => string;
	/** `AdminRoleGrantHistory`'s column of who acted. */
	admin_by: () => string;
	admin_target: () => string;
	admin_time: () => string;
	admin_created: () => string;
	admin_delete: () => string;
	admin_signup: () => string;
	admin_accounts: () => string;
	admin_invites: () => string;
	admin_invite_claimed: () => string;
	admin_invite_unclaimed: () => string;
	/** A role grant's creation, as an event. */
	admin_role_grant_create: () => string;
	/** A role grant's revocation, as an event. */
	admin_role_grant_revoke: () => string;

	// `AdminOverview`
	admin_view_all: () => string;
	/** The security panel's link to the audit log. */
	admin_view_audit_log: () => string;
	admin_recent_activity: () => string;
	admin_security: () => string;
	admin_system: () => string;
	/** Beside the account count, shown on its own. */
	admin_overview_accounts: (params: { count: number }) => string;
	/** The accounts holding no role. */
	admin_overview_unroled: (params: { count: number }) => string;
	admin_no_roles: () => string;
	/** The rows a list leaves out, given how many. */
	admin_more: (params: { count: number }) => string;
	/** The rows a list leaves out while more pages exist, given how many are loaded. */
	admin_more_at_least: (params: { count: number }) => string;
	/** Beside the active session count, shown on its own. */
	admin_overview_active: (params: { count: number }) => string;
	/** Beside the count of users with a session, shown on its own. */
	admin_overview_unique_users: (params: { count: number }) => string;
	/**
	 * The newest session, given its account's username and when it was
	 * created, as `relative_time` words it: each stands where its markup
	 * renders (see `split_label`).
	 */
	admin_newest_session: (params: { username: string; time: string }) => string;
	admin_public_signup: () => string;
	admin_signup_open: () => string;
	admin_signup_invite_only: () => string;
	/** Beside the unclaimed invite count, shown on its own. */
	admin_overview_unclaimed: (params: { count: number }) => string;
	/** Beside the invite count, shown on its own. */
	admin_overview_total: (params: { count: number }) => string;
	admin_no_events: () => string;
	/** A failed event's chip. */
	admin_event_failed: () => string;
	/** Beside the count of failed logins, shown on its own, given the window's `hours`. */
	admin_failed_logins_in_window: (params: { count: number; hours: number }) => string;
	/** The newest failed login, given when as `relative_time` words it. */
	admin_latest: (params: { time: string }) => string;
	/** Beside the count of role grant changes, shown on its own, given the window's `hours`. */
	admin_role_grant_changes_in_window: (params: { count: number; hours: number }) => string;
	/**
	 * When the settings last changed, as `relative_time` words it: `time`
	 * stands where its markup renders (see `split_label`).
	 */
	admin_last_changed: (params: { time: string }) => string;
	/** `admin_last_changed`, given who changed them too. */
	admin_last_changed_by: (params: { time: string; username: string }) => string;

	// `AdminSettings`
	admin_settings: () => string;
	admin_authentication: () => string;
	/**
	 * The logged-in account (`AdminSettings`, `AdminOverview`), given its
	 * `username`: it stands where the bold name renders (see `split_label`).
	 */
	admin_logged_in_as_account: (params: { username: string }) => string;
	admin_logged_in_via_cookie: () => string;

	// `OpenSignupToggle`
	admin_loading_settings: () => string;
	admin_open_signup: () => string;
	/** What open signup means while it's on. */
	admin_open_signup_on: () => string;
	/** What open signup means while it's off. */
	admin_open_signup_off: () => string;

	// `AdminAccounts`
	/** The count of accounts. */
	admin_account_count: (params: { count: number }) => string;
	admin_show_deleted: () => string;
	/** What delete does, under the show-deleted toggle. */
	admin_soft_delete_note: () => string;
	admin_loading_accounts: () => string;
	admin_role_grants: () => string;
	/** The column offering roles. */
	admin_grant: () => string;
	admin_manage: () => string;
	admin_email_verified: () => string;
	admin_email_unverified: () => string;
	/** When an account was created, given the time as `relative_time` words it. */
	admin_joined: (params: { time: string }) => string;
	/** When an account last changed, given the time as `relative_time` words it. */
	admin_updated: (params: { time: string }) => string;
	/** When a role grant lapses, given the time as `relative_time` words it. */
	admin_expires: (params: { time: string }) => string;
	/** The revoke confirm's title, given the role. */
	admin_revoke_role: (params: { role: string }) => string;
	/** A pending offer's title, given when it lapses as `relative_time` words it. */
	admin_offer_awaiting: (params: { time: string }) => string;
	/** A pending offer, given its role and its sender's username. */
	admin_offer_pending: (params: { role: string; username: string }) => string;
	admin_retract: () => string;
	admin_retract_offer: () => string;
	/** An account with no role grants or offers. */
	admin_none: () => string;
	/** The grant confirm's title, given the role. */
	admin_offer_role: (params: { role: string }) => string;
	/** The grant confirm's button, given the role and the recipient's username. */
	admin_offer_role_to: (params: { role: string; username: string }) => string;
	/** When an account was soft-deleted, given the time as `relative_time` words it. */
	admin_deleted: (params: { time: string }) => string;
	admin_reactivate: () => string;
	/** The delete confirm's title, given the username. */
	admin_soft_delete: (params: { username: string }) => string;
	/** The delete confirm's button, given the username. */
	admin_soft_delete_reversible: (params: { username: string }) => string;
	admin_clear_lockout: () => string;
	/** The clear-lockout button's title, given the username. */
	admin_clear_lockout_username: (params: { username: string }) => string;
	admin_lockout_cleared: () => string;

	// `AdminSessions`
	admin_active_sessions: () => string;
	/** The count of active sessions while more pages exist, given how many are loaded. */
	admin_active_session_count_at_least: (params: { count: number }) => string;
	admin_user: () => string;
	admin_revoke_sessions: () => string;
	/** The revoke-sessions confirm's title, given the username. */
	admin_revoke_sessions_username: (params: { username: string }) => string;
	admin_revoke_tokens: () => string;
	/** The revoke-tokens confirm's title, given the username. */
	admin_revoke_tokens_username: (params: { username: string }) => string;

	// `AdminInvites`
	/** The unclaimed and total invite counts. */
	admin_invite_counts: (params: { unclaimed: number; total: number }) => string;
	/** The unclaimed and total invite counts while more pages exist, given how many are loaded. */
	admin_invite_counts_at_least: (params: { unclaimed: number; total: number }) => string;
	admin_invite_target: () => string;
	admin_invite_email: () => string;
	admin_invite_email_placeholder: () => string;
	admin_invite_username_placeholder: () => string;
	admin_create_invite: () => string;
	admin_loading_invites: () => string;
	admin_invite_status: () => string;
	admin_created_by: () => string;
	admin_actions: () => string;
	/** Who claimed an invite, given their username. */
	admin_claimed_by: (params: { username: string }) => string;
	admin_delete_invite: () => string;

	// `AdminAuditLog`
	admin_audit_log: () => string;
	admin_filter: () => string;
	admin_all_events: () => string;
	admin_refresh: () => string;
	admin_stream: () => string;
	admin_stream_stop: () => string;
	admin_stream_closed: () => string;
	admin_stream_connected: () => string;
	admin_stream_connecting: () => string;
	/** A failed gap fill, given the failure as `format_request_error` words it. */
	admin_gap_fill_error: (params: { error: string }) => string;
	admin_gap_truncated: () => string;
	admin_loading_audit_log: () => string;
	admin_event: () => string;
	admin_outcome: () => string;
	admin_outcome_success: () => string;
	admin_outcome_failure: () => string;
	admin_actor: () => string;
	admin_ip: () => string;
	admin_metadata: () => string;
	// the metadata column's summaries, by `format_audit_metadata`
	/** An account's username, in a login, signup, or invite summary. */
	admin_audit_user: (params: { username: string }) => string;
	/** A failed bootstrap's error, as the server recorded it. */
	admin_audit_error: (params: { error: string }) => string;
	/** A signup that claimed an invite. */
	admin_audit_via_invite: () => string;
	/** A signup through open signup. */
	admin_audit_open_signup: () => string;
	/** The sessions a password change revoked. */
	admin_audit_sessions_revoked: (params: { count: number }) => string;
	/** A logged-out or revoked session, given its truncated id. */
	admin_audit_session: (params: { id: string }) => string;
	/** The sessions a revoke-all ended. */
	admin_audit_session_count: (params: { count: number }) => string;
	/** A created token, given its name. */
	admin_audit_token_name: (params: { name: string }) => string;
	/** A revoked token, given its truncated id. */
	admin_audit_token: (params: { id: string }) => string;
	/** The tokens a revoke-all ended. */
	admin_audit_token_count: (params: { count: number }) => string;
	/** A granted or revoked role, given its name. */
	admin_audit_role: (params: { role: string }) => string;
	/** An invite's email. */
	admin_audit_email: (params: { email: string }) => string;
	/** A deleted invite, given its truncated id. */
	admin_audit_invite: (params: { id: string }) => string;

	// `AdminRoleGrantHistory`
	admin_role_grant_history: () => string;
	admin_loading_role_grant_history: () => string;
	admin_action: () => string;

	// `AdminSurface`
	admin_surface: () => string;
	admin_surface_intro: () => string;
	admin_loading_surface: () => string;

	// `SurfaceExplorer`
	admin_surface_route_count: (params: { count: number }) => string;
	admin_surface_public_count: (params: { count: number }) => string;
	admin_surface_authenticated_count: (params: { count: number }) => string;
	admin_surface_role_count: (params: { count: number }) => string;
	admin_surface_credential_count: (params: { count: number }) => string;
	admin_surface_keeper_count: (params: { count: number }) => string;
	admin_surface_middleware_count: (params: { count: number }) => string;
	admin_surface_rpc_method_count: (params: { count: number }) => string;
	admin_surface_ws_method_count: (params: { count: number }) => string;
	admin_surface_env_count: (params: { count: number }) => string;
	admin_surface_event_count: (params: { count: number }) => string;
	admin_surface_warning_count: (params: { count: number }) => string;
	/** An endpoint's method count. */
	admin_surface_method_count: (params: { count: number }) => string;
	admin_surface_routes: () => string;
	admin_surface_auth_filter: () => string;
	/** The auth filter's option for every route; the other options are auth kinds, shown as they are. */
	admin_surface_auth_all: () => string;
	admin_surface_no_routes_match: () => string;
	admin_surface_method: () => string;
	admin_surface_path: () => string;
	admin_surface_auth: () => string;
	/** The middleware heading. */
	admin_surface_middleware: () => string;
	/** A route's middleware count, its column. */
	admin_surface_middleware_column: () => string;
	admin_surface_description: () => string;
	/** A route's expander, its accessible name, given the route's key. */
	admin_surface_route_details: (params: { route: string }) => string;
	/** A route's middleware, heading its expanded list. */
	admin_surface_route_middleware: () => string;
	admin_surface_params: () => string;
	admin_surface_query: () => string;
	admin_surface_input: () => string;
	admin_surface_output: () => string;
	admin_surface_errors: () => string;
	admin_surface_no_middleware: () => string;
	admin_surface_name: () => string;
	admin_surface_environment: () => string;
	admin_surface_sensitivity: () => string;
	admin_surface_optional: () => string;
	admin_surface_has_default: () => string;
	admin_surface_yes: () => string;
	admin_surface_no: () => string;
	/** A missing value: no sensitivity, no event params. */
	admin_surface_none: () => string;
	/** A method that takes no input. */
	admin_surface_none_void: () => string;
	admin_surface_events: () => string;
	admin_surface_channel: () => string;
	/** An event's expander, its accessible name, given the event's method. */
	admin_surface_event_params: (params: { method: string }) => string;
	admin_surface_rpc_endpoints: () => string;
	admin_surface_ws_endpoints: () => string;
	admin_surface_no_methods: () => string;
	admin_surface_side_effects: () => string;
	admin_surface_rate_limit: () => string;
	admin_surface_kind: () => string;
	/** A method's expander, its accessible name, given the method's name. */
	admin_surface_method_schemas: (params: { method: string }) => string;
	admin_surface_diagnostics: () => string;
	admin_surface_level: () => string;
	admin_surface_category: () => string;
	admin_surface_message: () => string;
	admin_surface_source: () => string;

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
	/**
	 * `BootstrapForm`'s `403`: the window is closed, because the server is set
	 * up or because it has had no readable token file since it started.
	 */
	already_bootstrapped: () => string;
	/** `BootstrapForm`'s `404`: the server has no token file, and needs a restart once it does. */
	token_file_missing: () => string;
	/** `BootstrapForm`'s `500` when the token matched but its file couldn't be deleted. */
	token_file_undeletable: () => string;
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
	bootstrap_username_placeholder: () => 'admin',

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

	admin_loading: () => 'loading...',
	admin_retry: () => 'retry',
	admin_load_more: () => 'load more',
	admin_by: () => 'by',
	admin_target: () => 'target',
	admin_time: () => 'time',
	admin_created: () => 'created',
	admin_delete: () => 'delete',
	admin_signup: () => 'Signup',
	admin_accounts: () => 'Accounts',
	admin_invites: () => 'Invites',
	admin_invite_claimed: () => 'claimed',
	admin_invite_unclaimed: () => 'unclaimed',
	admin_role_grant_create: () => 'grant',
	admin_role_grant_revoke: () => 'revoke',

	admin_view_all: () => 'view all',
	admin_view_audit_log: () => 'audit log',
	admin_recent_activity: () => 'Recent Activity',
	admin_security: () => 'Security',
	admin_system: () => 'System',
	admin_overview_accounts: ({ count }) => plural(count, 'account', 'accounts'),
	admin_overview_unroled: ({ count }) => `${count} unroled`,
	admin_no_roles: () => 'no roles',
	admin_more: ({ count }) => `+${count} more`,
	admin_more_at_least: ({ count }) => `${count}+ more`,
	admin_overview_active: () => 'active',
	admin_overview_unique_users: ({ count }) => plural(count, 'unique user', 'unique users'),
	admin_newest_session: ({ username, time }) => `newest session: ${username} ${time}`,
	admin_public_signup: () => 'public signup',
	admin_signup_open: () => 'open',
	admin_signup_invite_only: () => 'invite-only',
	admin_overview_unclaimed: () => 'unclaimed',
	admin_overview_total: () => 'total',
	admin_no_events: () => 'no events',
	admin_event_failed: () => 'fail',
	admin_failed_logins_in_window: ({ count, hours }) =>
		`${plural(count, 'failed login', 'failed logins')} in the last ${hours}h`,
	admin_latest: ({ time }) => `latest ${time}`,
	admin_role_grant_changes_in_window: ({ count, hours }) =>
		`${plural(count, 'role_grant change', 'role_grant changes')} in the last ${hours}h`,
	admin_last_changed: ({ time }) => `last changed: ${time}`,
	admin_last_changed_by: ({ time, username }) => `last changed: ${time} by ${username}`,

	admin_settings: () => 'Settings',
	admin_authentication: () => 'Authentication',
	admin_logged_in_as_account: ({ username }) => `Logged in as ${username}.`,
	admin_logged_in_via_cookie: () => 'Logged in via session cookie.',

	admin_loading_settings: () => 'loading settings...',
	admin_open_signup: () => 'open signup',
	admin_open_signup_on: () => 'anyone can create an account without an invite',
	admin_open_signup_off: () => 'account creation requires an invite',

	admin_account_count: ({ count }) => `${count} ${plural(count, 'account', 'accounts')}`,
	admin_show_deleted: () => 'show deleted',
	admin_soft_delete_note: () =>
		'“delete” is a reversible soft-delete (tombstone) — enable “show deleted” to reactivate an account. Permanent hard-delete (purge) is keeper/CLI-only and intentionally not available here.',
	admin_loading_accounts: () => 'loading accounts...',
	admin_role_grants: () => 'role_grants',
	admin_grant: () => 'grant',
	admin_manage: () => 'manage',
	admin_email_verified: () => 'verified',
	admin_email_unverified: () => 'unverified',
	admin_joined: ({ time }) => `joined ${time}`,
	admin_updated: ({ time }) => `updated ${time}`,
	admin_expires: ({ time }) => `expires ${time}`,
	admin_revoke_role: ({ role }) => `revoke ${role}`,
	admin_offer_awaiting: ({ time }) => `awaiting acceptance — expires ${time}`,
	admin_offer_pending: ({ role, username }) => `${role} (pending from @${username})`,
	admin_retract: () => 'retract',
	admin_retract_offer: () => 'retract offer',
	admin_none: () => 'none',
	admin_offer_role: ({ role }) => `offer ${role}`,
	admin_offer_role_to: ({ role, username }) => `offer ${role} to @${username}`,
	admin_deleted: ({ time }) => `deleted ${time}`,
	admin_reactivate: () => 'reactivate',
	admin_soft_delete: ({ username }) => `soft-delete @${username}`,
	admin_soft_delete_reversible: ({ username }) => `soft-delete @${username} (reversible)`,
	admin_clear_lockout: () => 'clear lockout',
	admin_clear_lockout_username: ({ username }) => `clear the failed-login lockout of @${username}`,
	admin_lockout_cleared: () => 'lockout cleared',

	admin_active_sessions: () => 'Active Sessions',
	admin_active_session_count_at_least: ({ count }) => `${count}+ active`,
	admin_user: () => 'user',
	admin_revoke_sessions: () => 'revoke sessions',
	admin_revoke_sessions_username: ({ username }) => `revoke all sessions for @${username}`,
	admin_revoke_tokens: () => 'revoke tokens',
	admin_revoke_tokens_username: ({ username }) => `revoke all tokens for @${username}`,

	admin_invite_counts: ({ unclaimed, total }) => `${unclaimed} unclaimed / ${total} total`,
	admin_invite_counts_at_least: ({ unclaimed, total }) =>
		`${unclaimed}+ unclaimed / ${total}+ total`,
	admin_invite_target: () => 'Invite Target',
	admin_invite_email: () => 'email',
	admin_invite_email_placeholder: () => 'email (optional)',
	admin_invite_username_placeholder: () => 'username (optional)',
	admin_create_invite: () => 'create invite',
	admin_loading_invites: () => 'loading invites...',
	admin_invite_status: () => 'status',
	admin_created_by: () => 'created by',
	admin_actions: () => 'actions',
	admin_claimed_by: ({ username }) => `by ${username}`,
	admin_delete_invite: () => 'delete invite',

	admin_audit_log: () => 'Audit Log',
	admin_filter: () => 'filter',
	admin_all_events: () => 'all events',
	admin_refresh: () => 'refresh',
	admin_stream: () => 'stream',
	admin_stream_stop: () => 'stop',
	admin_stream_closed: () => 'stream closed',
	admin_stream_connected: () => 'connected',
	admin_stream_connecting: () => 'connecting...',
	admin_gap_fill_error: ({ error }) =>
		`couldn't load the events since the list loaded or while the stream was disconnected: ${error} — refresh to reload the list`,
	admin_gap_truncated: () =>
		'more events arrived since the list loaded or while the stream was disconnected than could be loaded, so some may be missing — refresh to reload the list',
	admin_loading_audit_log: () => 'loading audit log...',
	admin_event: () => 'event',
	admin_outcome: () => 'outcome',
	admin_outcome_success: () => 'success',
	admin_outcome_failure: () => 'failure',
	admin_actor: () => 'actor',
	admin_ip: () => 'ip',
	admin_metadata: () => 'metadata',
	admin_audit_user: ({ username }) => `user: ${username}`,
	admin_audit_error: ({ error }) => `error: ${error}`,
	admin_audit_via_invite: () => 'via invite',
	admin_audit_open_signup: () => 'open signup',
	admin_audit_sessions_revoked: ({ count }) =>
		`${count} ${plural(count, 'session', 'sessions')} revoked`,
	admin_audit_session: ({ id }) => `session: ${id}`,
	admin_audit_session_count: ({ count }) => `${count} ${plural(count, 'session', 'sessions')}`,
	admin_audit_token_name: ({ name }) => `"${name}"`,
	admin_audit_token: ({ id }) => `token: ${id}`,
	admin_audit_token_count: ({ count }) => `${count} ${plural(count, 'token', 'tokens')}`,
	admin_audit_role: ({ role }) => `role: ${role}`,
	admin_audit_email: ({ email }) => `email: ${email}`,
	admin_audit_invite: ({ id }) => `invite: ${id}`,

	admin_role_grant_history: () => 'Role-Grant History',
	admin_loading_role_grant_history: () => 'loading role-grant history...',
	admin_action: () => 'action',

	admin_surface: () => 'Surface',
	admin_surface_intro: () => 'API routes, middleware, schemas, environment, and events.',
	admin_loading_surface: () => 'loading surface...',

	admin_surface_route_count: ({ count }) => `${count} ${plural(count, 'route', 'routes')}`,
	admin_surface_public_count: ({ count }) => `${count} public`,
	admin_surface_authenticated_count: ({ count }) => `${count} authenticated`,
	admin_surface_role_count: ({ count }) => `${count} role`,
	admin_surface_credential_count: ({ count }) => `${count} credential-gated`,
	admin_surface_keeper_count: ({ count }) => `${count} keeper`,
	admin_surface_middleware_count: ({ count }) => `${count} middleware`,
	admin_surface_rpc_method_count: ({ count }) =>
		`${count} ${plural(count, 'rpc method', 'rpc methods')}`,
	admin_surface_ws_method_count: ({ count }) =>
		`${count} ${plural(count, 'ws method', 'ws methods')}`,
	admin_surface_env_count: ({ count }) => `${count} env`,
	admin_surface_event_count: ({ count }) => `${count} ${plural(count, 'event', 'events')}`,
	admin_surface_warning_count: ({ count }) => `${count} ${plural(count, 'warning', 'warnings')}`,
	admin_surface_method_count: ({ count }) => `${count} ${plural(count, 'method', 'methods')}`,
	admin_surface_routes: () => 'Routes',
	admin_surface_auth_filter: () => 'auth filter',
	admin_surface_auth_all: () => 'all',
	admin_surface_no_routes_match: () => 'no routes match filter',
	admin_surface_method: () => 'method',
	admin_surface_path: () => 'path',
	admin_surface_auth: () => 'auth',
	admin_surface_middleware: () => 'Middleware',
	admin_surface_middleware_column: () => 'middleware',
	admin_surface_description: () => 'description',
	admin_surface_route_details: ({ route }) => `${route} details`,
	admin_surface_route_middleware: () => 'middleware:',
	admin_surface_params: () => 'params',
	admin_surface_query: () => 'query',
	admin_surface_input: () => 'input',
	admin_surface_output: () => 'output',
	admin_surface_errors: () => 'errors',
	admin_surface_no_middleware: () => 'no middleware',
	admin_surface_name: () => 'name',
	admin_surface_environment: () => 'Environment',
	admin_surface_sensitivity: () => 'sensitivity',
	admin_surface_optional: () => 'optional',
	admin_surface_has_default: () => 'has default',
	admin_surface_yes: () => 'yes',
	admin_surface_no: () => 'no',
	admin_surface_none: () => 'none',
	admin_surface_none_void: () => 'none (void)',
	admin_surface_events: () => 'Events',
	admin_surface_channel: () => 'channel',
	admin_surface_event_params: ({ method }) => `${method} params`,
	admin_surface_rpc_endpoints: () => 'RPC Endpoints',
	admin_surface_ws_endpoints: () => 'WebSocket Endpoints',
	admin_surface_no_methods: () => 'no methods',
	admin_surface_side_effects: () => 'side effects',
	admin_surface_rate_limit: () => 'rate limit',
	admin_surface_kind: () => 'kind',
	admin_surface_method_schemas: ({ method }) => `${method} schemas`,
	admin_surface_diagnostics: () => 'Diagnostics',
	admin_surface_level: () => 'level',
	admin_surface_category: () => 'category',
	admin_surface_message: () => 'message',
	admin_surface_source: () => 'source',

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
	already_bootstrapped: () =>
		"Setup isn't open on this server: it's already set up, or it started without a bootstrap token file.",
	token_file_missing: () =>
		'The server has no bootstrap token file. Add the file, then restart the server.',
	token_file_undeletable: () =>
		"The token is right, but the server couldn't delete its token file, so nothing was created. Give the server write access to the token's directory, then try the same token again.",
	no_matching_invite: () => 'No matching invite found for these credentials.',
	username_or_email_taken: () => 'Username or email is already in use.'
};

const get_labels_en = (): FuzAppLabels => FUZ_APP_LABELS_EN;

/**
 * The labels fuz_app's components read, as a getter: a component calls it
 * while rendering, so a getter that reads reactive state (the app's locale)
 * swaps every label in place when that state changes. Unset, it returns
 * `FUZ_APP_LABELS_EN`. fuz_ui's own components read `fuz_ui_labels_context`.
 *
 * @example
 * ```ts
 * // the app's root layout: one labels object per locale, swapped whole
 * fuz_app_labels_context.set(() => fuz_app_labels_by_locale[locale_state.locale]);
 * // or one object of functions that read the locale, such as compiled messages
 * fuz_app_labels_context.set(() => fuz_app_label_messages);
 * ```
 */
export const fuz_app_labels_context = create_context<() => FuzAppLabels>(() => get_labels_en);

/** A piece of a split label: its text, or the name of a slot a component fills with markup. */
export type LabelPiece<T extends string = string> =
	{ text: string; slot?: undefined } | { text?: undefined; slot: T };

const LABEL_SLOT_MARK = '\u0000';

// TODO @many use fuz_ui's `split_label` and `SplitLabel` once fuz_app's fuz_ui has them, and delete these
/**
 * Splits a label around values a component renders as markup of its own (a
 * name in bold, a time with its tooltip): calls `label` with a marker in
 * each slot's place, so the pieces come back in the order the label's
 * language puts them. A slot the label's text leaves out, or whose marker it
 * alters, is missing from the pieces; a slot it repeats comes back each time.
 *
 * @param label - a label whose values are the slots, such as `admin_last_changed_by`
 * @param slots - the slot names, the label's value names
 * @returns the text between the slots, and each slot by name, in order
 */
export const split_label = <T extends string>(
	label: (params: Record<T, string>) => string,
	slots: ReadonlyArray<T>
): Array<LabelPiece<T>> => {
	const params = {} as Record<T, string>;
	for (const slot of slots) params[slot] = LABEL_SLOT_MARK + slot + LABEL_SLOT_MARK;
	const parts = label(params).split(LABEL_SLOT_MARK);
	const pieces: Array<LabelPiece<T>> = [];
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i]!;
		// the marks pair up, so the odd parts are the slot names between them
		if (i % 2 === 1) {
			if ((slots as ReadonlyArray<string>).includes(part)) pieces.push({ slot: part as T });
		} else if (part) {
			pieces.push({ text: part });
		}
	}
	return pieces;
};
