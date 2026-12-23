/**
 * Runs `describe_rpc_attack_surface_tests` over endpoints that give a group no
 * case: public mutations alone, `_testing_*` methods alone, a role method that
 * every role of the app passes, a gate that admits every builtin credential
 * type, and, beside an ordinary endpoint, a method whose input accepts any
 * object. A `describe` holding no test would fail this file.
 *
 * @module
 */

import { describe } from 'vitest';
import { literal, loose_object, object, string } from '@fuzdev/fuz_schema/schema.ts';

import type { RequestResponseActionSpec } from '#lib/actions/action_spec.ts';
import { ActingActor } from '#lib/primitive_schemas.ts';
import { describe_rpc_attack_surface_tests } from '#lib/testing/rpc_attack_surface.ts';
import { create_test_app_surface_spec } from '#lib/testing/stubs.ts';

const public_mutation_spec: RequestResponseActionSpec = {
	method: 'visit_record',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'none', actor: 'none' },
	side_effects: true,
	input: object({ page: string }),
	output: object({ ok: literal(true) }),
	async: true,
	description: 'Record a visit'
};

const testing_only_spec: RequestResponseActionSpec = {
	...public_mutation_spec,
	method: '_testing_widget',
	auth: { account: 'required', actor: 'none' },
	description: 'A test backdoor'
};

const every_role_spec: RequestResponseActionSpec = {
	...public_mutation_spec,
	method: 'staff_note',
	auth: { account: 'required', actor: 'required', roles: ['admin', 'keeper'] },
	input: object({ page: string, acting: ActingActor }),
	description: 'Open to every role'
};

const every_credential_spec: RequestResponseActionSpec = {
	...public_mutation_spec,
	method: 'any_channel',
	auth: {
		account: 'required',
		actor: 'none',
		credential_types: ['session', 'api_token', 'daemon_token']
	},
	description: 'Open to every credential type'
};

// no params case, so another endpoint has to supply one for "generated RPC params test cases"
const any_input_spec: RequestResponseActionSpec = {
	...public_mutation_spec,
	method: 'record_event',
	input: loose_object({}),
	description: 'Record any event'
};

for (const [label, ...specs] of [
	['only a public mutation', public_mutation_spec],
	['only a _testing_ method', testing_only_spec],
	['only a method every role passes', every_role_spec],
	['only a method every credential type passes', every_credential_spec],
	['an input with no params case', any_input_spec, public_mutation_spec]
] as const) {
	describe(label, () => {
		describe_rpc_attack_surface_tests({
			surface_source: create_test_app_surface_spec({
				session_cookie_name: '__Host-test_rpc_no_cases_session',
				create_route_specs: () => [],
				rpc_endpoints: specs.map((spec, i) => ({
					path: `/api/rpc_${i}`,
					actions: [{ spec, handler: () => ({ ok: true }) }]
				}))
			}),
			roles: ['admin', 'keeper']
		});
	});
}
