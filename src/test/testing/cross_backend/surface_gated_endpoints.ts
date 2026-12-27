/**
 * A live mount of the methods `SURFACE_GATED_SPINE_SUITES` drive, for a
 * `describe_spine_cross_suites` fixture that excludes those suites by name:
 * with the methods mounted, each would run, so its exclude is a real one
 * rather than a redundant one the call refuses. Each spec is a parameterless
 * stand-in under the method's name, so no census or seeding reads an id
 * field off it, and no handler here runs.
 *
 * Also the empty declared surface those fixtures pass beside the live mount.
 *
 * @module
 */

import { void as fuz_void } from '@fuzdev/fuz_schema/schema.ts';

import { SURFACE_GATED_SPINE_SUITES } from '#lib/testing/cross_backend/spine_suites.ts';
import {
	create_app_surface_spec,
	type AppSurfaceSpec,
	type RpcEndpointSpec
} from '#lib/http/surface.ts';

const unreachable = (): never => {
	throw new Error('surface_gated_endpoints: a fixture handler never runs');
};

/** One endpoint mounting a stand-in for each surface-gated suite's method. */
export const SURFACE_GATED_LIVE_RPC_ENDPOINTS: Array<RpcEndpointSpec> = [
	{
		path: '/api/rpc',
		actions: Object.values(SURFACE_GATED_SPINE_SUITES).map((method) => ({
			spec: {
				method,
				kind: 'request_response',
				initiator: 'frontend',
				auth: { account: 'required', actor: 'none' },
				side_effects: false,
				input: fuz_void,
				output: fuz_void,
				async: true,
				description: `a stand-in for \`${method}\``
			},
			handler: unreachable
		}))
	}
];

/** A declared surface with no route and no RPC endpoint. */
export const EMPTY_SURFACE_SOURCE: AppSurfaceSpec = create_app_surface_spec({
	route_specs: [],
	middleware_specs: []
});
