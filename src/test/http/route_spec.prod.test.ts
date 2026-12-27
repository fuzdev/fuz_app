/**
 * What the REST catch sends in production for a throw nobody expected: exactly
 * `{error: 'internal_error'}`, with nothing of the error's message, which can carry a path,
 * SQL or a secret. The log keeps it.
 *
 * Vitest runs with `DEV=true`, where the message is sent (`route_spec.test.ts` holds that
 * side), so this imports the modules fresh under a scoped `esm-env` mock. The RPC
 * dispatcher's leg is `src/test/actions/perform_action.prod.test.ts`.
 *
 * @module
 */

import { afterEach, assert, test, vi } from 'vitest';
import { Hono } from 'hono';
import { literal } from '@fuzdev/fuz_schema/schema.ts';
import { Logger } from '@fuzdev/fuz_util/log.ts';

import { create_stub_db } from '#lib/testing/stubs.ts';
import { expect_logged_error } from '#lib/testing/logged_errors.ts';

const log = new Logger('test', { level: 'off' });

afterEach(() => {
	vi.doUnmock('esm-env');
	vi.resetModules();
});

test('a throw in a handler answers the bare code in production, and is logged', async () => {
	vi.resetModules();
	vi.doMock('esm-env', () => ({ DEV: false, BROWSER: false }));
	const { fuz_auth_guard_resolver } = await import('#lib/auth/auth_guard_resolver.ts');
	const { InboundBytesBudget } = await import('#lib/http/inbound_budget.ts');
	const { apply_route_specs, define_route } = await import('#lib/http/route_spec.ts');

	const app = new Hono();
	apply_route_specs(
		app,
		[
			define_route({
				method: 'GET',
				path: '/test',
				auth: { account: 'none', actor: 'none' },
				handler: () => {
					throw new Error('boom: /var/secret');
				},
				description: 'Throws',
				input: literal(null),
				output: literal(null)
			})
		],
		fuz_auth_guard_resolver,
		log,
		create_stub_db(),
		{ record_role_snapshot_refusal: null, inbound_budget: new InboundBytesBudget() }
	);

	expect_logged_error('Unhandled handler error: GET /test Error: boom: /var/secret');
	const res = await app.request('/test');
	assert.strictEqual(res.status, 500);
	assert.deepStrictEqual(await res.json(), { error: 'internal_error' });
});
