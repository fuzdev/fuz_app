/**
 * The key spaces of the per-account failure limiter
 * (`login_account_rate_limiter`), one prefix each, so no bucket can be
 * charged through another's key.
 *
 * - `login_account_rate_key` — a login whose submitted username or email
 *   resolved to an account: every failure against that account, whichever
 *   identifier named it, shares one bucket.
 * - `login_name_rate_key` — a login that resolved to no account, keyed by
 *   the submitted string. Without the prefixes a miss submitting an
 *   account's id as its username would charge that account's bucket.
 * - `password_change_rate_key` — `POST /password`'s wrong-`current_password`
 *   budget. Apart from login's, so failed logins against a username
 *   (anyone can make them) never block its owner's password change.
 *
 * The bucket a login fills is still a lockout: anyone who knows a username
 * can spend its budget and refuse the owner's logins until the window
 * passes (`docs/security.md` §Account lockout). Twin of the Rust
 * `fuz_auth::account_rate_keys`; the strings match byte for byte.
 *
 * @module
 */

/** The login failure key of a resolved account. */
export const login_account_rate_key = (account_id: string): string => `login_account:${account_id}`;

/** The login failure key of a submitted identifier that resolved to no account. */
export const login_name_rate_key = (submitted: string): string => `login_name:${submitted}`;

/** The `POST /password` failure key of an account. */
export const password_change_rate_key = (account_id: string): string =>
	`password_change:${account_id}`;
