/**
 * `describe_adversarial_input` throws at collection when its surface and its route specs
 * disagree: a route whose surface claims an input, params or query schema that no spec has.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';
import { literal, object } from '@fuzdev/fuz_schema/schema.ts';

import { create_app_surface_spec, type AppSurfaceSpec } from '#lib/http/surface.ts';
import { define_route } from '#lib/http/route_spec.ts';
import { Uuid } from '#lib/primitive_schemas.ts';
import { describe_adversarial_input } from '#lib/testing/adversarial_input.ts';
import { stub_handler } from '#lib/testing/stubs.ts';

const ROUTE_WITH_PARAMS = define_route({
	method: 'GET',
	path: '/things/:id',
	auth: { account: 'required', actor: 'none' },
	handler: stub_handler,
	description: 'A route with a params schema',
	params: object({ id: Uuid }),
	input: literal(null),
	output: object({ ok: literal(true) })
});

const ROUTE_WITH_QUERY = define_route({
	method: 'GET',
	path: '/things',
	auth: { account: 'required', actor: 'none' },
	handler: stub_handler,
	description: 'A route with a query schema',
	query: object({ id: Uuid }),
	input: literal(null),
	output: object({ ok: literal(true) })
});

const ROUTE_WITH_INPUT = define_route({
	method: 'POST',
	path: '/things',
	auth: { account: 'required', actor: 'none' },
	handler: stub_handler,
	description: 'A route with an input schema',
	input: object({ id: Uuid }),
	output: object({ ok: literal(true) })
});

const create_surface_source = (
	declared: AppSurfaceSpec['route_specs'][number],
	route_specs: AppSurfaceSpec['route_specs']
): AppSurfaceSpec => ({
	...create_app_surface_spec({ middleware_specs: [], route_specs: [declared] }),
	route_specs
});

describe('a surface route whose spec is missing', () => {
	const cases: Array<[label: string, surface_source: AppSurfaceSpec, message: string]> = [
		[
			'input, no spec',
			create_surface_source(ROUTE_WITH_INPUT, []),
			'adversarial_input: surface routes with input have no matching RouteSpec: POST /things'
		],
		[
			'params, no spec',
			create_surface_source(ROUTE_WITH_PARAMS, []),
			'adversarial_input: surface routes with params have no matching RouteSpec params schema: GET /things/:id'
		],
		[
			'params, a spec without them',
			create_surface_source(ROUTE_WITH_PARAMS, [{ ...ROUTE_WITH_PARAMS, params: undefined }]),
			'adversarial_input: surface routes with params have no matching RouteSpec params schema: GET /things/:id'
		],
		[
			'query, no spec',
			create_surface_source(ROUTE_WITH_QUERY, []),
			'adversarial_input: surface routes with query have no matching RouteSpec query schema: GET /things'
		],
		[
			'query, a spec without it',
			create_surface_source(ROUTE_WITH_QUERY, [{ ...ROUTE_WITH_QUERY, query: undefined }]),
			'adversarial_input: surface routes with query have no matching RouteSpec query schema: GET /things'
		]
	];

	test.each(cases)('%s: throws, naming the route', (_label, surface_source, message) => {
		assert.throws(() => describe_adversarial_input({ surface_source, roles: [] }), message);
	});
});
