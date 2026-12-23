/**
 * `describe_rpc_adversarial_cross_tests` registers no empty describe when the
 * live mount's own methods give no envelope case, such as only `_testing_*`
 * ones, or every one skipped. vitest fails a suite holding no test, so an empty
 * one would fail a backend that answers everything right. Each registration
 * runs inside `describe.skip`, so nothing is sent.
 *
 * @module
 */

import { assert, describe, test, type RunnerTask } from 'vitest';
import { object } from '@fuzdev/fuz_schema/schema.ts';

import type { RpcEndpointSpec } from '#lib/http/surface.ts';
import { in_process_capabilities } from '#lib/testing/cross_backend/capabilities.ts';
import {
	describe_rpc_adversarial_cross_tests,
	type RpcAdversarialCrossTestOptions
} from '#lib/testing/cross_backend/rpc_adversarial.ts';

import { probe_registration, registered_test_names } from '../collection_test_helpers.ts';
import {
	SKIP_RPC_PATH,
	skip_declared_endpoints,
	skip_live_endpoints,
	skip_surface_source
} from '../rpc_skip_fixtures.ts';

const testing_only_endpoints: Array<RpcEndpointSpec> = [
	{
		path: SKIP_RPC_PATH,
		actions: [
			...skip_declared_endpoints[0]!.actions,
			{
				spec: {
					method: '_testing_widget',
					kind: 'request_response',
					initiator: 'frontend',
					auth: { account: 'required', actor: 'none' },
					side_effects: true,
					input: object({}),
					output: object({}),
					async: true,
					description: 'A test backdoor.'
				},
				handler: async () => ({})
			}
		]
	}
];

const register = (options: Partial<RpcAdversarialCrossTestOptions>) => () =>
	describe_rpc_adversarial_cross_tests({
		setup_test: () => {
			throw new Error('a skipped describe runs no setup');
		},
		surface_source: skip_surface_source,
		rpc_path: SKIP_RPC_PATH,
		capabilities: in_process_capabilities,
		...options
	});

const TESTING_ONLY = 'only _testing_ methods live';
const ALL_SKIPPED = 'every live-only method skipped';

const testing_only = probe_registration(
	TESTING_ONLY,
	register({ live_rpc_endpoints: testing_only_endpoints })
);
const all_skipped = probe_registration(
	ALL_SKIPPED,
	register({ live_rpc_endpoints: skip_live_endpoints, skip_methods: ['widget_secret'] })
);

/** The titles of the suites at or under `task` that hold no task. */
const empty_suites = (task: RunnerTask): Array<string> => {
	if (!('tasks' in task)) return [];
	return task.tasks.length === 0 ? [task.name] : task.tasks.flatMap(empty_suites);
};

const probed = (file: RunnerTask, label: string): RunnerTask => {
	const found = 'tasks' in file ? file.tasks.find((task) => task.name === label) : undefined;
	assert.ok(found, `no describe titled '${label}'`);
	return found;
};

describe('describe_rpc_adversarial_cross_tests with no live envelope case', () => {
	test('only `_testing_*` methods live registers no empty describe, and still their params', (ctx) => {
		assert.isNull(testing_only.error);
		assert.deepStrictEqual(empty_suites(probed(ctx.task.file, TESTING_ONLY)), []);
		assert.include(
			registered_test_names(ctx.task.file, TESTING_ONLY),
			'_testing_widget: every generated invalid params case → 400 invalid_params'
		);
	});

	test('every live-only method skipped registers no empty describe', (ctx) => {
		assert.isNull(all_skipped.error);
		assert.deepStrictEqual(empty_suites(probed(ctx.task.file, ALL_SKIPPED)), []);
	});
});
