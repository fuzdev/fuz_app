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
	type ActorSummaryJson,
	is_role_grant_active,
	type RoleGrantSummaryJson,
	type SessionAccount
} from '../auth/account_schema.ts';
import { ROLE_ADMIN } from '../auth/role_schema.ts';

/**
 * Why a login, signup, or bootstrap failed, as data: the form words it in the
 * reader's language through `format_auth_error`.
 */
export type AuthError =
	/** A `429`, with its `retry_after` in seconds when it carried one. */
	| { kind: 'rate_limited'; retry_after: number | null }
	/** A login's `401`. */
	| { kind: 'invalid_credentials' }
	/** A signup's `403`: no invite matches. */
	| { kind: 'no_matching_invite' }
	/** A signup's `409`. */
	| { kind: 'username_or_email_taken' }
	/**
	 * Any other failed response: its body's `error` code, which the wording may
	 * show, and its `message`, server prose in the server's language, kept on
	 * the error for the app to log rather than shown.
	 */
	| { kind: 'response'; status: number; code: string | null; message: string | null }
	/** The request never got an answer; `message` is the cause's, kept for the app to log. */
	| { kind: 'connection'; message: string | null };

/**
 * A `429`'s error from its body.
 *
 * @param response - the `429`
 */
const to_rate_limited_error = async (response: Response): Promise<AuthError> => {
	let retry_after: number | null = null;
	try {
		const data: unknown = await response.json();
		const value = (data as { retry_after?: unknown } | null)?.retry_after;
		if (typeof value === 'number' && value > 0) retry_after = value;
	} catch {
		// no readable body: the wait is unknown
	}
	return { kind: 'rate_limited', retry_after };
};

/** A failed response's error, with its body's `error` code and `message` when it has them. */
const to_response_error = async (response: Response): Promise<AuthError> => {
	let code: string | null = null;
	let message: string | null = null;
	try {
		const data: unknown = await response.json();
		if (data !== null && typeof data === 'object') {
			const body = data as { error?: unknown; message?: unknown };
			if (typeof body.error === 'string' && body.error) code = body.error;
			if (typeof body.message === 'string' && body.message) message = body.message;
		}
	} catch {
		// no readable body: the status is all there is
	}
	return { kind: 'response', status: response.status, code, message };
};

const to_connection_error = (e: unknown): AuthError => ({
	kind: 'connection',
	message: e instanceof Error ? e.message : null
});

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

			if (response.status === 429) {
				this.verify_error = await to_rate_limited_error(response);
			} else if (response.status === 401) {
				this.verify_error = { kind: 'invalid_credentials' };
			} else {
				this.verify_error = await to_response_error(response);
			}
			return false;
		} catch (e) {
			this.verify_error = to_connection_error(e);
			return false;
		} finally {
			this.verifying = false;
		}
	}

	/**
	 * Bootstrap the first keeper account using a single-use token.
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

			this.verify_error = await to_response_error(response);
			return false;
		} catch (e) {
			this.verify_error = to_connection_error(e);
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

			if (response.status === 429) {
				this.verify_error = await to_rate_limited_error(response);
			} else if (response.status === 403) {
				this.verify_error = { kind: 'no_matching_invite' };
			} else if (response.status === 409) {
				this.verify_error = { kind: 'username_or_email_taken' };
			} else {
				this.verify_error = await to_response_error(response);
			}
			return false;
		} catch (e) {
			this.verify_error = to_connection_error(e);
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
