/**
 * Runs `describe_adversarial_input` over routes whose params take a `{re}` or a supplied
 * `param_values` entry: a params case fills them as Hono reads the template, so it reaches
 * the route and answers the 400 the suite asserts. A case that can't reach it says why.
 *
 * @module
 */

import { assert, describe, test, TestRunner, type RunnerTask } from 'vitest';
import { literal, object, pipe, regex, string } from '@fuzdev/fuz_schema/schema.ts';

import { create_app_surface_spec, type AppSurfaceSpec } from '#lib/http/surface.ts';
import { define_route } from '#lib/http/route_spec.ts';
import { Uuid } from '#lib/primitive_schemas.ts';
import { describe_adversarial_input } from '#lib/testing/adversarial_input.ts';
import { generate_params_test_cases } from '#lib/testing/adversarial_input_cases.ts';
import { stub_handler } from '#lib/testing/stubs.ts';
import { probe_registration } from './collection_test_helpers.ts';

const create_surface_source = (
	path: string,
	params: Parameters<typeof object>[0]
): AppSurfaceSpec =>
	create_app_surface_spec({
		middleware_specs: [],
		route_specs: [
			define_route({
				method: 'GET',
				path,
				auth: { account: 'required', actor: 'none' },
				handler: stub_handler,
				description: 'A route behind a `{re}` param',
				params: object(params),
				input: literal(null),
				output: object({ ok: literal(true) })
			})
		]
	});

// the broken param is itself the patterned one
describe_adversarial_input({
	surface_source: create_surface_source('/things/:id{[a-z0-9-]+}', { id: Uuid }),
	roles: []
});

// the pattern refuses the generated `file`, so the supplied one reaches the route, while the
// broken `id` keeps its broken value over the supplied one
describe_adversarial_input({
	surface_source: create_surface_source('/repos/:id/:file{.+\\.git}', { id: Uuid, file: string }),
	roles: [],
	param_values: {
		'GET /repos/:id/:file{.+\\.git}': {
			id: '00000000-0000-0000-0000-000000000000',
			file: 'a.git'
		}
	}
});

// the pattern refuses the generated record's `test_value` and takes the path's `test_slug`
describe_adversarial_input({
	surface_source: create_surface_source('/short/:id/:slug{[a-z_]{1,9}}', {
		id: Uuid,
		slug: string
	}),
	roles: []
});

const GitFile = pipe(string, regex(/^[a-z]+\.git$/));

// the generator has no string for `file`, so only the supplied one gives the cases a valid base
describe_adversarial_input({
	surface_source: create_surface_source('/files/:id/:file', { id: Uuid, file: GitFile }),
	roles: [],
	param_values: { 'GET /files/:id/:file': { file: 'a.git' } }
});

test('a supplied value the params schema refuses throws, naming its param', () => {
	assert.throws(
		() => generate_params_test_cases(object({ id: Uuid, file: GitFile }), { file: 'A.git' }),
		/`param_values` supplies for 'file'/
	);
});

/** What the uuid case of the `id` param throws, run from a suite collected under `suite`. */
const run_uuid_case = async (suite: RunnerTask): Promise<unknown> => {
	const find_case = (task: RunnerTask): RunnerTask | undefined => {
		if (task.type === 'test') return task.name === 'malformed uuid: param id' ? task : undefined;
		for (const child of task.tasks) {
			const found = find_case(child);
			if (found) return found;
		}
		return undefined;
	};
	const found = find_case(suite);
	assert.ok(found?.type === 'test');
	try {
		await TestRunner.getTestFn(found)();
	} catch (error) {
		return error;
	}
	return undefined;
};

describe('a broken value the pattern of its own param refuses', () => {
	// its case fails by design: the test below calls it
	probe_registration('collected and not run', () =>
		describe_adversarial_input({
			surface_source: create_surface_source('/hex/:id{[0-9a-f-]+}', { id: Uuid }),
			roles: []
		})
	);

	test('fails the case, naming the route and `skip_routes`', async ({ task }) => {
		const error = await run_uuid_case(task.suite!);
		assert.instanceOf(error, Error);
		assert.match(error.message, /'GET \/hex\/:id\{.*"not-a-uuid".*`skip_routes`/);
	});
});

describe('a supplied value of a patterned param that cannot be encoded', () => {
	// its case fails by design: the test below calls it
	probe_registration('collected and not run', () =>
		describe_adversarial_input({
			surface_source: create_surface_source('/s/:id/:p{.+}', { id: Uuid, p: string }),
			roles: [],
			param_values: { 'GET /s/:id/:p{.+}': { p: '\ud800' } }
		})
	);

	test('fails the case, naming the param', async ({ task }) => {
		const error = await run_uuid_case(task.suite!);
		assert.instanceOf(error, Error);
		assert.match(error.message, /the param `p` .*lone surrogate/);
	});
});
