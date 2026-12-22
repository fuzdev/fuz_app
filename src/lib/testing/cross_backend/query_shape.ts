import '../assert_dev_env.ts';

/**
 * Cross-backend query-string shape parity suite.
 *
 * The TS pipeline reads queries through `to_query_record` (`http/request_target.ts`),
 * which builds what Hono's `c.req.query()` does — a duplicated
 * key resolves to its **first** occurrence — and only routes that declare a
 * strict `object` query schema 400 unknown keys, in the pipeline's
 * params → query → 401 → authz → 403 phase order. A derived-serde axum
 * extractor diverges on every axis (a plain-text pre-handler "duplicate
 * field" 400 observable anonymously, silently ignored unknown keys, query
 * rejection ahead of the 401), so each spine surface that reads a query is
 * pinned here on both backends:
 *
 * - **`GET /api/account/status`** — NO query schema: a duplicated `acting`
 *   reads first-wins (the persona resolves), a malformed `acting` answers
 *   account-only (never a default-actor resolve), unknown keys are ignored,
 *   and an anonymous caller with junk query hears 401, never a query 400.
 * - **the JSON-RPC GET endpoint** — `method` / `id` / `params` read
 *   first-wins; a duplicated `method` must dispatch the first one on every
 *   backend (a last-wins reader dispatches a different method per backend on
 *   the same request). Every response the GET handler writes — a dispatched
 *   answer and its own query refusal alike — is `Cache-Control: no-store`.
 *   A no-arg call is any empty `params`: absent, `{}`, or a `GET`'s `null`
 *   (`rpc_adversarial` pins that a POST envelope refuses `null`), for a void
 *   input and an all-optional object alike.
 * - **`GET /api/facts/:hash`** (gated on `capabilities.fact_serving_admin_hash`) —
 *   strict query schema: unknown keys and a malformed `acting` are 400
 *   `invalid_query_params` even for an anonymous caller (query precedes the
 *   401 guard), while a duplicated `acting` takes the first occurrence.
 *
 * The per-surface in-process TS pins live beside each module's own tests
 * (`account_status.test.ts`, `action_rpc.test.ts`,
 * `serve_fact_route.db.test.ts`); this suite is the cross-impl gate, so it is
 * cross-process only — like `login_security.ts` and `testing_backdoor.ts`.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import { account_verify_action_spec } from '../../auth/account_action_specs.ts';
import { role_grant_offer_list_action_spec } from '../../auth/role_grant_offer_action_specs.ts';
import { ERROR_INVALID_QUERY_PARAMS } from '../../http/error_schemas.ts';
import { create_rpc_request_text } from '../rpc_helpers.ts';
import { requires, test_if } from './capabilities.ts';
import type { RpcPathCapabilityGatedCrossSuiteOptions } from './setup.ts';
import { SPINE_ACCOUNT_STATUS_PATH, SPINE_RPC_PATH } from './spine_surface_constants.ts';

/**
 * Options for the query-shape parity suite. The standard capability-gating
 * RPC-dispatched cross-suite shape (`setup_test` / `capabilities` /
 * `rpc_path`); aliases the shared `RpcPathCapabilityGatedCrossSuiteOptions`
 * rather than minting a duplicate.
 */
export type QueryShapeCrossTestOptions = RpcPathCapabilityGatedCrossSuiteOptions;

/**
 * The `Cache-Control` every RPC `GET` response carries — the value of
 * `actions/action_rpc.ts`'s `RPC_GET_CACHE_CONTROL` and the Rust spine's,
 * spelled out so this suite imports no server module.
 */
const RPC_GET_CACHE_CONTROL_EXPECTED = 'no-store';

/** A well-formed blake3 hash that references no stored fact. */
const MISSING_HASH = `blake3:${'a'.repeat(64)}`;

export const describe_query_shape_cross_tests = (options: QueryShapeCrossTestOptions): void => {
	const { setup_test, capabilities } = options;
	const rpc_path = options.rpc_path ?? SPINE_RPC_PATH;

	describe('query-shape parity (duplicate keys, unknown keys, phase order)', () => {
		test_if(
			requires(capabilities, ['account_status']),
			'status: duplicated acting takes the first occurrence (persona resolves)',
			async () => {
				const fixture = await setup_test();
				// First occurrence is the keeper's real actor; the second is a
				// mismatching-but-well-formed uuid. First-wins resolves the real
				// persona; last-wins would fall through to `actor: null`, and a
				// derived-serde extractor would 400 before the handler ran.
				const nil = '00000000-0000-0000-0000-000000000000';
				const res = await fixture.transport(
					`${SPINE_ACCOUNT_STATUS_PATH}?acting=${fixture.actor.id}&acting=${nil}`,
					{ method: 'GET', headers: fixture.create_session_headers() }
				);
				assert.strictEqual(res.status, 200);
				const body = (await res.json()) as { actor: { id: string } | null };
				assert.strictEqual(body.actor?.id, fixture.actor.id, 'first acting occurrence must win');
			}
		);

		test_if(
			requires(capabilities, ['account_status']),
			'status: a malformed acting is a missing persona, not a default-actor resolve',
			async () => {
				const fixture = await setup_test();
				// The keeper has one actor: an omitted selector resolves it, while a
				// malformed one answers account-only.
				const omitted = await fixture.transport(SPINE_ACCOUNT_STATUS_PATH, {
					method: 'GET',
					headers: fixture.create_session_headers()
				});
				assert.strictEqual(omitted.status, 200);
				const omitted_body = (await omitted.json()) as { actor: { id: string } | null };
				assert.strictEqual(omitted_body.actor?.id, fixture.actor.id);
				for (const raw of ['not-a-uuid', '', `"${fixture.actor.id}"`]) {
					const res = await fixture.transport(
						`${SPINE_ACCOUNT_STATUS_PATH}?acting=${encodeURIComponent(raw)}`,
						{
							method: 'GET',
							headers: fixture.create_session_headers()
						}
					);
					assert.strictEqual(res.status, 200, raw);
					const body = (await res.json()) as { actor: { id: string } | null };
					assert.strictEqual(body.actor, null, raw);
				}
			}
		);

		test_if(
			requires(capabilities, ['account_status']),
			'status: anonymous with duplicated/unknown query keys → 401, never a query 400',
			async () => {
				const fixture = await setup_test();
				const anon = fixture.fresh_transport();
				// The status route has no query schema — an anonymous prober with a
				// junk query must hear the same 401 as a clean one (a pre-handler
				// query reject here is a backend fingerprint).
				const dup = await anon(`${SPINE_ACCOUNT_STATUS_PATH}?acting=a&acting=b`, { method: 'GET' });
				assert.strictEqual(dup.status, 401);
				const unknown = await anon(`${SPINE_ACCOUNT_STATUS_PATH}?foo=1&bar=2`, { method: 'GET' });
				assert.strictEqual(unknown.status, 401);
			}
		);

		test_if(
			requires(capabilities, ['account_status']),
			'status: unknown query keys are ignored for an authed caller (no strict schema)',
			async () => {
				const fixture = await setup_test();
				const res = await fixture.transport(`${SPINE_ACCOUNT_STATUS_PATH}?foo=1`, {
					method: 'GET',
					headers: fixture.create_session_headers()
				});
				assert.strictEqual(res.status, 200);
			}
		);

		test('rpc GET: duplicated method and id keys take the first occurrence', async () => {
			const fixture = await setup_test();
			const method = account_verify_action_spec.method;
			// First-wins dispatches `account_verify` with id 7; a last-wins
			// reader dispatches the missing method (method_not_found) with id 8.
			const res = await fixture.transport(
				`${rpc_path}?method=${method}&method=definitely_missing_method&id=7&id=8`,
				{ method: 'GET', headers: fixture.create_session_headers() }
			);
			assert.strictEqual(res.status, 200);
			assert.strictEqual(
				res.headers.get('cache-control'),
				RPC_GET_CACHE_CONTROL_EXPECTED,
				'a GET read is no-store'
			);
			const body = (await res.json()) as { id: unknown; result?: unknown };
			assert.strictEqual(body.id, 7, 'first id occurrence must win');
			assert.ok(body.result !== undefined, 'first method occurrence must dispatch');
		});

		test('rpc GET: the handler refusal is no-store too', async () => {
			const fixture = await setup_test();
			const res = await fixture.transport(`${rpc_path}?id=1`, {
				method: 'GET',
				headers: fixture.create_session_headers()
			});
			assert.strictEqual(res.status, 400);
			assert.strictEqual(
				res.headers.get('cache-control'),
				RPC_GET_CACHE_CONTROL_EXPECTED,
				'a missing-method refusal is no-store'
			);
		});

		for (const { method } of [account_verify_action_spec, role_grant_offer_list_action_spec]) {
			test(`rpc: every empty params is the no-arg call: ${method}`, async () => {
				const fixture = await setup_test();
				const calls: Array<[label: string, url: string, init: RequestInit]> = [
					...[undefined, '{}', 'null'].map((params): [string, string, RequestInit] => [
						`GET params ${params ?? 'absent'}`,
						`${rpc_path}?method=${method}&id=1${params === undefined ? '' : `&params=${encodeURIComponent(params)}`}`,
						{ method: 'GET', headers: fixture.create_session_headers() }
					]),
					...[undefined, '{}'].map((params): [string, string, RequestInit] => [
						`POST params ${params ?? 'absent'}`,
						rpc_path,
						{
							method: 'POST',
							headers: fixture.create_session_headers({ 'content-type': 'application/json' }),
							body: create_rpc_request_text(method, params, 1)
						}
					])
				];
				for (const [label, url, init] of calls) {
					const res = await fixture.transport(url, init);
					const text = await res.text();
					assert.strictEqual(res.status, 200, `${label}: ${text}`);
					assert.property(JSON.parse(text), 'result', label);
				}
			});
		}

		test_if(
			requires(capabilities, ['fact_serving_admin_hash']),
			'bare-hash facts: unknown query key → 400 invalid_query_params, even anonymous',
			async () => {
				const fixture = await setup_test();
				// Authed admin (the keeper): the strict query schema refuses the
				// unknown key before the handler can 404 the missing fact.
				const as_admin = await fixture.transport(`/api/facts/${MISSING_HASH}?foo=1`, {
					method: 'GET',
					headers: fixture.create_session_headers()
				});
				assert.strictEqual(as_admin.status, 400);
				const body = (await as_admin.json()) as { error?: string };
				assert.strictEqual(body.error, ERROR_INVALID_QUERY_PARAMS);

				// Anonymous: query validation precedes the 401 guard (phase
				// order), with the clean anonymous request as the 401 control.
				const anon = fixture.fresh_transport();
				const anon_bad = await anon(`/api/facts/${MISSING_HASH}?foo=1`, { method: 'GET' });
				assert.strictEqual(anon_bad.status, 400);
				const anon_clean = await anon(`/api/facts/${MISSING_HASH}`, { method: 'GET' });
				assert.strictEqual(anon_clean.status, 401);
			}
		);

		test_if(
			requires(capabilities, ['fact_serving_admin_hash']),
			'bare-hash facts: duplicated acting takes the first occurrence; malformed acting → 400',
			async () => {
				const fixture = await setup_test();
				// First occurrence is the keeper's real actor; the second is
				// garbage. First-wins passes the query phase and reaches the
				// handler's masked 404 (the hash references nothing) — a
				// derived-serde extractor would 400 the duplication instead.
				const dup = await fixture.transport(
					`/api/facts/${MISSING_HASH}?acting=${fixture.actor.id}&acting=not-a-uuid`,
					{ method: 'GET', headers: fixture.create_session_headers() }
				);
				assert.strictEqual(dup.status, 404, 'duplicated acting must resolve first-wins');

				// A malformed single acting is refused at the query phase.
				const bad = await fixture.transport(`/api/facts/${MISSING_HASH}?acting=not-a-uuid`, {
					method: 'GET',
					headers: fixture.create_session_headers()
				});
				assert.strictEqual(bad.status, 400);
				const body = (await bad.json()) as { error?: string };
				assert.strictEqual(body.error, ERROR_INVALID_QUERY_PARAMS);
			}
		);
	});
};
