/**
 * The schemas and route shapes of the account REST routes, without their handlers.
 *
 * Split from `auth/account_routes.ts`, whose handlers pull in the query layer, so a
 * cross-process test suite can build the routes' surface without it.
 *
 * @module
 */

import {
	array,
	integer,
	literal,
	min_value,
	nullable,
	number,
	object,
	pipe,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';

import { ActorSummaryJson, RoleGrantSummaryJson, SessionAccountJson } from './account_schema.ts';
import { UsernameCanonical, UsernameProvided } from '../primitive_schemas.ts';
import { Password, PasswordProvided } from './password.ts';
import { define_route_shape } from '../http/route_spec.ts';
import {
	REST_AUTHENTICATION_REQUIRED_BOOTSTRAP,
	REST_INVALID_CREDENTIALS,
	REST_INVALID_QUERY_PARAMS
} from '../http/error_schemas.ts';

/**
 * Input for `GET /status`, which takes no body. An optional `?acting=<uuid>` query picks the
 * actor of an account with several. A signed-in caller whose query string doesn't decode
 * gets a 400.
 */
export const AccountStatusInput = literal(null);
export type AccountStatusInput = Infer<typeof AccountStatusInput>;

/**
 * Output for `GET /status`. `actor` is `null`, and `role_grants` empty, when no actor
 * resolves, such as when the account has several and the query names none, or when `acting`
 * is malformed or isn't one of the account's active actors.
 */
export const AccountStatusOutput = object({
	account: SessionAccountJson,
	actor: nullable(ActorSummaryJson),
	role_grants: array(RoleGrantSummaryJson)
});
export type AccountStatusOutput = Infer<typeof AccountStatusOutput>;

/** Input for `POST /login`. `username` takes a username or an email. */
export const LoginInput = object({
	username: UsernameProvided,
	password: PasswordProvided
});
export type LoginInput = Infer<typeof LoginInput>;

/** Output for `POST /login`. The response also sets the session cookie. */
export const LoginOutput = object({
	ok: literal(true)
});
export type LoginOutput = Infer<typeof LoginOutput>;

export const LogoutInput = literal(null);
export type LogoutInput = Infer<typeof LogoutInput>;

/** Output for `POST /logout`. `username` is the caller's, as the account row holds it. The response also clears the session cookie. */
export const LogoutOutput = object({
	ok: literal(true),
	username: UsernameCanonical
});
export type LogoutOutput = Infer<typeof LogoutOutput>;

/**
 * Input for `POST /password`. Only `new_password` is held to the password policy, so a
 * current one that predates it is still accepted.
 */
export const PasswordChangeInput = object({
	current_password: PasswordProvided,
	new_password: Password
});
export type PasswordChangeInput = Infer<typeof PasswordChangeInput>;

/**
 * Output for `POST /password`, with what the change revoked: every session, the caller's own
 * included, and every API token. The response also clears the session cookie.
 */
export const PasswordChangeOutput = object({
	ok: literal(true),
	sessions_revoked: pipe(number, integer, min_value(0)),
	tokens_revoked: pipe(number, integer, min_value(0))
});
export type PasswordChangeOutput = Infer<typeof PasswordChangeOutput>;

/** Default maximum sessions per account. Retune it with the Rust `DEFAULT_MAX_SESSIONS` (`fuz_auth/src/session_queries.rs`). */
export const DEFAULT_MAX_SESSIONS = 5;

/** Default maximum API tokens per account. Retune it with the Rust `DEFAULT_MAX_TOKENS` (`fuz_auth/src/account_action_specs.rs`). */
export const DEFAULT_MAX_TOKENS = 10;

/**
 * The `GET /status` route minus its handler, which `create_account_status_route_spec`
 * attaches. `create_account_route_specs` includes that route, so don't mount both. The path
 * is relative, for `prefix_route_specs('/api/account', …)`.
 */
export const account_status_route_shape = define_route_shape({
	method: 'GET',
	path: '/status',
	auth: { account: 'none', actor: 'none' },
	// no gate — the handler answers an anonymous caller with its own 401 — but
	// it reads the account the auth middleware resolved
	reads_credential: true,
	description: 'Current account info (unauthenticated: 401 with bootstrap status)',
	input: AccountStatusInput,
	output: AccountStatusOutput,
	// the query is read after the anonymous 401, decoded strictly
	errors: [REST_AUTHENTICATION_REQUIRED_BOOTSTRAP, REST_INVALID_QUERY_PARAMS],
	// the answer is the caller's own account, so no browser or proxy cache may keep it
	response_headers: { 'Cache-Control': 'no-store' }
});

export interface AccountRouteShapeOptions {
	/** Whether a per-account login limiter is wired: declares `/password`'s `rate_limit` as `'both'`, not `'ip'`. */
	login_account_rate_limited: boolean;
}

/**
 * The `/login`, `/logout`, and `/password` routes minus their handlers, in that order.
 * `create_account_route_specs` attaches the live handlers (`attach_route_handler`). A
 * cross-process surface builder attaches stubs (`stub_route_spec`).
 */
export const create_account_route_shapes = (options: AccountRouteShapeOptions) =>
	[
		define_route_shape({
			method: 'POST',
			path: '/login',
			auth: { account: 'none', actor: 'none' },
			mints_credential: true,
			description: 'Exchange credentials for session',
			input: LoginInput,
			output: LoginOutput,
			rate_limit: 'both',
			// The handler opens its own transaction around just the session writes,
			// so a reservation waiting for a slot, and the Argon2 verify, hold no
			// database connection.
			transaction: false,
			errors: [REST_INVALID_CREDENTIALS]
		}),
		define_route_shape({
			method: 'POST',
			path: '/logout',
			// `credential_types: ['session']` — see `docs/security.md` §Credential-channel gating.
			// Logout is a session-bound operation; a bearer / daemon token holds no session
			// to end, so the dispatcher rejects it (403 `credential_type_required`) rather than
			// returning a misleading 200 + a phantom `logout` audit row for a no-op.
			auth: { account: 'required', actor: 'none', credential_types: ['session'] },
			description: 'Revoke current session and clear cookie',
			input: LogoutInput,
			output: LogoutOutput
		}),
		define_route_shape({
			method: 'POST',
			path: '/password',
			// `credential_types: ['session']` — see `docs/security.md` §Credential-channel gating.
			auth: { account: 'required', actor: 'none', credential_types: ['session'] },
			description: 'Change password (revokes all sessions and API tokens)',
			input: PasswordChangeInput,
			output: PasswordChangeOutput,
			rate_limit: options.login_account_rate_limited ? 'both' : 'ip',
			// The handler opens its own transaction around just the password update
			// and the revocations, so a reservation waiting for a slot, and the
			// Argon2 verify and hash, hold no database connection.
			transaction: false,
			// a wrong current password answers `invalid_credentials`, as login does
			errors: [REST_INVALID_CREDENTIALS]
		})
	] as const;
