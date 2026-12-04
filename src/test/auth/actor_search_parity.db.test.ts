/**
 * In-process leg of the `actor_search` reach suite.
 *
 * Runs `describe_actor_search_cross_tests` against the in-process Hono app, so
 * the reach is verified under a plain `gro test`; the cross-process leg
 * (`spine_suites.cross.test.ts`) drives the spine binaries over real HTTP. The
 * participant role is the spine registry's, so the endpoint mounts the search
 * beside the spine's own RPC actions.
 *
 * @module
 */

import { default_in_process_setup } from '#lib/testing/cross_backend/in_process_setup.ts';
import { describe_actor_search_cross_tests } from '#lib/testing/cross_backend/actor_search.ts';
import {
	create_spine_route_specs,
	spine_roles,
	spine_rpc_endpoints
} from '#lib/testing/cross_backend/default_spine_surface.ts';
import { create_actor_search_actions } from '#lib/auth/actor_search_actions.ts';
import { create_cell_actions } from '#lib/auth/cell_actions.ts';
import {
	SPINE_SCOPE_MIGRATION_NAMESPACES,
	spine_scope_audit_factory
} from '../cross_backend/spine_scope_setup.ts';

const setup_test = default_in_process_setup({
	audit_factory: spine_scope_audit_factory,
	migration_namespaces: SPINE_SCOPE_MIGRATION_NAMESPACES,
	session_cookie_name: '__Host-test_session',
	create_route_specs: create_spine_route_specs,
	rpc_endpoints: (ctx) =>
		spine_rpc_endpoints(ctx).map((endpoint) => ({
			...endpoint,
			// cell CRUD too: each case's scopes are live `space` cells
			actions: [
				...endpoint.actions,
				...create_actor_search_actions(ctx.deps),
				...create_cell_actions(
					{ ...ctx.deps, authorize_contribution: undefined },
					{ roles: spine_roles }
				)
			]
		}))
});

describe_actor_search_cross_tests({ setup_test });
