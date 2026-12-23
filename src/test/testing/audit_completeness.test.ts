/**
 * The login cases of `describe_audit_completeness_tests` against a stub backend that
 * records each login with a chosen outcome: a case fails on the wrong one.
 *
 * @module
 */

import { assert, describe, test, TestRunner, type RunnerTask } from 'vitest';
import { literal, object, string } from '@fuzdev/fuz_schema/schema.ts';

import type { AuditOutcome } from '#lib/auth/audit_log_schema.ts';
import { create_app_surface_spec } from '#lib/http/surface.ts';
import { define_route } from '#lib/http/route_spec.ts';
import { describe_audit_completeness_tests } from '#lib/testing/audit_completeness.ts';
import type { TestFixture } from '#lib/testing/cross_backend/setup.ts';
import { stub_handler } from '#lib/testing/stubs.ts';
import { DEFAULT_TEST_PASSWORD } from '#lib/testing/test_credentials.ts';
import { probe_registration } from './collection_test_helpers.ts';

const LOGIN_PATH = '/api/account/login';
const RPC_PATH = '/api/rpc';

const surface_source = create_app_surface_spec({
	middleware_specs: [],
	route_specs: [
		define_route({
			method: 'POST',
			path: LOGIN_PATH,
			auth: { account: 'none', actor: 'none' },
			handler: stub_handler,
			description: 'Log in',
			input: object({ username: string, password: string }),
			output: object({ ok: literal(true) })
		})
	]
});

/** A fixture whose backend checks the password and records each login as `to_outcome` says. */
const create_stub_fixture = (to_outcome: (accepted: boolean) => AuditOutcome): TestFixture => {
	const events: Array<Record<string, unknown>> = [];
	const create_session_headers = (extra?: Record<string, string>) => ({ ...extra });
	const transport = async (path: string, init?: RequestInit): Promise<Response> => {
		const body = JSON.parse(init?.body as string);
		if (path === LOGIN_PATH) {
			const accepted = body.password === DEFAULT_TEST_PASSWORD;
			events.unshift({
				id: '00000000-0000-4000-8000-000000000001',
				seq: events.length + 1,
				event_type: 'login',
				outcome: to_outcome(accepted),
				actor_id: null,
				account_id: null,
				target_account_id: null,
				target_actor_id: null,
				ip: null,
				created_at: '2026-01-01T00:00:00Z',
				metadata: null,
				username: null,
				target_username: null
			});
			return Response.json({}, { status: accepted ? 200 : 401 });
		}
		assert.strictEqual(path, RPC_PATH);
		return Response.json({ jsonrpc: '2.0', id: body.id, result: { events } });
	};
	return {
		transport,
		account: { username: 'keeper' },
		create_session_headers,
		create_account: async () => ({ create_session_headers })
	} as unknown as TestFixture;
};

/** What the suite's test `name`, collected under `suite`, throws, or `null`. */
const run_case = async (suite: RunnerTask, name: string): Promise<Error | null> => {
	const find = (task: RunnerTask): RunnerTask | undefined => {
		if (task.type === 'test') return task.name === name ? task : undefined;
		for (const child of task.tasks) {
			const found = find(child);
			if (found) return found;
		}
		return undefined;
	};
	const found = find(suite);
	assert.ok(found?.type === 'test');
	try {
		await TestRunner.getTestFn(found)();
	} catch (error) {
		assert.instanceOf(error, Error);
		return error;
	}
	return null;
};

const SUCCESS_CASE = 'login success produces login event';
const FAILURE_CASE = 'login failure produces login event with failure outcome';

const cases: Array<
	[label: string, to_outcome: (accepted: boolean) => AuditOutcome, failing: string | null]
> = [
	['each login recorded as it went', (accepted) => (accepted ? 'success' : 'failure'), null],
	['every login recorded as a success', () => 'success', FAILURE_CASE],
	['every login recorded as a failure', () => 'failure', SUCCESS_CASE]
];

for (const [label, to_outcome, failing] of cases) {
	describe(label, () => {
		probe_registration('collected and not run', () =>
			describe_audit_completeness_tests({
				setup_test: async () => create_stub_fixture(to_outcome),
				surface_source,
				session_cookie_name: '__Host-test_audit_completeness_session',
				rpc_endpoints: [{ path: RPC_PATH, actions: [] }]
			})
		);

		for (const name of [SUCCESS_CASE, FAILURE_CASE]) {
			test(`${name === failing ? 'fails' : 'passes'}: ${name}`, async ({ task }) => {
				const error = await run_case(task.suite!, name);
				if (name === failing) assert.match(error?.message ?? '', /outcome/);
				else assert.isNull(error);
			});
		}
	});
}
