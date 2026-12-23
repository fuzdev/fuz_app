import '../assert_dev_env.ts';

/**
 * Cross-backend parity suite for the `/ready` deploy gate: an anonymous `GET /ready` on a
 * freshly bootstrapped backend answers `200` with `ready: true`. Skipped without
 * `capabilities.ready`, whatever `ready_path` is.
 *
 * The route is off the declared spine surface (`create_spine_surface_spec`), so the
 * spec-derived suites don't reach it. The `503` answers aren't covered here
 * (`create_ready_route_spec` lists them).
 *
 * @module
 */

import { describe, assert } from 'vitest';

import { requires, test_if } from './capabilities.ts';
import type { CapabilityGatedCrossSuiteOptions } from './setup.ts';

export interface ReadyCrossTestOptions extends CapabilityGatedCrossSuiteOptions {
	/**
	 * Readiness probe path.
	 *
	 * @default '/ready'
	 */
	readonly ready_path?: string;
}

export const describe_ready_cross_tests = (options: ReadyCrossTestOptions): void => {
	const { setup_test, capabilities } = options;
	const ready_path = options.ready_path ?? '/ready';

	describe('readiness probe parity', () => {
		test_if(
			requires(capabilities, ['ready']),
			'anonymous GET /ready → 200 {ready: true} on a clean spine bootstrap',
			async () => {
				const fixture = await setup_test();
				// as a deploy gate polls it: no cookie, no `Origin`, no credential
				const res = await fixture.fresh_transport({ origin: null })(ready_path, { method: 'GET' });
				assert.strictEqual(res.status, 200, 'a clean spine bootstrap must report ready');
				const body = (await res.json().catch(() => undefined)) as { ready?: unknown } | undefined;
				assert.strictEqual(body?.ready, true);
			}
		);
	});
};
