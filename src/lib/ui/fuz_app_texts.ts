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
 * `admin_audit_*` texts (`format_audit_metadata`), keeping the values in it
 * as data.
 *
 * An app in another language sets `fuz_app_texts_context` once, at its root.
 * Every key is required, so a text fuz_app adds is a type error where an app
 * translates, rather than English left silently on its pages.
 *
 * The English is data, `FUZ_APP_TEXT_SET`, a fuz_util text set, as fuz_ui's
 * is (`FUZ_UI_TEXT_SET`): every text is a function, of nothing (`log_in()`)
 * or of one object of named values (`username_rule({min, max})`, `count`
 * where a plural turns on it). An app adds its languages with
 * `extend_texts(FUZ_APP_TEXT_SET, translations)`, from fuz_util's
 * `create_text_definers` over its languages, which requires every key
 * (`null` for a text not yet translated). The one formatter, `relative_time`,
 * is the app's to supply beside the texts.
 *
 * Naming: a field's title is its bare key and a differing placeholder takes
 * `_placeholder`; where a text has a bare form and a variant carrying more,
 * the variant is the bare key suffixed by what it adds (`response_error`,
 * `response_error_code`); a server refusal's text is its error code
 * (`role_grant_offer_self_target`), and a failure category's is its JSON-RPC
 * error code name prefixed `request_` (`request_forbidden`); a count shown
 * while more pages exist is suffixed `_at_least` (`admin_more_at_least`),
 * except a bare number standing alone (`AdminOverview`'s figures), whose `+`
 * isn't a text; a
 * sentence with a value rendered as markup is one text, split around it with
 * fuz_util's `split_text` (`admin_last_changed_by`); a text only the
 * admin components show is prefixed `admin_` (`SurfaceExplorer`'s
 * `admin_surface_`). The keys are disjoint from `FuzUiTexts`'.
 *
 * @module
 */

import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';
import { create_texts, define_texts, type Texts } from '@fuzdev/fuz_util/texts.ts';
import { format_relative_time } from './ui_format.ts';

/** fuz_app's English, by key: what an app translates with `extend_texts`. */
export const FUZ_APP_TEXT_SET = define_texts({
	// fields, shared by the auth forms
	/** `LoginForm`'s login field, unless the caller passes `username_label`. */
	username_or_email: { en: 'username or email' },
	username: { en: 'username' },
	/** The username rule, under the field while the value breaks it. */
	username_rule: {
		en: '{min}-{max} chars, starts with a letter, ends with letter/number, middle allows dash/underscore'
	},
	/** `SignupForm`'s email field, which is optional. */
	email: { en: 'email (optional)' },
	email_placeholder: { en: 'email' },
	password: { en: 'password' },
	/** A new password's field title, naming its minimum length. */
	new_password: { en: 'password (min {min} characters)' },
	password_too_short: { en: 'password must be at least {min} characters' },
	confirm_password: { en: 'confirm password' },
	passwords_do_not_match: { en: 'passwords do not match' },
	bootstrap_token: { en: 'bootstrap token' },
	bootstrap_token_placeholder: { en: 'paste token' },
	/** `BootstrapForm`'s username placeholder, an example name for the first keeper. */
	bootstrap_username_placeholder: { en: 'admin' },
	// buttons
	log_in: { en: 'log in' },
	log_out: { en: 'log out' },
	sign_up: { en: 'sign up' },
	/** `BootstrapForm`'s submit. */
	create_account: { en: 'create account' },
	/** `ConfirmButton`'s confirm button title with no `title` of its own. */
	confirm: { en: 'confirm' },
	/** `ConfirmButton`'s confirm button title, given the trigger's `title`. */
	confirm_action: { en: 'confirm {title}' },
	cancel: { en: 'cancel' },
	// `Datatable`
	/** `Datatable`'s empty state, unless the caller passes an `empty` snippet. */
	no_data: { en: 'no data' },
	// `RoleGrantOfferInbox`
	pending_offers: { en: 'Pending Offers' },
	no_pending_offers: { en: 'No pending offers.' },
	/** An offer's sender, given its formatted actor. */
	offer_from: { en: 'from {actor}' },
	/** When an offer lapses, given its `expires_at` as `relative_time` words it. */
	offer_expires: { en: 'expires {time}' },
	offer_for_another_actor: { en: 'for another of your actors — act as it to accept or decline' },
	accept: { en: 'accept' },
	decline: { en: 'decline' },
	decline_offer: { en: 'decline offer' },
	decline_reason: { en: 'reason (optional)' },
	decline_reason_placeholder: { en: 'optional reason' },
	confirm_decline: { en: 'confirm decline' },
	/** The scope a global offer shows. */
	global_scope: { en: 'global' },
	/** An accept or decline refused because the offer's time ran out. */
	role_grant_offer_expired: { en: 'This offer has expired.' },
	/** An accept or decline refused because the offer was declined, retracted, or superseded. */
	role_grant_offer_terminal: { en: 'This offer was already answered or withdrawn.' },
	// `RoleGrantOfferForm`
	role: { en: 'role' },
	offer_message: { en: 'message (optional)' },
	offer_message_placeholder: { en: 'optional note for the recipient' },
	send_offer: { en: 'send offer' },
	role_grant_offer_self_target: { en: 'You cannot offer a role_grant to yourself.' },
	role_grant_offer_role_not_grantable: { en: 'That role cannot be offered through this form.' },
	role_grant_offer_not_authorized: { en: 'You are not authorized to offer that role.' },
	role_grant_builtin_scoped: { en: 'That role can only be offered globally, not within a scope.' },
	role_grant_offer_actor_account_mismatch: { en: 'That actor is not on the recipient account.' },
	role_grant_offer_actor_mismatch: {
		en: 'This offer is for a different actor on the recipient account.'
	},
	// `RoleGrantOfferHistory`
	offer_history: { en: 'Offer History' },
	loading_offer_history: { en: 'loading history...' },
	offer_direction: { en: 'direction' },
	offer_scope: { en: 'scope' },
	offer_status: { en: 'status' },
	offer_time: { en: 'time' },
	offer_sent: { en: 'sent' },
	offer_received: { en: 'received' },
	/** A sent offer's recipient, given its formatted account. */
	offer_to: { en: 'to {account}' },
	offer_status_pending: { en: 'pending' },
	offer_status_accepted: { en: 'accepted' },
	offer_status_declined: { en: 'declined' },
	offer_status_retracted: { en: 'retracted' },
	offer_status_superseded: { en: 'superseded' },
	offer_status_expired: { en: 'expired' },
	// `AccountSessions`
	sessions: { en: 'Sessions' },
	/** The count of active sessions beside the heading. */
	active_session_count: { en: '{count} active' },
	loading_sessions: { en: 'loading sessions...' },
	session: { en: 'session' },
	session_created: { en: 'created' },
	session_expires: { en: 'expires' },
	session_current: { en: 'current' },
	session_active: { en: 'active' },
	revoke: { en: 'revoke' },
	revoking: { en: 'revoking…' },
	revoke_all: { en: 'revoke all' },
	/** The revoke-all confirm's title. */
	revoke_all_sessions: { en: 'revoke all sessions' },
	logging_out: { en: 'logging out…' },
	// admin, shared by the admin components
	admin_loading: { en: 'loading...' },
	admin_retry: { en: 'retry' },
	admin_load_more: { en: 'load more' },
	/** `AdminRoleGrantHistory`'s column of who acted. */
	admin_by: { en: 'by' },
	admin_target: { en: 'target' },
	admin_time: { en: 'time' },
	admin_created: { en: 'created' },
	admin_delete: { en: 'delete' },
	admin_signup: { en: 'Signup' },
	admin_accounts: { en: 'Accounts' },
	admin_invites: { en: 'Invites' },
	admin_invite_claimed: { en: 'claimed' },
	admin_invite_unclaimed: { en: 'unclaimed' },
	/** A role grant's creation, as an event. */
	admin_role_grant_create: { en: 'grant' },
	/** A role grant's revocation, as an event. */
	admin_role_grant_revoke: { en: 'revoke' },
	// `AdminOverview`
	admin_view_all: { en: 'view all' },
	/** The security panel's link to the audit log. */
	admin_view_audit_log: { en: 'audit log' },
	admin_recent_activity: { en: 'Recent Activity' },
	admin_security: { en: 'Security' },
	admin_system: { en: 'System' },
	/** Beside the account count, shown on its own. */
	admin_overview_accounts: { en: { one: 'account', other: 'accounts' } },
	/** The accounts holding no role. */
	admin_overview_unroled: { en: '{count} unroled' },
	admin_no_roles: { en: 'no roles' },
	/** The rows a list leaves out, given how many. */
	admin_more: { en: '+{count} more' },
	/** The rows a list leaves out while more pages exist, given how many are loaded. */
	admin_more_at_least: { en: '{count}+ more' },
	/**
	 * Beside the active session count, shown on its own: plural forms of one
	 * form, so a language whose word agrees with the count can.
	 */
	admin_overview_active: { en: { other: 'active' } },
	/** Beside the count of users with a session, shown on its own. */
	admin_overview_unique_users: { en: { one: 'unique user', other: 'unique users' } },
	/**
	 * The newest session, given its account's username and when it was
	 * created, as `relative_time` words it: each stands where its markup
	 * renders (see fuz_util's `split_text`).
	 */
	admin_newest_session: { en: 'newest session: {username} {time}' },
	admin_public_signup: { en: 'public signup' },
	admin_signup_open: { en: 'open' },
	admin_signup_invite_only: { en: 'invite-only' },
	/** Beside the unclaimed invite count, shown on its own; plural, as `admin_overview_active`. */
	admin_overview_unclaimed: { en: { other: 'unclaimed' } },
	/** Beside the invite count, shown on its own; plural, as `admin_overview_active`. */
	admin_overview_total: { en: { other: 'total' } },
	admin_no_events: { en: 'no events' },
	/** A failed event's chip. */
	admin_event_failed: { en: 'fail' },
	/** Beside the count of failed logins, shown on its own, given the window's `hours`. */
	admin_failed_logins_in_window: {
		en: { one: 'failed login in the last {hours}h', other: 'failed logins in the last {hours}h' }
	},
	/** The newest failed login, given when as `relative_time` words it. */
	admin_latest: { en: 'latest {time}' },
	/** Beside the count of role grant changes, shown on its own, given the window's `hours`. */
	admin_role_grant_changes_in_window: {
		en: {
			one: 'role_grant change in the last {hours}h',
			other: 'role_grant changes in the last {hours}h'
		}
	},
	/**
	 * When the settings last changed, as `relative_time` words it: `time`
	 * stands where its markup renders (see fuz_util's `split_text`).
	 */
	admin_last_changed: { en: 'last changed: {time}' },
	/** `admin_last_changed`, given who changed them too. */
	admin_last_changed_by: { en: 'last changed: {time} by {username}' },
	// `AdminSettings`
	admin_settings: { en: 'Settings' },
	admin_authentication: { en: 'Authentication' },
	/**
	 * The logged-in account (`AdminSettings`, `AdminOverview`), given its
	 * `username`: it stands where the bold name renders (see fuz_util's `split_text`).
	 */
	admin_logged_in_as_account: { en: 'Logged in as {username}.' },
	admin_logged_in_via_cookie: { en: 'Logged in via session cookie.' },
	// `OpenSignupToggle`
	admin_loading_settings: { en: 'loading settings...' },
	admin_open_signup: { en: 'open signup' },
	/** What open signup means while it's on. */
	admin_open_signup_on: { en: 'anyone can create an account without an invite' },
	/** What open signup means while it's off. */
	admin_open_signup_off: { en: 'account creation requires an invite' },
	// `AdminAccounts`
	/** The count of accounts. */
	admin_account_count: { en: { one: '{count} account', other: '{count} accounts' } },
	admin_show_deleted: { en: 'show deleted' },
	/** What delete does, under the show-deleted toggle. */
	admin_soft_delete_note: {
		en: '“delete” is a reversible soft-delete (tombstone) — enable “show deleted” to reactivate an account. Permanent hard-delete (purge) is keeper/CLI-only and intentionally not available here.'
	},
	admin_loading_accounts: { en: 'loading accounts...' },
	admin_role_grants: { en: 'role_grants' },
	/** The column offering roles. */
	admin_grant: { en: 'grant' },
	admin_manage: { en: 'manage' },
	admin_email_verified: { en: 'verified' },
	admin_email_unverified: { en: 'unverified' },
	/** When an account was created, given the time as `relative_time` words it. */
	admin_joined: { en: 'joined {time}' },
	/** When an account last changed, given the time as `relative_time` words it. */
	admin_updated: { en: 'updated {time}' },
	/** When a role grant lapses, given the time as `relative_time` words it. */
	admin_expires: { en: 'expires {time}' },
	/** The revoke confirm's title, given the role. */
	admin_revoke_role: { en: 'revoke {role}' },
	/** A pending offer's title, given when it lapses as `relative_time` words it. */
	admin_offer_awaiting: { en: 'awaiting acceptance — expires {time}' },
	/** A pending offer, given its role and its sender's username. */
	admin_offer_pending: { en: '{role} (pending from @{username})' },
	admin_retract: { en: 'retract' },
	admin_retract_offer: { en: 'retract offer' },
	/** An account with no role grants or offers. */
	admin_none: { en: 'none' },
	/** The grant confirm's title, given the role. */
	admin_offer_role: { en: 'offer {role}' },
	/** The grant confirm's button, given the role and the recipient's username. */
	admin_offer_role_to: { en: 'offer {role} to @{username}' },
	/** When an account was soft-deleted, given the time as `relative_time` words it. */
	admin_deleted: { en: 'deleted {time}' },
	admin_reactivate: { en: 'reactivate' },
	/** The delete confirm's title, given the username. */
	admin_soft_delete: { en: 'soft-delete @{username}' },
	/** The delete confirm's button, given the username. */
	admin_soft_delete_reversible: { en: 'soft-delete @{username} (reversible)' },
	admin_clear_lockout: { en: 'clear lockout' },
	/** The clear-lockout button's title, given the username. */
	admin_clear_lockout_username: { en: 'clear the failed-login lockout of @{username}' },
	admin_lockout_cleared: { en: 'lockout cleared' },
	// `AdminSessions`
	admin_active_sessions: { en: 'Active Sessions' },
	/** The count of active sessions while more pages exist, given how many are loaded. */
	admin_active_session_count_at_least: { en: '{count}+ active' },
	admin_user: { en: 'user' },
	admin_revoke_sessions: { en: 'revoke sessions' },
	/** The revoke-sessions confirm's title, given the username. */
	admin_revoke_sessions_username: { en: 'revoke all sessions for @{username}' },
	admin_revoke_tokens: { en: 'revoke tokens' },
	/** The revoke-tokens confirm's title, given the username. */
	admin_revoke_tokens_username: { en: 'revoke all tokens for @{username}' },
	// `AdminInvites`
	/** The unclaimed and total invite counts. */
	admin_invite_counts: { en: '{unclaimed} unclaimed / {total} total' },
	/** The unclaimed and total invite counts while more pages exist, given how many are loaded. */
	admin_invite_counts_at_least: { en: '{unclaimed}+ unclaimed / {total}+ total' },
	admin_invite_target: { en: 'Invite Target' },
	admin_invite_email: { en: 'email' },
	admin_invite_email_placeholder: { en: 'email (optional)' },
	admin_invite_username_placeholder: { en: 'username (optional)' },
	admin_create_invite: { en: 'create invite' },
	admin_loading_invites: { en: 'loading invites...' },
	admin_invite_status: { en: 'status' },
	admin_created_by: { en: 'created by' },
	admin_actions: { en: 'actions' },
	/** Who claimed an invite, given their username. */
	admin_claimed_by: { en: 'by {username}' },
	admin_delete_invite: { en: 'delete invite' },
	// `AdminAuditLog`
	admin_audit_log: { en: 'Audit Log' },
	admin_filter: { en: 'filter' },
	admin_all_events: { en: 'all events' },
	admin_refresh: { en: 'refresh' },
	admin_stream: { en: 'stream' },
	admin_stream_stop: { en: 'stop' },
	admin_stream_closed: { en: 'stream closed' },
	admin_stream_connected: { en: 'connected' },
	admin_stream_connecting: { en: 'connecting...' },
	/** A failed gap fill, given the failure as `format_request_error` words it. */
	admin_gap_fill_error: {
		en: "couldn't load the events since the list loaded or while the stream was disconnected: {error} — refresh to reload the list"
	},
	admin_gap_truncated: {
		en: 'more events arrived since the list loaded or while the stream was disconnected than could be loaded, so some may be missing — refresh to reload the list'
	},
	admin_loading_audit_log: { en: 'loading audit log...' },
	admin_event: { en: 'event' },
	admin_outcome: { en: 'outcome' },
	admin_outcome_success: { en: 'success' },
	admin_outcome_failure: { en: 'failure' },
	admin_actor: { en: 'actor' },
	admin_ip: { en: 'ip' },
	admin_metadata: { en: 'metadata' },
	// the metadata column's summaries, by `format_audit_metadata`
	/** An account's username, in a login, signup, or invite summary. */
	admin_audit_user: { en: 'user: {username}' },
	/** A failed bootstrap's error, as the server recorded it. */
	admin_audit_error: { en: 'error: {error}' },
	/** A signup that claimed an invite. */
	admin_audit_via_invite: { en: 'via invite' },
	/** A signup through open signup. */
	admin_audit_open_signup: { en: 'open signup' },
	/** The sessions a password change revoked. */
	admin_audit_sessions_revoked: {
		en: { one: '{count} session revoked', other: '{count} sessions revoked' }
	},
	/** A logged-out or revoked session, given its truncated id. */
	admin_audit_session: { en: 'session: {id}' },
	/** The sessions a revoke-all ended. */
	admin_audit_session_count: { en: { one: '{count} session', other: '{count} sessions' } },
	/** A created token, given its name. */
	admin_audit_token_name: { en: '"{name}"' },
	/** A revoked token, given its truncated id. */
	admin_audit_token: { en: 'token: {id}' },
	/** The tokens a revoke-all ended. */
	admin_audit_token_count: { en: { one: '{count} token', other: '{count} tokens' } },
	/** A granted or revoked role, given its name. */
	admin_audit_role: { en: 'role: {role}' },
	/** An invite's email. */
	admin_audit_email: { en: 'email: {email}' },
	/** A deleted invite, given its truncated id. */
	admin_audit_invite: { en: 'invite: {id}' },
	// `AdminRoleGrantHistory`
	admin_role_grant_history: { en: 'Role-Grant History' },
	admin_loading_role_grant_history: { en: 'loading role-grant history...' },
	admin_action: { en: 'action' },
	// `AdminSurface`
	admin_surface: { en: 'Surface' },
	admin_surface_intro: { en: 'API routes, middleware, schemas, environment, and events.' },
	admin_loading_surface: { en: 'loading surface...' },
	// `SurfaceExplorer`
	admin_surface_route_count: { en: { one: '{count} route', other: '{count} routes' } },
	admin_surface_public_count: { en: '{count} public' },
	admin_surface_authenticated_count: { en: '{count} authenticated' },
	admin_surface_role_count: { en: '{count} role' },
	admin_surface_credential_count: { en: '{count} credential-gated' },
	admin_surface_keeper_count: { en: '{count} keeper' },
	admin_surface_middleware_count: { en: '{count} middleware' },
	admin_surface_rpc_method_count: {
		en: { one: '{count} rpc method', other: '{count} rpc methods' }
	},
	admin_surface_ws_method_count: { en: { one: '{count} ws method', other: '{count} ws methods' } },
	admin_surface_env_count: { en: '{count} env' },
	admin_surface_event_count: { en: { one: '{count} event', other: '{count} events' } },
	admin_surface_warning_count: { en: { one: '{count} warning', other: '{count} warnings' } },
	/** An endpoint's method count. */
	admin_surface_method_count: { en: { one: '{count} method', other: '{count} methods' } },
	admin_surface_routes: { en: 'Routes' },
	admin_surface_auth_filter: { en: 'auth filter' },
	/** The auth filter's option for every route; the other options are auth kinds, shown as they are. */
	admin_surface_auth_all: { en: 'all' },
	admin_surface_no_routes_match: { en: 'no routes match filter' },
	admin_surface_method: { en: 'method' },
	admin_surface_path: { en: 'path' },
	admin_surface_auth: { en: 'auth' },
	/** The middleware heading. */
	admin_surface_middleware: { en: 'Middleware' },
	/** A route's middleware count, its column. */
	admin_surface_middleware_column: { en: 'middleware' },
	admin_surface_description: { en: 'description' },
	/** A route's expander, its accessible name, given the route's key. */
	admin_surface_route_details: { en: '{route} details' },
	/** A route's middleware, heading its expanded list. */
	admin_surface_route_middleware: { en: 'middleware:' },
	admin_surface_params: { en: 'params' },
	admin_surface_query: { en: 'query' },
	admin_surface_input: { en: 'input' },
	admin_surface_output: { en: 'output' },
	admin_surface_errors: { en: 'errors' },
	admin_surface_no_middleware: { en: 'no middleware' },
	admin_surface_name: { en: 'name' },
	admin_surface_environment: { en: 'Environment' },
	admin_surface_sensitivity: { en: 'sensitivity' },
	admin_surface_optional: { en: 'optional' },
	admin_surface_has_default: { en: 'has default' },
	admin_surface_yes: { en: 'yes' },
	admin_surface_no: { en: 'no' },
	/** A missing value: no sensitivity, no event params. */
	admin_surface_none: { en: 'none' },
	/** A method that takes no input. */
	admin_surface_none_void: { en: 'none (void)' },
	admin_surface_events: { en: 'Events' },
	admin_surface_channel: { en: 'channel' },
	/** An event's expander, its accessible name, given the event's method. */
	admin_surface_event_params: { en: '{method} params' },
	admin_surface_rpc_endpoints: { en: 'RPC Endpoints' },
	admin_surface_ws_endpoints: { en: 'WebSocket Endpoints' },
	admin_surface_no_methods: { en: 'no methods' },
	admin_surface_side_effects: { en: 'side effects' },
	admin_surface_rate_limit: { en: 'rate limit' },
	admin_surface_kind: { en: 'kind' },
	/** A method's expander, its accessible name, given the method's name. */
	admin_surface_method_schemas: { en: '{method} schemas' },
	admin_surface_diagnostics: { en: 'Diagnostics' },
	admin_surface_level: { en: 'level' },
	admin_surface_category: { en: 'category' },
	admin_surface_message: { en: 'message' },
	admin_surface_source: { en: 'source' },
	// `RequestError`, as `format_request_error` words it
	rate_limited_moment: { en: 'Too many attempts. Try again in a moment.' },
	/** A `429`'s wait under a minute, in whole seconds. */
	rate_limited_seconds: {
		en: {
			one: 'Too many attempts. Try again in {count} second.',
			other: 'Too many attempts. Try again in {count} seconds.'
		}
	},
	/** A `429`'s wait of a minute or more, in whole minutes. */
	rate_limited_minutes: {
		en: {
			one: 'Too many attempts. Try again in {count} minute.',
			other: 'Too many attempts. Try again in {count} minutes.'
		}
	},
	/** A `429` that didn't say how long. */
	rate_limited: { en: 'Too many attempts. Try again later.' },
	/**
	 * A failed response's category message followed by its code, when the code
	 * is more specific than the category ("Not found. (role_grant_not_found)").
	 */
	error_with_code: { en: '{message} ({code})' },
	/** A server-side failure (`internal_error`). */
	request_internal_error: { en: 'Something went wrong.' },
	/**
	 * A request the server refused as it stands: `invalid_request`, and the
	 * codes sharing its `400` (`parse_error`, `invalid_params`), and
	 * `validation_error`.
	 */
	request_invalid_request: { en: 'The request was not accepted.' },
	request_unauthenticated: { en: 'You need to log in.' },
	request_forbidden: { en: 'You are not allowed to do that.' },
	/** `not_found`, and `method_not_found`, which shares its `404`. */
	request_not_found: { en: 'Not found.' },
	request_conflict: { en: 'That conflicts with what already exists.' },
	request_service_unavailable: { en: 'The service is unavailable. Try again later.' },
	request_timeout: { en: 'The request took too long. Try again.' },
	/** `request_cancelled`, which the prefix would double. */
	request_cancelled: { en: 'The request was cancelled.' },
	/** A failed response with no code whose status no category answers (a proxy's `502`). */
	response_error: { en: 'Error: {status}' },
	/** A failed response whose status no category answers, given its status and code. */
	response_error_code: { en: 'Error {status}: {code}' },
	connection_error: { en: 'Connection failed' },
	// `AuthError`, as `format_auth_error` words its own kinds
	invalid_credentials: { en: 'Invalid credentials' },
	/** `BootstrapForm`'s `401`: the token isn't the one on disk. */
	invalid_bootstrap_token: { en: 'That bootstrap token is not valid.' },
	/**
	 * `BootstrapForm`'s `403`: the window is closed, because the server is set
	 * up or because it has had no readable token file since it started.
	 */
	already_bootstrapped: {
		en: "Setup isn't open on this server: it's already set up, or it started without a bootstrap token file."
	},
	/** `BootstrapForm`'s `404`: the server has no token file, and needs a restart once it does. */
	token_file_missing: {
		en: 'The server has no bootstrap token file. Add the file, then restart the server.'
	},
	/** `BootstrapForm`'s `500` when the token matched but its file couldn't be deleted. */
	token_file_undeletable: {
		en: "The token is right, but the server couldn't delete its token file, so nothing was created. Give the server write access to the token's directory, then try the same token again."
	},
	no_matching_invite: { en: 'No matching invite found for these credentials.' },
	username_or_email_taken: { en: 'Username or email is already in use.' }
});

/**
 * The texts fuz_app's components read: `FUZ_APP_TEXT_SET` read in a locale,
 * and the one formatter beside them.
 */
export type FuzAppTexts = Texts<typeof FUZ_APP_TEXT_SET> & {
	/** A time relative to now, given its ISO 8601 `timestamp` ("in 3d", "2h ago"). */
	readonly relative_time: (params: { timestamp: string }) => string;
};

/** fuz_app's texts in English, what every component reads when no app sets its own. */
export const FUZ_APP_TEXTS_EN: FuzAppTexts = {
	...create_texts(FUZ_APP_TEXT_SET),
	relative_time: ({ timestamp }) => format_relative_time(timestamp)
};

const get_texts_en = (): FuzAppTexts => FUZ_APP_TEXTS_EN;

/**
 * The texts fuz_app's components read, as a getter: a component calls it
 * while rendering, so a getter that reads reactive state (the app's locale)
 * swaps every text in place when that state changes. Unset, it returns
 * `FUZ_APP_TEXTS_EN`. fuz_ui's own components read `fuz_ui_texts_context`.
 *
 * @example
 * ```ts
 * // the app's root layout: fuz_app's texts with the app's languages added,
 * // each text reading the app's locale when called
 * const texts = {
 * 	...create_texts(extend_texts(FUZ_APP_TEXT_SET, translations), () => text_context),
 * 	relative_time: ({timestamp}) => app_relative_time(timestamp), // the app's own, in its locale
 * };
 * fuz_app_texts_context.set(() => texts);
 * ```
 */
export const fuz_app_texts_context = create_context<() => FuzAppTexts>(() => get_texts_en);
