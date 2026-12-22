/**
 * The suite-level invariant check a describe registers for the fixture its
 * tests share (`check_db_invariants_after_all`): run by vitest once the
 * describe's tests are done, it throws on a database they left broken and
 * passes a clean one. A throwing `afterAll` fails its describe with nothing
 * like `test.fails` to flag it, so each describe under test has its hook
 * wrapped to record what it threw, read by the test after it.
 *
 * @module
 */

import { afterAll, assert, beforeAll, describe, test, TestRunner, type RunnerTask } from 'vitest';

import { SESSION_COOKIE_NAME } from '#lib/auth/session_cookie.ts';
import {
	check_db_invariants_after_all,
	check_db_invariants_after_suite
} from '#lib/testing/db_invariants.ts';
import { create_test_app, type TestApp } from '#lib/testing/test_app.ts';
import {
	create_spine_route_specs,
	spine_rpc_endpoints
} from '#lib/testing/cross_backend/default_spine_surface.ts';

/** What a wrapped hook did: `ran` once vitest ran it, `error` what it threw. */
interface HookRun {
	ran: boolean;
	error: unknown;
}

/**
 * Register `check_db_invariants_after_all` on the describe being collected and
 * wrap the hook it adds, so vitest runs it as registered and what it throws is
 * recorded instead of failing this run.
 */
const register_recorded = (
	get_fixture: Parameters<typeof check_db_invariants_after_all>[0]
): HookRun => {
	const { suite } = TestRunner.getCurrentSuite();
	assert.ok(suite);
	const hooks = TestRunner.getSuiteHooks(suite).afterAll;
	const before = hooks.length;
	check_db_invariants_after_all(get_fixture);
	assert.strictEqual(hooks.length, before + 1, 'one hook was registered');
	const hook = hooks[before]!;
	const run: HookRun = { ran: false, error: null };
	hooks[before] = async (...args) => {
		run.ran = true;
		try {
			await hook(...args);
		} catch (error) {
			run.error = error;
		}
	};
	return run;
};

describe('check_db_invariants_after_all', () => {
	let test_app: TestApp | null = null;

	// one app for both describes: outside a test it registers no per-test check
	beforeAll(async () => {
		test_app = await create_test_app({
			session_cookie_name: SESSION_COOKIE_NAME,
			create_route_specs: create_spine_route_specs,
			rpc_endpoints: spine_rpc_endpoints
		});
	});

	afterAll(async () => {
		await test_app?.cleanup();
	});

	let clean: HookRun;
	describe('a describe leaving a clean database', () => {
		clean = register_recorded(() => test_app);
		test('adds an account', async () => {
			await test_app!.create_account({ username: 'untouched' });
			assert.isFalse(clean.ran, 'the check waits for the describe to finish');
		});
	});

	test('passes', () => {
		assert.isTrue(clean.ran);
		assert.isNull(clean.error);
	});

	let broken: HookRun;
	describe('a describe leaving a tombstone without its cascade', () => {
		broken = register_recorded(() => test_app);
		test('tombstones an account by hand', async () => {
			const other = await test_app!.create_account({ username: 'tombstoned' });
			await test_app!.backend.deps.db.query(`UPDATE account SET deleted_at = NOW() WHERE id = $1`, [
				other.account.id
			]);
		});
	});

	test('fails on the violation', () => {
		assert.isTrue(broken.ran);
		assert.ok(broken.error instanceof Error);
		assert.match(broken.error.message, /^database invariants broken \(in-process\)/);
		assert.include(broken.error.message, 'credential_of_tombstoned_account');
		assert.include(broken.error.message, 'actor_tombstone_disagrees_with_account');
	});

	let unbuilt: HookRun;
	describe('a describe whose fixture was never built', () => {
		unbuilt = register_recorded(() => null);
		test('runs a test', () => {});
	});

	test('has nothing to check', () => {
		assert.isTrue(unbuilt.ran);
		assert.isNull(unbuilt.error);
	});
});

test('a describe with a failed test, nested ones included, is not checked', async () => {
	const failed_suite = {
		type: 'suite',
		tasks: [{ type: 'suite', tasks: [{ type: 'test', result: { state: 'fail' } }] }]
	} as unknown as RunnerTask;
	let checked = 0;
	const fixture = {
		assert_db_invariants: async () => {
			checked++;
		}
	};
	await check_db_invariants_after_suite(failed_suite, fixture);
	assert.strictEqual(checked, 0);
	await check_db_invariants_after_suite(
		{ type: 'suite', tasks: [] } as unknown as RunnerTask,
		fixture
	);
	assert.strictEqual(checked, 1);
});
