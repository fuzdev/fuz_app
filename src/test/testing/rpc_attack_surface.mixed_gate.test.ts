/**
 * Runs `describe_rpc_attack_surface_tests` over a method that admits a session
 * beside the daemon token. A session is answered 200 there, so a "keeper
 * rejects non-daemon credentials" case that sent one would fail this file. The
 * last test checks that an API token, which the gate leaves out, has its case.
 *
 * @module
 */

import { assert, test, type RunnerTask } from 'vitest';
import { literal, object, string } from '@fuzdev/fuz_schema/schema.ts';

import type { RequestResponseActionSpec } from '#lib/actions/action_spec.ts';
import { describe_rpc_attack_surface_tests } from '#lib/testing/rpc_attack_surface.ts';
import { create_test_app_surface_spec } from '#lib/testing/stubs.ts';

const widget_sync_spec: RequestResponseActionSpec = {
	method: 'widget_sync',
	kind: 'request_response',
	initiator: 'frontend',
	auth: {
		account: 'required',
		actor: 'none',
		credential_types: ['session', 'daemon_token']
	},
	side_effects: true,
	input: object({ name: string }),
	output: object({ ok: literal(true) }),
	async: true,
	description: 'Sync a widget'
};

describe_rpc_attack_surface_tests({
	surface_source: create_test_app_surface_spec({
		session_cookie_name: '__Host-test_rpc_mixed_gate_session',
		create_route_specs: () => [],
		rpc_endpoints: [
			{
				path: '/api/rpc',
				actions: [{ spec: widget_sync_spec, handler: () => ({ ok: true }) }]
			}
		]
	}),
	roles: ['admin', 'keeper']
});

const to_test_names = (tasks: Array<RunnerTask>): Array<string> =>
	tasks.flatMap((t) => (t.type === 'suite' ? to_test_names(t.tasks) : [t.name]));

test('the gate is probed on the one builtin type it leaves out', ({ task }) => {
	assert.deepEqual(
		to_test_names(task.file.tasks).filter((name) => name.startsWith('widget_sync rejects')),
		['widget_sync rejects api_token credential']
	);
});
