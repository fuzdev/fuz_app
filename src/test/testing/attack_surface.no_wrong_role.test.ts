/**
 * Runs `describe_adversarial_auth` over a role route that every role of the app passes, so the
 * wrong-role group has no case. A `describe` holding no test would fail this file.
 *
 * @module
 */

import { literal, object } from '@fuzdev/fuz_schema/schema.ts';

import { route_ok } from '#lib/http/route_result.ts';
import { define_route } from '#lib/http/route_spec.ts';
import { create_app_surface_spec } from '#lib/http/surface.ts';
import { ActingActor } from '#lib/primitive_schemas.ts';
import { describe_adversarial_auth } from '#lib/testing/attack_surface.ts';

describe_adversarial_auth({
	surface_source: create_app_surface_spec({
		middleware_specs: [],
		route_specs: [
			define_route({
				method: 'GET',
				path: '/api/staff',
				auth: { account: 'required', actor: 'required', roles: ['admin', 'keeper'] },
				handler: () => route_ok({ ok: true }),
				description: 'Open to every role.',
				query: object({ acting: ActingActor }),
				input: literal(null),
				output: object({ ok: literal(true) })
			})
		]
	}),
	roles: ['admin', 'keeper']
});
