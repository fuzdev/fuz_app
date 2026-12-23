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
import type { FuzAppTexts } from './fuz_app_texts.ts';
import {
	type ActorSummaryJson,
	is_role_grant_active,
	type RoleGrantSummaryJson,
	type SessionAccount
} from '../auth/account_schema.ts';
import { ROLE_ADMIN } from '../auth/role_schema.ts';
import { PERIODIC_INTERVAL_MS_MAX } from '../periodic.ts';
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
 * An `AuthError` in the texts' language: its auth-only kinds here, the rest
 * as `format_request_error` words them.
 *
 * @param error - what failed
 * @param texts - the wording, usually `fuz_app_texts_context`'s
 */
export const format_auth_error = (error: AuthError, texts: FuzAppTexts): string => {
	switch (error.kind) {
		case 'invalid_credentials':
			return texts.invalid_credentials();
		case 'invalid_bootstrap_token':
			return texts.invalid_bootstrap_token();
		case 'already_bootstrapped':
			return texts.already_bootstrapped();
		case 'token_file_missing':
			return texts.token_file_missing();
		case 'token_file_undeletable':
			return texts.token_file_undeletable();
		case 'no_matching_invite':
			return texts.no_matching_invite();
		case 'username_or_email_taken':
			return texts.username_or_email_taken();
		default:
			return format_request_error(error, texts);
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

/** The account status route `check_session` and `recheck_session` read: 200 with a live session, 401 without. */
export const ACCOUNT_STATUS_PATH = '/api/account/status';

/**
 * What `recheck_session` learned: `valid` (200, naming the tab's account, or
 * an answer overtaken by a newer read that re-verified that account),
 * `changed` (200, naming another account: the browser is signed in as
 * someone else now), `invalid` (401), or `unknown` (a network failure, an
 * abort, any other status, a body naming no account, no account to recheck,
 * or an answer overtaken by a newer read, a logout, or a login, bootstrap,
 * or signup that left another account or no one — none of which says the
 * tab's session ended).
 */
export type SessionRecheck = 'valid' | 'changed' | 'invalid' | 'unknown';

/** The status route's 200 body, as `AuthState` reads it. */
interface AccountStatusBody {
	readonly account?: SessionAccount | null;
	readonly actor?: ActorSummaryJson | null;
	readonly role_grants?: Array<RoleGrantSummaryJson> | null;
}

/**
 * What one status response says, read once so `check_session` and
 * `recheck_session` apply it the same way: a live session's body (`live`), a
 * 401 with the bootstrap flag when its body carried one as JSON
 * (`signed_out`, `bootstrap_available` `null` when unread), or anything else
 * (`failed`: another status, or a 200 whose body isn't a JSON object).
 */
type AccountStatus =
	| { readonly kind: 'live'; readonly body: AccountStatusBody }
	| { readonly kind: 'signed_out'; readonly bootstrap_available: boolean | null }
	| { readonly kind: 'failed' };

const read_account_status = async (response: Response): Promise<AccountStatus> => {
	if (response.status === 401) {
		let bootstrap_available: boolean | null = null;
		try {
			const data = await response.json();
			bootstrap_available = data?.bootstrap_available ?? false;
		} catch {
			// non-JSON error response
		}
		return { kind: 'signed_out', bootstrap_available };
	}
	if (!response.ok) return { kind: 'failed' };
	try {
		const body: unknown = await response.json();
		if (typeof body !== 'object' || body === null || Array.isArray(body)) return { kind: 'failed' };
		return { kind: 'live', body };
	} catch {
		return { kind: 'failed' };
	}
};

/**
 * Svelte context for `AuthState`.
 * Use `auth_state_context.set(state)` in the provider and `auth_state_context.get()` to access.
 */
export const auth_state_context = create_context<AuthState>();

/**
 * The browser session as this tab knows it. Its state is read-only from
 * outside at the type level: getters with no setters, `account`, `actor`, and
 * the grant lists typed `Readonly`, so the methods are its only writers and
 * what `recheck_session`'s send order assumes — a non-null `account` was
 * written by an applied status read, and `verified` and the identity move
 * only through the class's own writes — holds whatever a consumer or subclass
 * writes. The values are not frozen at runtime: a cast past the types can
 * still mutate them, and nothing here guards against one.
 */
export class AuthState {
	#verifying = $state.raw(false);
	/** The calls `verifying` covers, nested ones included. Not reactive, so an `$effect` can make one. */
	#calls_in_flight = 0;
	#verified = $state.raw(false);
	#verify_error: AuthError | null = $state.raw(null);
	#account: SessionAccount | null = $state.raw(null);
	#actor: ActorSummaryJson | null = $state.raw(null);
	#role_grants: Array<RoleGrantSummaryJson> = $state.raw([]);
	#needs_bootstrap = $state.raw(false);
	#session_checked = $state.raw(false);

	/**
	 * True while a `check_session`, `login`, `bootstrap`, or `signup` is in
	 * flight (a `recheck_session` leaves it alone).
	 */
	get verifying(): boolean {
		return this.#verifying;
	}

	/**
	 * True when the last write of the session found it live: an applied status
	 * read that answered 200, or a `login`, `bootstrap`, or `signup` that
	 * succeeded (whose own check then fills `account`).
	 */
	get verified(): boolean {
		return this.#verified;
	}

	/**
	 * Why the last `login`, `bootstrap`, or `signup` failed, as data (word it
	 * with `format_auth_error`); `null` once one starts or `clear_verify_error`
	 * runs.
	 */
	get verify_error(): AuthError | null {
		return this.#verify_error;
	}

	/**
	 * The signed-in account, as the last applied status read named it; `null`
	 * signed out, and from a successful `login`, `bootstrap`, or `signup`
	 * until its own check lands.
	 */
	get account(): Readonly<SessionAccount> | null {
		return this.#account;
	}

	/** The account's acting actor, from the same read as `account`. */
	get actor(): Readonly<ActorSummaryJson> | null {
		return this.#actor;
	}

	/** The account's role grants, from the same read as `account`. */
	get role_grants(): ReadonlyArray<Readonly<RoleGrantSummaryJson>> {
		return this.#role_grants;
	}

	/**
	 * The live subset of `role_grants`, at every scope. Liveness is judged when
	 * `role_grants` is assigned, so a grant that expires while the page stays
	 * open reads as active until the next `check_session`.
	 */
	readonly active_role_grants: ReadonlyArray<Readonly<RoleGrantSummaryJson>> = $derived(
		this.#role_grants.filter((p) => is_role_grant_active(p))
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

	/** True when bootstrap is available (no accounts exist yet), as the last 401 read said. */
	get needs_bootstrap(): boolean {
		return this.#needs_bootstrap;
	}

	/**
	 * True once a `check_session` call has settled, whatever its outcome.
	 * Pages prerender without a session, so before the first check `verified`
	 * is false for everyone; a page waits on this to show a neutral state
	 * rather than flash the signed-out view at someone signed in. A gate in
	 * front of the auth forms must not also wait on `verifying`, which turns
	 * true mid-submit too: unmounting a form loses its typed input.
	 */
	get session_checked(): boolean {
		return this.#session_checked;
	}

	/**
	 * Clear `verify_error` — for an auth form whose input changed since the
	 * failure it shows.
	 *
	 * @mutates `this`
	 */
	clear_verify_error(): void {
		this.#verify_error = null;
	}

	/**
	 * Order of the identity's sources: every status read takes the next
	 * number when it is sent, and every other write of the identity (a
	 * `login`/`bootstrap`/`signup` setting `verified`, a `logout`) takes one
	 * when it lands, recorded in `#identity_written_by`. A read applies only
	 * when nothing numbered after it has written, so the newest source wins
	 * whatever order the answers land in. Every write but an applied read
	 * leaves `account` null, so an overtaken recheck tells a newer read of
	 * its own account from anything else by `account` alone.
	 */
	#reads_sent = 0;
	#identity_written_by = 0;

	/**
	 * Record a write of the identity, not a read, that no read sent before it
	 * may undo, and clear the identity it supersedes: a sign-in's own check
	 * says whose the new cookie is, and a logout leaves no one.
	 */
	#stamp_identity_write(): void {
		this.#identity_written_by = ++this.#reads_sent;
		this.#clear_identity();
	}

	#begin_call(): void {
		// throws inside a `$derived`, so it goes before the count
		this.#verifying = true;
		this.#calls_in_flight++;
	}

	#end_call(): void {
		this.#calls_in_flight--;
		this.#verifying = this.#calls_in_flight > 0;
	}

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
	 * Called on init, and after a login, bootstrap, or signup to fill in its account.
	 *
	 * A check that settles unverified (a 401, another status, a failed
	 * request) clears the account, actor, and role grants, as `logout` does,
	 * so once a check settles unverified, `account` is null.
	 *
	 * An answer overtaken by a newer source — a read sent after it that has
	 * applied, a `login`, `bootstrap`, or `signup` that succeeded, a `logout` —
	 * is dropped, so a stale 200 can't restore an identity a newer recheck
	 * signed out, nor a stale 401 sign out a newer login. Every check sets
	 * `session_checked` once it settles, a dropped one too: the state it would
	 * have written was settled by the newer source.
	 *
	 * @mutates `this`
	 */
	async check_session(): Promise<void> {
		this.#begin_call();
		const seq = ++this.#reads_sent;
		let status: AccountStatus;
		try {
			status = await read_account_status(await ui_fetch(ACCOUNT_STATUS_PATH));
		} catch {
			status = { kind: 'failed' };
		}
		try {
			if (seq > this.#identity_written_by) this.#apply_status(status, seq);
		} finally {
			this.#end_call();
			this.#session_checked = true;
		}
	}

	/**
	 * Recheck that the session is live and still the tab's own, and apply a
	 * definitive answer in the same tick it is read, with no second request —
	 * for when something hints the session ended (a socket closed as revoked,
	 * an `unauthenticated` error, reconnects that keep failing). Unlike
	 * `check_session`, which reads any failure as signed out, only a 401 signs
	 * the tab out, so a server restart signs no one out. The session cookie is
	 * the browser's, not the tab's, so a live session may be another
	 * account's: the tab then moves to that account, `verified` staying true,
	 * as `check_session` would leave it. A `valid` answer refreshes the
	 * account's actor and role grants; an `unknown` one changes nothing.
	 *
	 * With no account signed in there is no session to recheck: it answers
	 * `unknown` without a request (signing in is `check_session`'s). An answer
	 * read after `signal` aborts is discarded as `unknown`. So is one
	 * overtaken by a read sent after it, or by a logout, login, bootstrap, or
	 * signup: whatever overtook it is newer, and a late answer must not undo
	 * it — though when the newest write was a read that re-verified the same
	 * account, it answers `valid`, applying nothing. A login, bootstrap, or
	 * signup whose own check hasn't landed leaves it `unknown`, since the
	 * sign-in cleared the account until that check says whose the new cookie
	 * is.
	 *
	 * @param signal - aborts the request; an aborted recheck applies nothing
	 * @returns what the recheck learned
	 * @mutates `this` - on `invalid`, signs the tab out as a 401 to `check_session` does (`verified`, the identity, `needs_bootstrap`); on `valid` and `changed`, sets `account`, `actor`, and `role_grants` to the session's
	 */
	async recheck_session(signal?: AbortSignal): Promise<SessionRecheck> {
		const account = this.#account;
		if (account === null) return 'unknown';
		const account_id = account.id;
		const seq = ++this.#reads_sent;
		let status: AccountStatus;
		try {
			status = await read_account_status(await ui_fetch(ACCOUNT_STATUS_PATH, { signal }));
		} catch {
			return 'unknown';
		}
		if (signal?.aborted) return 'unknown';
		if (this.#identity_written_by > seq) {
			return this.#account?.id === account_id ? 'valid' : 'unknown';
		}
		switch (status.kind) {
			case 'signed_out':
				this.#apply_status(status, seq);
				return 'invalid';
			case 'live': {
				const live_id = status.body.account?.id;
				if (typeof live_id !== 'string') return 'unknown';
				this.#apply_status(status, seq);
				return live_id === account_id ? 'valid' : 'changed';
			}
			case 'failed':
				return 'unknown';
		}
	}

	/**
	 * Apply what the status route said — the one writer of a check's outcome,
	 * shared by `check_session` and `recheck_session` so the two can't drift.
	 * A live session sets the identity; anything else settles unverified and
	 * clears it.
	 *
	 * @param seq - the read's send order, recorded so no read sent before it applies after
	 */
	#apply_status(status: AccountStatus, seq: number): void {
		this.#identity_written_by = seq;
		if (status.kind === 'live') {
			this.#verified = true;
			this.#account = status.body.account ?? null;
			this.#actor = status.body.actor ?? null;
			this.#role_grants = status.body.role_grants ?? [];
			this.#needs_bootstrap = false;
			return;
		}
		this.#verified = false;
		if (status.kind === 'signed_out' && status.bootstrap_available !== null) {
			this.#needs_bootstrap = status.bootstrap_available;
		}
		this.#clear_identity();
	}

	/** Forget whoever was signed in. */
	#clear_identity(): void {
		this.#account = null;
		this.#actor = null;
		this.#role_grants = [];
	}

	/**
	 * Log in with username and password. Sets `verify_error` to an `AuthError`
	 * on a 401, 429, or other failure. On success sets `verified` and clears
	 * `account`, `actor`, and `role_grants` — the tab never shows the previous
	 * identity against the new cookie — then fills them via `check_session`.
	 *
	 * @returns `true` if login succeeded, `false` otherwise
	 * @mutates `this`
	 */
	async login(username: string, password: string): Promise<boolean> {
		this.#begin_call();
		this.#verify_error = null;

		try {
			const response = await ui_fetch('/api/account/login', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ username, password })
			});

			if (response.ok) {
				this.#verified = true;
				this.#stamp_identity_write();
				// Fetch account info
				await this.check_session();
				return true;
			}

			this.#verify_error = await to_auth_error(response, LOGIN_REFUSALS);
			return false;
		} catch (e) {
			this.#verify_error = to_request_error(e);
			return false;
		} finally {
			this.#end_call();
		}
	}

	/**
	 * Bootstrap the first keeper account using a single-use token. Sets
	 * `verify_error` to the route's refusal as its own kind
	 * (`invalid_bootstrap_token`, `already_bootstrapped`, `token_file_missing`,
	 * `token_file_undeletable`), else a `RequestError`. On success sets
	 * `verified` and clears the identity until `check_session` fills it, as
	 * `login` does.
	 *
	 * @returns `true` if bootstrap succeeded, `false` otherwise
	 * @mutates `this`
	 */
	async bootstrap(token: string, username: string, password: string): Promise<boolean> {
		this.#begin_call();
		this.#verify_error = null;

		try {
			const response = await ui_fetch('/api/account/bootstrap', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ token, username, password })
			});

			if (response.ok) {
				this.#verified = true;
				this.#stamp_identity_write();
				this.#needs_bootstrap = false;
				await this.check_session();
				return true;
			}

			this.#verify_error = await to_auth_error(response, BOOTSTRAP_REFUSALS);
			return false;
		} catch (e) {
			this.#verify_error = to_request_error(e);
			return false;
		} finally {
			this.#end_call();
		}
	}

	/**
	 * Sign up via invite (or open signup, when `app_settings.open_signup`
	 * is true server-side). Sets `verify_error` to an `AuthError` on a 403, 409,
	 * 429, or other failure. On success sets `verified` and clears the identity
	 * until `check_session` fills it, as `login` does.
	 *
	 * @returns `true` if signup succeeded, `false` otherwise
	 * @mutates `this`
	 */
	async signup(username: string, password: string, email?: string): Promise<boolean> {
		this.#begin_call();
		this.#verify_error = null;

		try {
			const body: Record<string, string> = { username, password };
			if (email) body.email = email;

			const response = await ui_fetch('/api/account/signup', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body)
			});

			if (response.ok) {
				this.#verified = true;
				this.#stamp_identity_write();
				await this.check_session();
				return true;
			}

			this.#verify_error = await to_auth_error(response, SIGNUP_REFUSALS);
			return false;
		} catch (e) {
			this.#verify_error = to_request_error(e);
			return false;
		} finally {
			this.#end_call();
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
		this.#verified = false;
		this.#stamp_identity_write();
	}
}

/** The default bound on one `create_session_recheck` recheck, in ms. */
export const SESSION_RECHECK_TIMEOUT_MS = 10_000;

/** Options for `create_session_recheck`. */
export interface SessionRecheckOptions {
	/**
	 * Rechecks the session and applies a definitive answer, honoring `signal`
	 * (an aborted recheck applies nothing) — typically
	 * `(signal) => auth.recheck_session(signal)`. A definitive answer
	 * (`valid`, `changed`, `invalid`) has been applied by the time it resolves
	 * — by the recheck, or by the newer read that overtook it — so a caller
	 * follows the state (`verified`, `account`) rather than a hook.
	 */
	readonly recheck: (signal: AbortSignal) => Promise<SessionRecheck>;
	/**
	 * Called once the recheck finds the session still this tab's (`valid`) —
	 * to reopen a socket the server closed as revoked, say: some revocations
	 * close every socket of an account while its sessions stay live. It must
	 * settle: the recheck stays in flight, and every later call shares it,
	 * until it does, and `timeout_ms` bounds the recheck, not this handler.
	 */
	readonly on_valid?: () => void | Promise<void>;
	/**
	 * Bounds the recheck: one still unanswered then is aborted and reads
	 * `unknown`, so a hung request can't hold every later recheck, and its
	 * answer, should it land after, is discarded. Capped at
	 * `PERIODIC_INTERVAL_MS_MAX`. Default `SESSION_RECHECK_TIMEOUT_MS`.
	 */
	readonly timeout_ms?: number;
}

/**
 * Create a coalescing session recheck, for when something hints the session
 * may have ended — a socket closed as revoked, an `unauthenticated` error,
 * reconnects that keep failing. Calls made while a recheck is in flight share
 * it, so a burst of hints costs one request. Only `valid` calls anything
 * (`on_valid`); an `unknown` (an unreachable server, a timeout) changes
 * nothing.
 *
 * @param options - the recheck, what to do when the session is still valid, and the recheck's bound
 * @returns a function that rechecks the session and resolves when done (never rejects)
 */
export const create_session_recheck = (options: SessionRecheckOptions): (() => Promise<void>) => {
	const { recheck, on_valid, timeout_ms = SESSION_RECHECK_TIMEOUT_MS } = options;
	const bound_ms = Math.min(timeout_ms, PERIODIC_INTERVAL_MS_MAX);
	let in_flight: Promise<void> | null = null;
	const run = async (): Promise<void> => {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), bound_ms);
		try {
			const result = await Promise.race([
				recheck(controller.signal),
				new Promise<SessionRecheck>((resolve) => {
					controller.signal.addEventListener('abort', () => resolve('unknown'), { once: true });
				})
			]);
			if (result === 'valid') await on_valid?.();
		} catch (error) {
			console.error('[session_recheck] recheck failed:', error);
		} finally {
			clearTimeout(timer);
		}
	};
	return () =>
		(in_flight ??= run().finally(() => {
			in_flight = null;
		}));
};
