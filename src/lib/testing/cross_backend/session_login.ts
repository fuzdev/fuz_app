import '../assert_dev_env.ts';

import { assert } from 'vitest';

import type { FetchTransport } from '../transports/fetch_transport.ts';
import type { TestFixture } from './setup.ts';

export interface LoginFreshSessionOptions {
	/** REST login route path. */
	readonly login_path: string;
	readonly username: string;
	readonly password: string;
	/** Names the login in a failure message. */
	readonly label: string;
}

/**
 * Log `username` in on a fresh transport: one login, one session, one jar
 * holding exactly that session's cookie, which every call on the transport
 * re-sends. The fixture's own transport won't do: its jar holds the keeper's
 * cookie, and a login there replaces it.
 *
 * Cross-process only, since an in-process transport has no jar.
 *
 * @throws AssertionError when the login isn't a 200 or leaves no cookie in the jar
 */
export const login_fresh_session = async (
	fixture: TestFixture,
	options: LoginFreshSessionOptions
): Promise<FetchTransport> => {
	const { login_path, username, password, label } = options;
	const transport = fixture.fresh_transport();
	const res = await transport(login_path, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ username, password })
	});
	assert.strictEqual(res.status, 200, `${label} must succeed (status ${res.status})`);
	assert.ok(transport.cookies().length > 0, `${label} must set a session cookie on its jar`);
	return transport;
};
