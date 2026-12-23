import './assert_dev_env.ts';

/**
 * The credential constants the in-process and cross-process fixtures share.
 *
 * Keep this module free of `hono`, an optional peer: a cross-process suite
 * over a Rust backend imports it without having `hono` installed.
 *
 * @module
 */

/** The password a test fixture's accounts are created and logged in with, unless given another. */
export const DEFAULT_TEST_PASSWORD = 'test-password-123';
