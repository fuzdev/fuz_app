/**
 * `resolve_conformance_principal` in-process: a principal that asks for no
 * `Origin` (`suppress_default_origin`) carries none in its own headers, where
 * the in-process session headers builder adds one.
 *
 * @module
 */

import { assert, test } from 'vitest';

import { DAEMON_TOKEN_HEADER } from '#lib/auth/daemon_token.ts';
import { SESSION_COOKIE_NAME } from '#lib/auth/session_cookie.ts';
import { resolve_conformance_principal } from '#lib/testing/cross_backend/conformance_principal.ts';
import {
	create_spine_route_specs,
	spine_rpc_endpoints
} from '#lib/testing/cross_backend/default_spine_surface.ts';
import { default_in_process_suite_options } from '#lib/testing/cross_backend/in_process_setup.ts';

const { setup_test } = default_in_process_suite_options({
	session_cookie_name: SESSION_COOKIE_NAME,
	create_route_specs: create_spine_route_specs,
	rpc_endpoints: spine_rpc_endpoints
});

test('a principal that suppresses the default Origin sends none of its own', async () => {
	const fixture = await setup_test();
	for (const as of [
		'daemon',
		'invalid_daemon',
		'token',
		'malformed_bearer',
		'wrong_daemon',
		'unknown_bearer'
	] as const) {
		const resolved = await resolve_conformance_principal(fixture, as);
		assert.strictEqual(resolved.suppress_default_origin, true, as);
		assert.isFalse(new Headers(resolved.headers).has('origin'), `${as} sends no Origin`);
	}
});

test('invalid_daemon still sends the session cookie beside its daemon token', async () => {
	const { headers } = await resolve_conformance_principal(await setup_test(), 'invalid_daemon');
	assert.deepStrictEqual(Object.keys(headers).sort(), ['cookie', DAEMON_TOKEN_HEADER].sort());
	assert.include(headers.cookie, `${SESSION_COOKIE_NAME}=`);
});
