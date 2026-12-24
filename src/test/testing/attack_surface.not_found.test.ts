/**
 * `describe_adversarial_auth`'s `correct auth passes guard` tells a handler's
 * 404 from the router's: a route answering 404 with no body passes, and one the
 * app never registered fails.
 *
 * @module
 */

import {
	afterAll,
	afterEach,
	assert,
	beforeAll,
	describe,
	type RunnerTask,
	type RunnerTestSuite
} from 'vitest';
import { literal, loose_object } from '@fuzdev/fuz_schema/schema.ts';

import { describe_adversarial_auth } from '#lib/testing/attack_surface.ts';
import { create_app_surface_spec, type AppSurfaceSpec } from '#lib/http/surface.ts';
import { define_route } from '#lib/http/route_spec.ts';
import { route_raw } from '#lib/http/route_result.ts';

const ROUTE = 'GET /api/bodiless';

const create_surface_source = (): AppSurfaceSpec =>
	create_app_surface_spec({
		middleware_specs: [],
		route_specs: [
			define_route({
				method: 'GET',
				path: '/api/bodiless',
				auth: { account: 'required', actor: 'none' },
				handler: () => route_raw({ status: 404 }),
				description: 'Answers a 404 with no body.',
				input: literal(null),
				output: loose_object({})
			})
		]
	});

describe('a route answering a bodiless 404', () => {
	describe_adversarial_auth({ surface_source: create_surface_source(), roles: [] });
});

/** Every test under `parent`, at any depth. */
const list_tests = (parent: RunnerTestSuite): Array<RunnerTask> =>
	parent.tasks.flatMap((task) => (task.type === 'suite' ? list_tests(task) : [task]));

describe('a route the app never registered', () => {
	describe_adversarial_auth({
		// the surface lists the route, and the apps are built without it
		surface_source: { ...create_surface_source(), route_specs: [] },
		roles: []
	});

	// The generated tests exist once collection ends, and are flagged before they run, as
	// `test.fails` would. A flagged test passes on any failure, so the messages are kept
	// to check that the case failed for the missing route.
	const messages: Map<string, Array<string>> = new Map();
	// vitest requires the hook's context argument to be a destructuring pattern
	// eslint-disable-next-line no-empty-pattern
	beforeAll(({}, suite) => {
		for (const task of list_tests(suite)) {
			assert.ok(task.type === 'test');
			task.fails = true;
		}
	});
	afterEach(({ task }) => {
		messages.set(task.suite?.name ?? '', task.result?.errors?.map((e) => e.message) ?? []);
	});
	afterAll(() => {
		assert.deepStrictEqual(
			[...messages.keys()],
			['unauthenticated → 401', 'correct auth passes guard']
		);
		const [message] = messages.get('correct auth passes guard')!;
		assert.include(message, `route not registered: ${ROUTE}`);
	});
});
