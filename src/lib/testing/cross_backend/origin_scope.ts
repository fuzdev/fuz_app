import '../assert_dev_env.ts';

/**
 * Cross-backend parity suite for the origin check's scope: every path, not
 * only `/api`.
 *
 * Both spines check the `Origin` of every request — the TS spine mounts the
 * check on every path (`ORIGIN_MIDDLEWARE_PATH`), the Rust spine behind every
 * route group of `fuz_http::compose_stack`, the fallback included — and leave
 * a path out only by a named carve-out with its reason. The front-door table
 * (`testing/cross_backend/transport_composition.ts`) pins the check on the
 * `/api` transports. This suite pins it off `/api`, on `GET /ready`:
 *
 * - **foreign `Origin` → 403 `forbidden_origin`**
 * - **absent `Origin` → passes**, as a probe or CLI client sends none
 * - **allowed `Origin` → passes**: the control, that the check doesn't refuse
 *   every browser
 *
 * And on a path neither server routes, which reaches each spine's fallback:
 *
 * - **foreign `Origin` → 403 `forbidden_origin`**
 * - **absent `Origin` → the fallback's own answer** (`unrouted_status`)
 * - **foreign `Origin` on a `POST` whose `Content-Length` is one byte over
 *   `SPINE_BODY_LIMIT_DEFAULT_BYTES` → 413 `payload_too_large`**: the body cap
 *   comes ahead of the origin check on the fallback too
 *
 * @module
 */

import { describe, assert, test } from 'vitest';

import { ERROR_FORBIDDEN_ORIGIN, ERROR_PAYLOAD_TOO_LARGE } from '../../http/error_schemas.ts';
import { raw_http_send_head } from '../transports/raw_http.ts';
import { requires, test_if } from './capabilities.ts';
import type { CapabilityGatedCrossSuiteOptions } from './setup.ts';
import { SPINE_BODY_LIMIT_DEFAULT_BYTES } from './spine_surface_constants.ts';

/** An origin no spine test server allows. */
const FOREIGN_ORIGIN = 'https://evil.example';

/** A path no spine test server routes — it reaches the fallback. */
const UNROUTED_PATH = '/origin-scope-unrouted';

export interface OriginScopeCrossTestOptions extends CapabilityGatedCrossSuiteOptions {
	/**
	 * A public path outside `/api` that answers a `GET` with `200`.
	 * Its cases are gated on `capabilities.ready` whatever the path.
	 *
	 * @default '/ready'
	 */
	readonly probe_path?: string;
	/**
	 * The backend's base URL, for the over-cap case: given one, the request
	 * head is written to the socket alone, declaring a length one byte over
	 * the cap, so the `413` has to arrive before any body byte. `null` sends the
	 * whole body through the fixture's transport, so pass one cross-process.
	 *
	 * @default null
	 */
	readonly base_url?: string | null;
	/**
	 * The status the backend's fallback answers an unrouted `GET` with, once
	 * the origin check has passed it. A backend serving an SPA shell from its
	 * fallback passes `200`.
	 *
	 * @default 404
	 */
	readonly unrouted_status?: number;
}

export const describe_origin_scope_cross_tests = (options: OriginScopeCrossTestOptions): void => {
	const { setup_test, capabilities } = options;
	const probe_path = options.probe_path ?? '/ready';
	const base_url = options.base_url ?? null;
	const unrouted_status = options.unrouted_status ?? 404;

	describe('origin check scope parity', () => {
		test_if(
			requires(capabilities, ['ready']),
			`a foreign Origin on ${probe_path} → 403 forbidden_origin (the check covers every path)`,
			async () => {
				const fixture = await setup_test();
				// the header set on the request, not as the transport's default — an
				// in-process transport sends no default Origin
				const res = await fixture.fresh_transport({ origin: null })(probe_path, {
					method: 'GET',
					headers: { origin: FOREIGN_ORIGIN }
				});
				assert.strictEqual(res.status, 403, 'a foreign Origin off /api must be refused');
				const body = (await res.json().catch(() => undefined)) as { error?: unknown } | undefined;
				assert.strictEqual(body?.error, ERROR_FORBIDDEN_ORIGIN);
			}
		);

		test_if(
			requires(capabilities, ['ready']),
			`an absent Origin on ${probe_path} → passes`,
			async () => {
				const fixture = await setup_test();
				const res = await fixture.fresh_transport({ origin: null })(probe_path, { method: 'GET' });
				assert.strictEqual(res.status, 200, 'a request with no Origin must pass the check');
			}
		);

		test_if(
			requires(capabilities, ['ready']),
			`the allowed Origin on ${probe_path} → passes`,
			async () => {
				const fixture = await setup_test();
				// a cross-process transport sends the backend's own, allowed Origin by
				// default (an in-process one sends none, which passes too)
				const res = await fixture.fresh_transport()(probe_path, { method: 'GET' });
				assert.strictEqual(res.status, 200, 'the allowed Origin must pass the check');
			}
		);

		test(`a foreign Origin on an unrouted path → 403 forbidden_origin (the fallback is checked)`, async () => {
			const fixture = await setup_test();
			const res = await fixture.fresh_transport({ origin: null })(UNROUTED_PATH, {
				method: 'GET',
				headers: { origin: FOREIGN_ORIGIN }
			});
			assert.strictEqual(res.status, 403, 'a foreign Origin on the fallback must be refused');
			const body = (await res.json().catch(() => undefined)) as { error?: unknown } | undefined;
			assert.strictEqual(body?.error, ERROR_FORBIDDEN_ORIGIN);
		});

		test(`an absent Origin on an unrouted path → passes to the fallback (${unrouted_status})`, async () => {
			const fixture = await setup_test();
			const res = await fixture.fresh_transport({ origin: null })(UNROUTED_PATH, {
				method: 'GET'
			});
			assert.strictEqual(
				res.status,
				unrouted_status,
				'a request with no Origin must pass the check and reach the fallback'
			);
		});

		test('an over-cap POST to an unrouted path with a foreign Origin → 413 payload_too_large', async () => {
			const over = SPINE_BODY_LIMIT_DEFAULT_BYTES + 1;
			let status: number;
			let text: string;
			if (base_url === null) {
				const fixture = await setup_test();
				const res = await fixture.fresh_transport({ origin: null })(UNROUTED_PATH, {
					method: 'POST',
					headers: { origin: FOREIGN_ORIGIN, 'content-type': 'application/json' },
					body: 'x'.repeat(over)
				});
				status = res.status;
				text = await res.text();
			} else {
				const response = await raw_http_send_head(base_url, {
					path: UNROUTED_PATH,
					headers: { origin: FOREIGN_ORIGIN, 'content-type': 'application/json' },
					content_length: over
				});
				status = response.status;
				text = response.body;
			}
			assert.strictEqual(status, 413, `the cap comes ahead of the origin check (body: ${text})`);
			const body = (() => {
				try {
					return JSON.parse(text) as { error?: unknown };
				} catch {
					return undefined;
				}
			})();
			assert.strictEqual(body?.error, ERROR_PAYLOAD_TOO_LARGE);
		});
	});
};
