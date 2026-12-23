/**
 * What `describe_sse_route_tests` reports for a stream that stays open after the revoke.
 * Its test fails by design, so the suite is collected skipped and a hook runs it.
 *
 * @module
 */

import { assert, beforeAll, describe, test, TestRunner, type RunnerTestSuite } from 'vitest';
import { Logger } from '@fuzdev/fuz_util/log.ts';
import { literal } from '@fuzdev/fuz_schema/schema.ts';

import { create_account_actions } from '#lib/auth/account_actions.ts';
import { define_route } from '#lib/http/route_spec.ts';
import { route_sse } from '#lib/http/route_result.ts';
import type { SseStream } from '#lib/realtime/sse.ts';
import { describe_sse_route_tests } from '#lib/testing/sse_round_trip.ts';

import { default_db_factory } from '../db_fixture.ts';
import { probe_registration } from './collection_test_helpers.ts';

/** The innermost describe, following the first child of each from `suite`. */
const to_test_suite = (suite: RunnerTestSuite): RunnerTestSuite => {
	const child = suite.tasks[0];
	return child?.type === 'suite' ? to_test_suite(child) : suite;
};

describe('a stream no registry holds', () => {
	let stream: SseStream | undefined;
	let failure: unknown;

	probe_registration('collected and not run', () =>
		describe_sse_route_tests({
			session_cookie_name: '__Host-test_session',
			db_factories: [default_db_factory],
			rpc_endpoints: (ctx) => [
				{
					path: '/api/rpc',
					actions: create_account_actions({
						log: new Logger('sse-revoke-rpc', { level: 'off' }),
						audit: ctx.deps.audit,
						connection_closer: ctx.deps.connection_closer
					})
				}
			],
			create_route_specs: () => [
				define_route({
					method: 'GET',
					path: '/api/unheld',
					auth: { account: 'required', actor: 'none' },
					handler: (route) => {
						stream = route.open_sse({ keep_alive_ms: null });
						return route_sse(stream);
					},
					description: 'A stream no revocation reaches',
					input: literal(null),
					output: literal(null)
				})
			],
			routes: [
				{
					path: '/api/unheld',
					trigger: async () => {
						stream!.send({ method: 'ping', params: {} });
					}
				}
			]
		})
	);

	// in a hook, since a `create_test_app` built inside a test registers a check that would
	// run after the suite has closed the database
	// eslint-disable-next-line no-empty-pattern
	beforeAll(async ({}, suite) => {
		const inner = to_test_suite(suite);
		const generated = inner.tasks[0];
		assert.ok(generated?.type === 'test');
		const hooks = TestRunner.getSuiteHooks(inner);
		for (const hook of hooks.beforeAll) await hook(inner);
		try {
			await TestRunner.getTestFn(generated)();
		} catch (error) {
			failure = error;
		} finally {
			for (const hook of hooks.afterAll) await hook(inner);
		}
	});

	test('fails, naming the method that was called', () => {
		assert.instanceOf(failure, Error);
		assert.include(
			failure.message,
			'/api/unheld: stream did not close within 2s after account_session_revoke_all'
		);
	});
});
