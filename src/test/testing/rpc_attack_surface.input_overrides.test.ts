/**
 * `describe_rpc_attack_surface_tests`'s `input_overrides`: a method whose
 * input the generator can't satisfy (a `check` pinning a value) builds its
 * params cases from the override, and the auth cases of a role-gated or
 * daemon-token method that send params send it. Without the wiring the
 * generated base fails the schema and throws, failing this file.
 *
 * @module
 */

import * as s from '@fuzdev/fuz_schema/schema.ts';

import type { RequestResponseActionSpec } from '#lib/actions/action_spec.ts';
import { ActingActor } from '#lib/primitive_schemas.ts';
import { create_test_app_surface_spec } from '#lib/testing/stubs.ts';
import { describe_rpc_attack_surface_tests } from '#lib/testing/rpc_attack_surface.ts';

// a value the generator never produces, so only the override reaches a valid base
const gizmo_register_spec: RequestResponseActionSpec = {
	method: 'gizmo_register',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'none' },
	side_effects: true,
	input: s.pipe(
		s.object({ code: s.string, size: s.pipe(s.number, s.integer) }),
		s.check((v) => v.code === 'magic', 'code must be magic')
	),
	output: s.object({ ok: s.literal(true) }),
	async: true,
	description: 'Register a gizmo'
};

const gizmo_retire_spec: RequestResponseActionSpec = {
	...gizmo_register_spec,
	method: 'gizmo_retire',
	auth: { account: 'required', actor: 'required', roles: ['admin'] },
	input: s.pipe(
		s.object({ code: s.string, acting: ActingActor }),
		s.check((v) => v.code === 'magic', 'code must be magic')
	),
	description: 'Retire a gizmo'
};

const gizmo_purge_spec: RequestResponseActionSpec = {
	...gizmo_register_spec,
	method: 'gizmo_purge',
	auth: { account: 'required', actor: 'none', credential_types: ['daemon_token'] },
	description: 'Purge a gizmo'
};

describe_rpc_attack_surface_tests({
	surface_source: create_test_app_surface_spec({
		session_cookie_name: '__Host-test_rpc_overrides_session',
		create_route_specs: () => [],
		rpc_endpoints: [
			{
				path: '/api/rpc',
				actions: [gizmo_register_spec, gizmo_retire_spec, gizmo_purge_spec].map((spec) => ({
					spec,
					handler: () => ({ ok: true })
				}))
			}
		]
	}),
	roles: ['admin', 'keeper'],
	input_overrides: new Map<string, Record<string, unknown>>([
		['gizmo_register', { code: 'magic', size: 2 }],
		['gizmo_retire', { code: 'magic' }],
		['gizmo_purge', { code: 'magic', size: 2 }]
	])
});
