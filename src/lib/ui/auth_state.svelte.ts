/**
 * Reactive state for cookie-based authentication.
 *
 * For a page served as static HTML, which can't know the session when it renders. The app
 * calls `AuthState.check_session` once in the browser, and shows a neutral state until
 * `session_checked`. The session itself is an httpOnly cookie the page can't read, set by a
 * login, a bootstrap, or a signup.
 *
 * @example
 * ```svelte
 * <script lang="ts">
 * 	import {BROWSER} from 'esm-env';
 * 	import {AuthState, auth_state_context} from '@fuzdev/fuz_app/ui/auth_state.svelte.ts';
 *
 * 	const auth = new AuthState();
 * 	auth_state_context.set(auth);
 * 	if (BROWSER) void auth.check_session();
 * </script>
 *
 * {#if !auth.session_checked}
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
 * Why a login, signup, bootstrap, or password change failed, as data, worded by
 * `format_auth_error`: a `RequestError`, or one of the auth refusals, each a
 * kind of its own.
 */
export type AuthError =
	| RequestError
	/** A login's `401 invalid_credentials`. */
	| { kind: 'invalid_credentials' }
	/** A bootstrap's `401 invalid_token`: the token isn't the one on disk. */
	| { kind: 'invalid_bootstrap_token' }
	/**
	 * A bootstrap's `403 already_bootstrapped`: the bootstrap window is closed,
	 * such as because the server has its keeper or has no readable token file.
	 * Only a restart can reopen it.
	 */
	| { kind: 'already_bootstrapped' }
	/**
	 * A bootstrap's `404 token_file_missing`: the token file is missing or was
	 * refused when read, and the window closes until a restart.
	 */
	| { kind: 'token_file_missing' }
	/**
	 * A bootstrap's `500` when the token matched but its file couldn't be
	 * deleted, so nothing was created. The operator fixes the directory's
	 * permissions and retries, with a new token if the file is already gone.
	 */
	| { kind: 'token_file_undeletable' }
	/** A signup's `403 no_matching_invite`: no invite matches, or signup is closed. */
	| { kind: 'no_matching_invite' }
	/** A signup's `409 signup_conflict`. */
	| { kind: 'username_or_email_taken' }
	/**
	 * A password change's `401 invalid_credentials` with the session still live: the
	 * current password was wrong.
	 */
	| { kind: 'invalid_current_password' };

/**
 * An `AuthError` in the texts' language: its auth-only kinds here, the rest
 * as `format_request_error` words them.
 *
 * @param texts - usually what the accessor from `fuz_app_texts_context` returns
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
		case 'invalid_current_password':
			return texts.invalid_current_password();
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

const PASSWORD_CHANGE_REFUSALS: ReadonlyArray<AuthRefusal> = [
	{
		status: 401,
		code: 'invalid_credentials' satisfies typeof ERROR_INVALID_CREDENTIALS,
		error: { kind: 'invalid_current_password' }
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
 * What `recheck_session` learned:
 *
 * - `valid`: the session is live and still the tab's account's
 * - `changed`: the browser is signed in as another account
 * - `invalid`: a 401
 * - `unknown`: anything else, such as no answer, an abort, another status, no
 *   account to recheck, or an answer overtaken by a newer source that left
 *   another account or none. It doesn't say whether the tab's session ended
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
 * `recheck_session` apply it the same way:
 *
 * - `live`: a 2xx with a JSON object for a body
 * - `signed_out`: a 401. `bootstrap_available` is `null` when the body isn't
 *   JSON, and `false` when it has no flag
 * - `failed`: anything else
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

/** Svelte context for `AuthState`. `get()` throws when no component above has set it. */
export const auth_state_context = create_context<AuthState>();

/**
 * The browser session as this tab knows it. Its state is read-only from outside,
 * so its methods are the only writers, which the ordering of status reads
 * relies on. The values are typed `Readonly` and not frozen.
 */
export class AuthState {
	#verifying = $state.raw(false);
	/**
	 * The calls `verifying` covers, nested ones included. Not reactive, so an `$effect`
	 * that makes one doesn't depend on it.
	 */
	#calls_in_flight = 0;
	#verified = $state.raw(false);
	#verify_error: AuthError | null = $state.raw(null);
	#account: SessionAccount | null = $state.raw(null);
	#actor: ActorSummaryJson | null = $state.raw(null);
	#role_grants: Array<RoleGrantSummaryJson> = $state.raw([]);
	#needs_bootstrap = $state.raw(false);
	#session_checked = $state.raw(false);
	#password_changed = $state.raw(false);

	/**
	 * True while a `check_session`, `login`, `bootstrap`, `signup`, or
	 * `change_password` is in flight. A `recheck_session` or a `logout` leaves it
	 * alone. A gate in front of the auth forms must wait on `session_checked` instead,
	 * since unmounting a form mid-submit loses the error of a refusal.
	 */
	get verifying(): boolean {
		return this.#verifying;
	}

	/**
	 * Whether the tab is signed in, as the last applied status read, `logout`, or
	 * `change_password` left it. A successful `login`, `bootstrap`, or `signup` turns
	 * it false, over a tab already signed in too, and its own check then turns it true
	 * together with `account`.
	 */
	get verified(): boolean {
		return this.#verified;
	}

	/**
	 * Why the last `login`, `bootstrap`, `signup`, or `change_password` failed, as data
	 * (word it with `format_auth_error`); `null` once one starts or
	 * `clear_verify_error` runs. The auth forms share it, and each clears it when it
	 * mounts.
	 */
	get verify_error(): AuthError | null {
		return this.#verify_error;
	}

	/**
	 * The signed-in account, as the last applied status read named it; `null`
	 * whenever `verified` is false, so from a successful `login`, `bootstrap`, or
	 * `signup` until its own check applies.
	 */
	get account(): Readonly<SessionAccount> | null {
		return this.#account;
	}

	/**
	 * The account's acting actor, from the same read as `account`. It is `null` beside
	 * an account when the server resolves none.
	 */
	get actor(): Readonly<ActorSummaryJson> | null {
		return this.#actor;
	}

	/**
	 * The role grants of `actor` that were active when the status was read. Empty
	 * when `actor` is `null`.
	 */
	get role_grants(): ReadonlyArray<Readonly<RoleGrantSummaryJson>> {
		return this.#role_grants;
	}

	/**
	 * The live subset of `role_grants`, at every scope. Liveness is judged once
	 * for each status read, when this is first read after it, so a grant that
	 * expires while the page stays open reads as active until another read applies.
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

	/**
	 * Whether the server's bootstrap window is open, as the last 401 of a status
	 * read said. A signed-in read makes it false, and so does a successful `bootstrap`
	 * once its own check settles. Anything else leaves it, a `logout` included.
	 */
	get needs_bootstrap(): boolean {
		return this.#needs_bootstrap;
	}

	/**
	 * True once a `check_session` call has settled, whatever its outcome.
	 * Pages prerender without a session, so before the first check `verified`
	 * is false for everyone; a page waits on this to show a neutral state
	 * rather than flash the signed-out view at someone signed in. A gate in
	 * front of the auth forms must not also wait on `verifying`, which turns
	 * true mid-submit too: unmounting a form loses its typed input, and mounting
	 * it again clears the error the submit left.
	 */
	get session_checked(): boolean {
		return this.#session_checked;
	}

	/**
	 * True from a successful `change_password`, which signs the tab out, until the tab is
	 * signed in again or a `logout` succeeds. `LoginForm` shows it, so the person learns why
	 * they were logged out. A page load forgets it.
	 */
	get password_changed(): boolean {
		return this.#password_changed;
	}

	/**
	 * Clear `verify_error` — for an auth form that mounts, or whose input changed
	 * since the failure it shows.
	 */
	clear_verify_error(): void {
		this.#verify_error = null;
	}

	/**
	 * Order of the identity's sources: every status read takes the next
	 * number when it is sent, and every other write of the identity (a
	 * `login`/`bootstrap`/`signup`, a `logout` or a `change_password` clearing it) takes one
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
	 * may undo, and sign the tab out of the identity it supersedes: a sign-in's
	 * own check says whose the new cookie is, and a logout or a password change
	 * leaves no one.
	 */
	#stamp_identity_write(): void {
		this.#identity_written_by = ++this.#reads_sent;
		this.#verified = false;
		this.#password_changed = false;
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
	 * Whether `actor` holds an active global grant of `role` — reactive
	 * when read in a `$derived` or the template. A scoped grant doesn't count;
	 * see `global_roles`.
	 */
	has_global_role(role: string): boolean {
		return this.global_roles.has(role);
	}

	/**
	 * Read the session from `ACCOUNT_STATUS_PATH` and apply the answer, for page load.
	 * `login`, `bootstrap`, and `signup` run it themselves on a success, and
	 * `bootstrap` on a refusal for a closed window too.
	 *
	 * Any answer but a live session's, a failed request included, signs the tab
	 * out: `verified` goes false, and the account, actor, and role grants are
	 * cleared. `recheck_session` keeps the tab signed in when the server can't answer.
	 *
	 * An answer overtaken by a newer source — a read sent after it that has
	 * applied, a `login`, `bootstrap`, or `signup` that succeeded, a `logout` —
	 * is dropped, so a stale 200 can't restore an identity a newer recheck
	 * signed out, nor a stale 401 sign out a newer login.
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
	 * definitive answer — for when something hints the session ended (a socket
	 * closed as revoked, an `unauthenticated` error, reconnects that keep
	 * failing). With no account signed in it answers `unknown` without a request.
	 *
	 * Unlike `check_session`, which reads any failure as signed out, only a 401
	 * (`invalid`) signs the tab out, so a server restart signs no one out. The
	 * session cookie is the browser's, not the tab's, so a live session may be
	 * another account's: on `changed` the tab moves to that account, `verified`
	 * staying true. A `valid` answer refreshes the account, its actor, and its
	 * role grants. An `unknown` one changes nothing.
	 *
	 * An answer overtaken by a newer source is dropped, as `check_session`'s is.
	 * `SessionRecheck` says what it then returns.
	 *
	 * @param signal - aborts the request; an aborted recheck applies nothing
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
			this.#password_changed = false;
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
	 * Log in with username and password. A failure sets `verify_error`. A success
	 * runs `check_session` to fill `account`.
	 *
	 * @returns `true` once the server accepts the login, even when the `check_session` after it fails, which leaves `verified` false and `verify_error` `null`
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
	 * Bootstrap the first keeper account using a single-use token, and sign in as
	 * it. A failure sets `verify_error`. The rest is as `login` does it, the
	 * return value included.
	 *
	 * A refusal that says the window is closed (`already_bootstrapped`,
	 * `token_file_missing`) also runs `check_session`, so `needs_bootstrap` follows the
	 * server, and a browser that already holds the new keeper's session is signed in.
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
				this.#stamp_identity_write();
				await this.check_session();
				// after the read, or a gate would swap this form for the login form while it
				// is out
				this.#needs_bootstrap = false;
				return true;
			}

			const error = await to_auth_error(response, BOOTSTRAP_REFUSALS);
			if (error.kind === 'already_bootstrapped' || error.kind === 'token_file_missing') {
				// the window is closed, so read what the server offers instead
				await this.check_session();
			}
			// set after the read, whose answer can swap the bootstrap form for the
			// login form, which clears the error as it mounts and then says why
			this.#verify_error = error;
			return false;
		} catch (e) {
			this.#verify_error = to_request_error(e);
			return false;
		} finally {
			this.#end_call();
		}
	}

	/**
	 * Sign up, and sign in as the new account. It takes a matching invite,
	 * unless the server's `open_signup` setting is on. An invite that names an
	 * email matches only when that `email` is passed. A failure sets
	 * `verify_error`. The rest is as `login` does it, the return value included.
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
	 * Change the signed-in account's password. The server then ends every session of the
	 * account, this browser's included, and every API token, so a success signs the tab out
	 * and sets `password_changed`. A failure sets `verify_error`.
	 *
	 * A 401 also runs `recheck_session`, since the server answers a session that ended
	 * meanwhile as it does a wrong password. When it has ended, the tab is signed out and
	 * the error says to log in. Any other failure leaves the tab signed in, a dropped
	 * connection included, though the password may have changed by then.
	 *
	 * @returns `true` once the server has changed the password
	 */
	async change_password(current_password: string, new_password: string): Promise<boolean> {
		this.#begin_call();
		this.#verify_error = null;

		try {
			const response = await ui_fetch('/api/account/password', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ current_password, new_password })
			});

			if (response.ok) {
				this.#stamp_identity_write();
				this.#password_changed = true;
				return true;
			}

			let error = await to_auth_error(response, PASSWORD_CHANGE_REFUSALS);
			if (response.status === 401) {
				await this.recheck_session();
				// not by what the recheck returned: another one, such as a closed socket's, may
				// have signed the tab out before this answer landed
				if (!this.#verified) error = { kind: 'response', status: 401, code: null, message: null };
			}
			// set after the read, as `bootstrap` does: the login form that a gate then shows
			// clears the error as it mounts
			this.#verify_error = error;
			return false;
		} catch (e) {
			this.#verify_error = to_request_error(e);
			return false;
		} finally {
			this.#end_call();
		}
	}

	/**
	 * Log out: end the session on the server, and sign the tab out once it has
	 * ended. A 401 says there was none left to end, so it signs the tab out too.
	 *
	 * Any other answer, or none, changes nothing: the browser still holds the
	 * session cookie, so the tab is still signed in.
	 *
	 * @returns `true` once the tab is signed out, `false` when the logout failed
	 */
	async logout(): Promise<boolean> {
		let response: Response;
		try {
			// the content type is required of every API POST, body or not
			response = await ui_fetch('/api/account/logout', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' }
			});
		} catch {
			return false;
		}
		if (!response.ok && response.status !== 401) return false;
		this.#stamp_identity_write();
		return true;
	}
}

/** The default bound on one `create_session_recheck` recheck, in ms. */
export const SESSION_RECHECK_TIMEOUT_MS = 10_000;

export interface SessionRecheckOptions {
	/**
	 * Rechecks the session and applies a definitive answer, honoring `signal`
	 * (an aborted recheck applies nothing) — typically
	 * `(signal) => auth.recheck_session(signal)`. There is no hook for `changed` or
	 * `invalid`: the caller follows the state it applied (`verified`, `account`).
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
	 * `PERIODIC_INTERVAL_MS_MAX`.
	 *
	 * @default SESSION_RECHECK_TIMEOUT_MS
	 */
	readonly timeout_ms?: number;
}

/**
 * Create a session recheck that coalesces: calls made while one is in flight
 * share it, so a burst of hints that the session ended costs one request.
 *
 * @returns a function that rechecks the session and resolves when done. It never rejects: a throw from `recheck` or `on_valid` is logged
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
