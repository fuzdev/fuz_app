/**
 * The key spaces of the per-account failure limiter (`login_account_rate_limiter`), one
 * prefix each, so no bucket can be charged through another's key.
 *
 * Twin of the Rust `fuz_auth::account_rate_keys`: the strings match byte for byte.
 *
 * @module
 */

/**
 * The failure key of a login whose submitted username or email resolved to an account, so
 * both identifiers share one bucket.
 *
 * The bucket is still a lockout: anyone who knows a username can spend it and refuse the
 * owner's logins until the window passes (`docs/security.md` §Account lockout).
 */
export const login_account_rate_key = (account_id: string): string => `login_account:${account_id}`;

/**
 * The failure key of a login that resolved to no account, by the submitted string. Its
 * prefix keeps a miss that submits an account's id from charging that account's bucket.
 */
export const login_name_rate_key = (submitted: string): string => `login_name:${submitted}`;

/**
 * The key of an account's failed `POST /password` changes. Apart from login's, so failed
 * logins to the account, which anyone can make, don't spend its owner's budget here.
 */
export const password_change_rate_key = (account_id: string): string =>
	`password_change:${account_id}`;
