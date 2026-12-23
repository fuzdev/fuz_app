/**
 * Daemon token primitives — schema and validation.
 *
 * Pure auth operations with no I/O or state management.
 * The middleware lives in `auth/daemon_token_middleware.ts`; the test-only
 * producer that generates the token and writes its file in
 * `testing/daemon_token_file.ts`.
 *
 * @module
 */

import { timingSafeEqual } from 'node:crypto';
import { message, pipe, regex, string, type Infer } from '@fuzdev/fuz_schema/schema.ts';

/** Regex for a daemon token: exactly 43 base64url characters (256 bits). */
export const DAEMON_TOKEN_REGEX = /^[A-Za-z0-9_-]{43}$/;

/**
 * Whether `raw` has the shape of a daemon token — the daemon leg's precheck,
 * ahead of the constant-time compare, so an off-form value is discarded
 * without one. A `true` says nothing about whether the token is the current
 * one. Twin of the Rust spine's `is_daemon_token_shaped`.
 *
 * @param raw - the value of an `X-Daemon-Token` line
 */
export const is_daemon_token_shaped = (raw: string): boolean => DAEMON_TOKEN_REGEX.test(raw);

/** Daemon token format, a `@fuzdev/fuz_schema` schema over `DAEMON_TOKEN_REGEX`. */
export const DaemonToken = pipe(
	string,
	message(regex(DAEMON_TOKEN_REGEX), 'Invalid daemon token format')
);
export type DaemonToken = Infer<typeof DaemonToken>;

/** The `X-Daemon-Token` header name. */
export const DAEMON_TOKEN_HEADER = 'X-Daemon-Token';

/**
 * The daemon token and the keeper account it authenticates as.
 *
 * Mutable runtime state rather than a capability in `AppDeps`:
 * `keeper_account_id` can be set after startup.
 */
export interface DaemonTokenState {
	/** The one valid token, static for the process's life. */
	current_token: string;
	/**
	 * The keeper's account id. While it is `null`, the token authenticates
	 * nothing.
	 *
	 * `create_app_server` resolves a `null` one at assembly
	 * (`resolve_keeper_account_id`). It stays `null` when no keeper is found or
	 * the read fails. The bootstrap route sets it once its account commits. No
	 * request re-reads it, so a keeper that another process bootstraps later is
	 * seen only after a restart.
	 */
	keeper_account_id: string | null;
}

/**
 * Whether `provided` is `state.current_token`, by a timing-safe compare.
 *
 * It doesn't check `state.keeper_account_id`, and a token with no keeper
 * authenticates nothing.
 */
export const validate_daemon_token = (provided: string, state: DaemonTokenState): boolean => {
	const provided_buf = Buffer.from(provided);
	const current_buf = Buffer.from(state.current_token);
	return provided_buf.length === current_buf.length && timingSafeEqual(provided_buf, current_buf);
};
