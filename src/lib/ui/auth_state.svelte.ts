/**
 * Reactive state for cookie-based authentication.
 *
 * SPA auth pattern: prerendered static HTML served by Hono, no SvelteKit
 * server for SSR sessions. On load, fetches `GET /api/account/status` which
 * returns the current account (200) or 401 with optional `bootstrap_available`.
 * Login sends username + password once, then a signed httpOnly cookie handles
 * all subsequent requests.
 *
 * @example
 * ```svelte
 * <script lang="ts">
 * 	import {AuthState, auth_state_context} from '@fuzdev/fuz_app/ui/auth_state.svelte.ts';
 *
 * 	const auth = new AuthState();
 * 	auth_state_context.set(auth);
 * 	auth.check_session();
 * </script>
 *
 * {#if auth.verifying}
 * 	<p>checking session…</p>
 * {:else if auth.needs_bootstrap}
 * 	<BootstrapForm />
 * {:else if !auth.verified}
 * 	<LoginForm />
 * {:else}
 * 	<p>logged in as {auth.account?.username}</p>
 * 	<button onclick={() => auth.logout()}>logout</button>
 * {/if}
 * ```
 *
 * @module
 */

import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';

import { ui_fetch } from './ui_fetch.ts';
import {
	format_request_error,
	to_request_error,
	to_request_error_from_response,
	type RequestError
} from './request_error.ts';
import type { FuzAppLabels } from './fuz_app_labels.ts';
import {
	type ActorSummaryJson,
	is_role_grant_active,
	type RoleGrantSummaryJson,
	type SessionAccount
} from '../auth/account_schema.ts';
import { ROLE_ADMIN } from '../auth/role_schema.ts';
// type-only: `error_schemas.ts` builds its REST schemas eagerly, which the
// browser needn't load for a few codes, so the literals below are checked
// against its constants by type
import type {
	ERROR_ALREADY_BOOTSTRAPPED,
	ERROR_INVALID_CREDENTIALS,
	ERROR_INVALID_TOKEN,
	ERROR_NO_MATCHING_INVITE,
	ERROR_SIGNUP_CONFLICT,
	ERROR_TOKEN_FILE_MISSING,
	ERROR_TOKEN_FILE_UNDELETABLE
} from '../http/error_schemas.ts';

/**
 * Why a login, signup, or bootstrap failed, as data: the form words it in the
 * reader's language through `format_auth_error`. A `RequestError`, or one of
 * the auth refusals that read as their own words. Unlike a call site's
 * `RequestErrorReasons`, matched on the code alone, each refusal is matched
 * on its status and code together, since the same code answers differently
 * by route (a bootstrap's `401 invalid_token` is a wrong token, not a lapsed
 * session), and is a kind of its own, so a consumer can branch on it.
 */
export type AuthError =
	| RequestError
	/** A login's `401 invalid_credentials`. */
	| { kind: 'invalid_credentials' }
	/** A bootstrap's `401 invalid_token`: the token isn't the one on disk. */
	| { kind: 'invalid_bootstrap_token' }
	/**
	 * A bootstrap's `403 already_bootstrapped`: the bootstrap window is closed,
	 * because the server has its keeper or because it started (or since went)
	 * without a readable token file; only a restart reopens it.
	 */
	| { kind: 'already_bootstrapped' }
	/**
	 * A bootstrap's `404 token_file_missing`: the server has no token file to
	 * check against, and the window closes until a restart.
	 */
	| { kind: 'token_file_missing' }
	/**
	 * A bootstrap's `500` when the token matched but its file couldn't be
	 * deleted, so nothing was created; the operator fixes the directory's
	 * permissions and retries the same token.
	 */
	| { kind: 'token_file_undeletable' }
	/** A signup's `403 no_matching_invite`: no invite matches, or signup is closed. */
	| { kind: 'no_matching_invite' }
	/** A signup's `409 signup_conflict`. */
	| { kind: 'username_or_email_taken' };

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
		case 'already_bootstrapped':
			return labels.already_bootstrapped();
		case 'token_file_missing':
			return labels.token_file_missing();
		case 'token_file_undeletable':
			return labels.token_file_undeletable();
		case 'no_matching_invite':
			return labels.no_matching_invite();
		case 'username_or_email_taken':
			return labels.username_or_email_taken();
		default:
			return format_request_error(error, labels);
	}
};

/** An auth refusal worded as its own `AuthError` kind, given its status and code. */
interface AuthRefusal {
	status: number;
	code: string;
	error: AuthError;
}

const LOGIN_REFUSALS: ReadonlyArray<AuthRefusal> = [
	{
		status: 401,
		code: 'invalid_credentials' satisfies typeof ERROR_INVALID_CREDENTIALS,
		error: { kind: 'invalid_credentials' }
	}
];

const BOOTSTRAP_REFUSALS: ReadonlyArray<AuthRefusal> = [
	{
		status: 401,
		code: 'invalid_token' satisfies typeof ERROR_INVALID_TOKEN,
		error: { kind: 'invalid_bootstrap_token' }
	},
	{
		status: 403,
		code: 'already_bootstrapped' satisfies typeof ERROR_ALREADY_BOOTSTRAPPED,
		error: { kind: 'already_bootstrapped' }
	},
	{
		status: 404,
		code: 'token_file_missing' satisfies typeof ERROR_TOKEN_FILE_MISSING,
		error: { kind: 'token_file_missing' }
	},
	{
		status: 500,
		code: 'token_file_undeletable' satisfies typeof ERROR_TOKEN_FILE_UNDELETABLE,
		error: { kind: 'token_file_undeletable' }
	}
];

const SIGNUP_REFUSALS: ReadonlyArray<AuthRefusal> = [
	{
		status: 403,
		code: 'no_matching_invite' satisfies typeof ERROR_NO_MATCHING_INVITE,
		error: { kind: 'no_matching_invite' }
	},
	{
		status: 409,
		code: 'signup_conflict' satisfies typeof ERROR_SIGNUP_CONFLICT,
		error: { kind: 'username_or_email_taken' }
	}
];

/**
 * A failed auth response as its refusal's own kind, matched on status and
 * code together, so another refusal under the same status (a proxy's `403`,
 * the origin check's `forbidden_origin`) stays a `RequestError` rather than
 * reading as wrong credentials or a missing invite.
 */
const to_auth_error = async (
	response: Response,
	refusals: ReadonlyArray<AuthRefusal>
): Promise<AuthError> => {
	const error = await to_request_error_from_response(response);
	if (error.kind !== 'response') return error;
	const refusal = refusals.find((r) => r.status === error.status && r.code === error.code);
	return refusal ? { ...refusal.error } : error;
};

/**
 * Svelte context for `AuthState`.
 * Use `auth_state_context.set(state)` in the provider and `auth_state_context.get()` to access.
 */
export const auth_state_context = create_context<AuthState>();

export class AuthState {
	verifying = $state.raw(false);
	verified = $state.raw(false);
	verify_error: AuthError | null = $state.raw(null);
	account: SessionAccount | null = $state.raw(null);
	actor: ActorSummaryJson | null = $state.raw(null);
	role_grants: Array<RoleGrantSummaryJson> = $state.raw([]);
	/**
	 * The live subset of `role_grants`, at every scope. Liveness is judged when
	 * `role_grants` is assigned, so a grant that expires while the page stays
	 * open reads as active until the next `check_session`.
	 */
	readonly active_role_grants: Array<RoleGrantSummaryJson> = $derived(
		this.role_grants.filter((p) => is_role_grant_active(p))
	);
	/**
	 * The roles held globally — the role of each active grant whose `scope_id`
	 * is `null`. A grant scoped to one resource is not in here: it confers its
	 * role on that resource only, and a scoped grant of a builtin role confers
	 * nothing, so a role gate reads the global grant. Scoped grants are read
	 * from `active_role_grants`, by `scope_id`.
	 *
	 * Shapes the UI only — the server re-checks every request.
	 */
	readonly global_roles: ReadonlySet<string> = $derived(
		new Set(this.active_role_grants.filter((p) => p.scope_id === null).map((p) => p.role))
	);
	/** True for an active global `admin` grant, the rule the server's admin gates apply. */
	readonly is_admin: boolean = $derived(this.global_roles.has(ROLE_ADMIN));

	/** True when bootstrap is available (no accounts exist yet). */
	needs_bootstrap = $state.raw(false);

	/**
	 * Whether the account holds an active global grant of `role` — reactive
	 * when read in a `$derived` or the template. A scoped grant doesn't count;
	 * see `global_roles`.
	 *
	 * @param role - the role to check
	 */
	has_global_role(role: string): boolean {
		return this.global_roles.has(role);
	}

	/**
	 * Check auth state and bootstrap availability.
	 *
	 * Fetches `GET /api/account/status` — returns account info (200) or
	 * 401 with optional `bootstrap_available` flag.
	 * Called on init, and after login/bootstrap to refresh state.
	 *
	 * @mutates `this`
	 */
	async check_session(): Promise<void> {
		this.verifying = true;
		try {
			const response = await ui_fetch('/api/account/status');
			if (response.ok) {
				const data = await response.json();
				this.verified = true;
				this.account = data.account ?? null;
				this.actor = data.actor ?? null;
				this.role_grants = data.role_grants ?? [];
				this.needs_bootstrap = false;
			} else {
				this.verified = false;
				if (response.status === 401) {
					try {
						const data = await response.json();
						this.needs_bootstrap = data.bootstrap_available ?? false;
					} catch {
						// non-JSON error response
					}
				}
			}
		} catch {
			this.verified = false;
		} finally {
			this.verifying = false;
		}
	}

	/**
	 * Log in with username and password. Sets `verify_error` to an `AuthError`
	 * on a 401, 429, or other failure; refreshes the session via `check_session`
	 * on success.
	 *
	 * @returns `true` if login succeeded, `false` otherwise
	 * @mutates `this`
	 */
	async login(username: string, password: string): Promise<boolean> {
		this.verifying = true;
		this.verify_error = null;

		try {
			const response = await ui_fetch('/api/account/login', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ username, password })
			});

			if (response.ok) {
				this.verified = true;
				// Fetch account info
				await this.check_session();
				return true;
			}

			this.verify_error = await to_auth_error(response, LOGIN_REFUSALS);
			return false;
		} catch (e) {
			this.verify_error = to_request_error(e);
			return false;
		} finally {
			this.verifying = false;
		}
	}

	/**
	 * Bootstrap the first keeper account using a single-use token. Sets
	 * `verify_error` to the route's refusal as its own kind
	 * (`invalid_bootstrap_token`, `already_bootstrapped`, `token_file_missing`,
	 * `token_file_undeletable`), else a `RequestError`.
	 *
	 * @returns `true` if bootstrap succeeded, `false` otherwise
	 * @mutates `this`
	 */
	async bootstrap(token: string, username: string, password: string): Promise<boolean> {
		this.verifying = true;
		this.verify_error = null;

		try {
			const response = await ui_fetch('/api/account/bootstrap', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ token, username, password })
			});

			if (response.ok) {
				this.verified = true;
				this.needs_bootstrap = false;
				await this.check_session();
				return true;
			}

			this.verify_error = await to_auth_error(response, BOOTSTRAP_REFUSALS);
			return false;
		} catch (e) {
			this.verify_error = to_request_error(e);
			return false;
		} finally {
			this.verifying = false;
		}
	}

	/**
	 * Sign up via invite (or open signup, when `app_settings.open_signup`
	 * is true server-side). Sets `verify_error` to an `AuthError` on a 403, 409,
	 * 429, or other failure.
	 *
	 * @returns `true` if signup succeeded, `false` otherwise
	 * @mutates `this`
	 */
	async signup(username: string, password: string, email?: string): Promise<boolean> {
		this.verifying = true;
		this.verify_error = null;

		try {
			const body: Record<string, string> = { username, password };
			if (email) body.email = email;

			const response = await ui_fetch('/api/account/signup', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body)
			});

			if (response.ok) {
				this.verified = true;
				await this.check_session();
				return true;
			}

			this.verify_error = await to_auth_error(response, SIGNUP_REFUSALS);
			return false;
		} catch (e) {
			this.verify_error = to_request_error(e);
			return false;
		} finally {
			this.verifying = false;
		}
	}

	/**
	 * Log out — best-effort `POST /api/account/logout` to clear the session
	 * cookie, then clears local state regardless of the network outcome.
	 *
	 * @mutates `this`
	 */
	async logout(): Promise<void> {
		try {
			// the content type is required of every API POST, body or not
			await ui_fetch('/api/account/logout', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' }
			});
		} catch {
			// Best-effort — clear local state regardless
		}
		this.verified = false;
		this.account = null;
		this.actor = null;
		this.role_grants = [];
	}
}
