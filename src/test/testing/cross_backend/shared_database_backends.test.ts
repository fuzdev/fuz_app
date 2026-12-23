/**
 * Tests for `with_live_backend`'s hold on its `LiveBackend`, over stand-in
 * handles in place of spawned backends.
 *
 * @module
 */

import { afterEach, assert, describe, test, vi } from 'vitest';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';

import type { BackendConfig } from '#lib/testing/cross_backend/backend_config.ts';
import {
	teardown_live_backend,
	with_live_backend,
	type LiveBackend
} from '#lib/testing/cross_backend/shared_database_backends.ts';
import type { BackendHandle } from '#lib/testing/cross_backend/spawn_backend.ts';

vi.mock('#lib/testing/cross_backend/spawn_backend.ts', () => ({
	spawn_backend: async (config: BackendConfig) => ({ config, teardown: async () => {} })
}));

const config = (name: string): BackendConfig => ({ name }) as unknown as BackendConfig;

/** Run a backend named `name` until its body is settled by hand. */
const run_backend = async (
	name: string,
	live: LiveBackend
): Promise<{ handle: BackendHandle; body: PromiseWithResolvers<void>; run: Promise<void> }> => {
	const body = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<BackendHandle>();
	const run = with_live_backend(config(name), live, (handle) => {
		entered.resolve(handle);
		return body.promise;
	});
	return { handle: await entered.promise, body, run };
};

afterEach(() => {
	vi.restoreAllMocks();
});

describe('with_live_backend', () => {
	test('holds the handle while the body runs and lets it go after', async () => {
		const live: LiveBackend = { handle: null };
		const { handle, body, run } = await run_backend('a', live);
		assert.strictEqual(live.handle, handle);
		body.resolve();
		await run;
		assert.isNull(live.handle);
	});

	test("a body that settles after its test timed out leaves the next backend's handle", async () => {
		for (const outcome of ['resolves', 'rejects'] as const) {
			const live: LiveBackend = { handle: null };
			const timed_out = await run_backend('timed_out', live);
			await teardown_live_backend(live); // the timed-out test's `afterEach`
			const next = await run_backend('next', live);
			if (outcome === 'resolves') {
				timed_out.body.resolve();
				await timed_out.run;
			} else {
				timed_out.body.reject(new Error('late'));
				await assert_rejects(() => timed_out.run, /late/);
			}
			assert.strictEqual(live.handle, next.handle, `the late body ${outcome}`);
			next.body.resolve();
			await next.run;
			assert.isNull(live.handle);
		}
	});
});
