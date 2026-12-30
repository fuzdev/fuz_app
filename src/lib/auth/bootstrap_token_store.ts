/**
 * Narrow filesystem seam for bootstrap token I/O.
 *
 * Bootstrap reads a one-shot token file at boot and on each attempt while the
 * window is open, and `bootstrap_account` burns it. The store holds exactly those
 * two operations, so tests can swap in an in-memory one without a general
 * filesystem abstraction.
 *
 * @module
 */

import type { FsSecureBurnDeps, FsSecureReadDeps } from '../runtime/deps.ts';
import type { BurnOutcome, SecureReadOptions } from '../runtime/secure_file.ts';

/**
 * Two-operation seam for the one-shot bootstrap token file.
 *
 * Implementations must not trim or normalize the bytes `read_token` returns —
 * the caller strips one trailing LF and compares the rest exactly.
 *
 * Twin of the Rust `BootstrapTokenStore` trait, which has no `path`: the Rust
 * `is_bootstrap_available` takes the path itself, while the TS one reads
 * through this store and names the file in its log lines from here.
 */
export interface BootstrapTokenStore {
	/** Where the token lives, named in operator log lines — never the token itself. */
	readonly path: string;
	/**
	 * Read the raw token bytes.
	 *
	 * @throws Error when the file is missing or refused. A missing one's `code` is
	 * `'ENOENT'`: on a bootstrapped server any other is warned about at boot
	 */
	read_token: () => Promise<Uint8Array>;
	/**
	 * Burn the token so it can never be presented again. Required, not
	 * best-effort: a throw rolls the bootstrap back. `'already_gone'` (nothing
	 * was there) counts as a burn.
	 *
	 * @throws Error when the token can't be durably removed
	 */
	burn_token: () => Promise<BurnOutcome>;
}

/**
 * The secure read's strictness for the bootstrap token: a link count of 1,
 * beside the default checks, so the burn's unlink leaves no other name the
 * token can still be read under. Twin of the Rust
 * `BOOTSTRAP_TOKEN_READ_OPTIONS`.
 */
const BOOTSTRAP_TOKEN_READ_OPTIONS: SecureReadOptions = Object.freeze({
	require_single_link: true
});

/**
 * The production `BootstrapTokenStore`: the runtime's hardened secret read, which
 * here also refuses a file with a second hard link
 * (`BOOTSTRAP_TOKEN_READ_OPTIONS`), and its durable burn. `runtime/secure_file.ts`
 * says what each refuses. Twin of the Rust `FileBootstrapTokenStore`.
 *
 * @param deps - the runtime's secure read and burn (`create_node_runtime()` satisfies both)
 * @param path - the bootstrap token file, `FUZ_BOOTSTRAP_TOKEN_PATH`
 */
export const create_file_bootstrap_token_store = (
	deps: FsSecureReadDeps & FsSecureBurnDeps,
	path: string
): BootstrapTokenStore => ({
	path,
	read_token: () => deps.read_secure_file(path, BOOTSTRAP_TOKEN_READ_OPTIONS),
	burn_token: () => deps.burn_secure_file(path)
});
