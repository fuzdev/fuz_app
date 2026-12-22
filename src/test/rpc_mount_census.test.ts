/**
 * Source census: a test file that builds the test app (`create_test_app`)
 * mounts its actions through `rpc_endpoints`, never with a `create_rpc_endpoint`
 * of its own, unless it is listed here with its reason. The server mounts them
 * with the role-snapshot refusal recorder and its limiters; a hand mount has
 * what the test passed, so it can pass where production fails.
 *
 * It reads each file alone, so it misses an endpoint built in a helper module
 * that doesn't import the test app.
 *
 * @module
 */

import { test, assert } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));

/** Files that mount by hand, each with its reason. */
const ALLOWED: ReadonlyMap<string, string> = new Map([
	[
		'auth/role_grant_offer_actions.notifications.revoke.db.test.ts',
		"the dispatcher logs to the test's own `log`"
	]
]);

/** The test app's module, not a file's local `create_test_app`. */
const TEST_APP_IMPORT = /\bcreate_test_app\b[^;]*from '#lib\/testing\/test_app\.ts'/;
const HAND_MOUNT = /\bcreate_rpc_endpoint\s*\(/;

test('test apps mount RPC through `rpc_endpoints`', () => {
	const mounted_by_hand = readdirSync(TEST_DIR, { recursive: true, encoding: 'utf8' })
		.filter((path) => path.endsWith('.ts'))
		.filter((path) => {
			const source = readFileSync(join(TEST_DIR, path), 'utf8');
			return TEST_APP_IMPORT.test(source) && HAND_MOUNT.test(source);
		});
	assert.deepEqual(mounted_by_hand.sort(), [...ALLOWED.keys()].sort());
});
