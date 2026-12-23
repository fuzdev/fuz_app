import '../assert_dev_env.ts';

/**
 * Default secrets for cross-process test backends. They are public literals,
 * so never give one to a production server.
 *
 * @module
 */

/**
 * The bootstrap token. The harness writes it to the backend's `token_path`
 * before spawn, which the binary reads at `FUZ_BOOTSTRAP_TOKEN_PATH`, and POSTs
 * it to `/api/account/bootstrap` to mint the keeper account. A replacement needs
 * at least `BOOTSTRAP_TOKEN_MIN_BYTES` (32) bytes.
 */
export const default_test_bootstrap_token = 'test_bootstrap_token_for_cross_be';

/** The keeper username the bootstrap POST sends, and the one `_testing_reset` reseeds. */
export const default_test_keeper_username = 'keeper';

/**
 * The keeper password the bootstrap POST sends. `_testing_reset` reseeds the
 * keeper with `DEFAULT_TEST_PASSWORD`, so after a reset this one no longer logs
 * in.
 */
export const default_test_keeper_password = 'password_test_keeper';

/**
 * The `SECRET_FUZ_COOKIE_KEYS` value a test binary builds its `Keyring` from:
 * one key. A replacement needs at least 32 characters.
 */
export const default_test_cookie_keys =
	'dev_only_cookie_keys_for_cross_backend_tests_not_for_prod_use_xx';
