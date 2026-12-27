/**
 * What the RPC dispatcher sends in production for a failure nobody expected: the fixed
 * `internal_error` envelope, with nothing of the error's message, which can carry a path,
 * SQL or a secret. The log keeps it. Two sites answer so: a throw, and a result
 * with no JSON form.
 *
 * Vitest runs with `DEV=true`, where the message is sent, so this imports the modules fresh
 * under a scoped `esm-env` mock. The REST catch's leg is
 * `src/test/http/route_spec.prod.test.ts`.
 *
 * @module
 */

import { afterEach, assert, test, vi } from 'vitest';
import { Hono } from 'hono';
import { literal, object, void as fuz_void } from '@fuzdev/fuz_schema/schema.ts';
import { Logger } from '@fuzdev/fuz_util/log.ts';

import { create_stub_db } from '#lib/testing/stubs.ts';
import { expect_logged_error } from '#lib/testing/logged_errors.ts';

const log = new Logger('test', { level: 'off' });

const INTERNAL_ERROR_ENVELOPE = {
	jsonrpc: '2.0',
	id: 7,
	error: { code: -32603, message: 'internal server error' }
};

const mock_production = (): void => {
	vi.resetModules();
	vi.doMock('esm-env', () => ({ DEV: false, BROWSER: false }));
};

afterEach(() => {
	vi.doUnmock('esm-env');
	vi.resetModules();
});

test('a throw in a handler answers the fixed envelope in production, and is logged', async () => {
	mock_production();
	const { create_rpc_endpoint } = await import('#lib/actions/action_rpc.ts');
	const { noop_notification_sender } = await import('#lib/actions/notification_sender.ts');
	const { fuz_auth_guard_resolver } = await import('#lib/auth/auth_guard_resolver.ts');
	const { InboundBytesBudget } = await import('#lib/http/inbound_budget.ts');
	const { apply_route_specs } = await import('#lib/http/route_spec.ts');

	const app = new Hono();
	const route_specs = create_rpc_endpoint({
		record_role_snapshot_refusal: null,
		notification_sender: noop_notification_sender,
		path: '/api/rpc',
		actions: [
			{
				spec: {
					method: 'throwing_thing',
					kind: 'request_response',
					initiator: 'frontend',
					auth: { account: 'none', actor: 'none' },
					side_effects: false,
					input: fuz_void,
					output: object({ ok: literal(true) }),
					async: true,
					description: 'Throws'
				},
				handler: () => {
					throw new Error('boom: /var/secret');
				}
			}
		],
		log,
		action_ip_rate_limiter: null,
		action_account_rate_limiter: null,
		action_mutation_rate_limiter: null,
		action_method_rate_limiters: new Map()
	});
	apply_route_specs(app, route_specs, fuz_auth_guard_resolver, log, create_stub_db(), {
		record_role_snapshot_refusal: null,
		inbound_budget: new InboundBytesBudget()
	});

	expect_logged_error('unhandled action handler error: throwing_thing Error: boom: /var/secret');
	const res = await app.request('/api/rpc', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'throwing_thing' })
	});
	assert.strictEqual(res.status, 500);
	assert.deepStrictEqual(await res.json(), INTERNAL_ERROR_ENVELOPE);
});

test('a result with no JSON form answers the fixed envelope in production, and is logged', async () => {
	mock_production();
	const { serialize_action_result } = await import('#lib/actions/perform_action.ts');
	expect_logged_error('action result is not serializable: probe Error: boom: /var/secret');
	const { body, status } = serialize_action_result(
		7,
		{
			kind: 'ok',
			result: {
				toJSON: () => {
					throw new Error('boom: /var/secret');
				}
			}
		},
		'probe',
		log
	);
	assert.strictEqual(status, 500);
	assert.deepStrictEqual(JSON.parse(body), INTERNAL_ERROR_ENVELOPE);
});
