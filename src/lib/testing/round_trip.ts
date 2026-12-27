import './assert_dev_env.ts';

/**
 * Schema-driven round-trip validation test suite.
 *
 * For every route of the surface, generates a valid request and validates the
 * response against the route's declared output or error schemas.
 *
 * The tests share one fixture, so they don't each pay for a bootstrap. A generated
 * mutation called as the authed account runs on a fresh account
 * (`round_trip_uses_fresh_account`), since a logout or a self-delete would end the shared
 * account's credential.
 *
 * @module
 */

import { describe, test, beforeAll, assert } from 'vitest';

import { check_db_invariants_and_close_after_all } from './db_invariants.ts';

import { ROLE_ADMIN } from '../auth/role_schema.ts';
import { format_route_key } from '../http/surface_query.ts';
import { ERROR_CREDENTIAL_TYPE_REQUIRED } from '../http/error_schemas.ts';
import { needs_actor, input_schema_declares_acting } from '../http/auth_shape.ts';
import type { TestAccount } from './test_app.ts';
import {
	assert_response_matches_spec,
	assert_skip_entries_known,
	test_or_skip,
	is_credential_type_refusal,
	is_unauthenticated_refusal,
	pick_auth_headers,
	pick_auth_principal,
	round_trip_uses_fresh_account,
	to_principal_headers,
	to_principal_transport,
	type AuthPrincipal
} from './integration_helpers.ts';
import {
	resolve_valid_path,
	generate_valid_body,
	to_route_content_type,
	type RouteParamValues
} from './schema_generators.ts';
import type { SetupTest, TestFixture } from './cross_backend/setup.ts';
import type { AppSurfaceSpec } from '../http/surface.ts';
import type { RouteSpec } from '../http/route_spec.ts';

/** Options for `describe_round_trip_validation`. */
export interface RoundTripTestOptions {
	/**
	 * Builds the fixture. Called once, in `beforeAll`, for the fixture every route's test
	 * shares.
	 */
	setup_test: SetupTest;
	surface_source: AppSurfaceSpec;
	/**
	 * Routes to skip, in `'METHOD /path'` format, each registered as a skipped
	 * test. An entry naming no route on the surface, or a `raw_body` route
	 * (skipped already), throws at collection.
	 *
	 * A route that admits `'api_token'` alone goes here, since no principal sends one.
	 */
	skip_routes?: Array<string>;
	/**
	 * Bodies to send in place of generated ones (`'METHOD /path'` → body). A key naming no
	 * route is ignored. On a route that needs an actor, an `acting` given here doesn't pick
	 * it: the test sends the principal's own.
	 */
	input_overrides?: ReadonlyMap<string, Record<string, unknown>>;
	/**
	 * Path param values for specific routes (`'METHOD /path'` → param name →
	 * value), used before the generated ones — needed for a `{re}` param whose
	 * pattern refuses the generated value. See `RouteParamValues`.
	 */
	param_values?: RouteParamValues;
	/**
	 * Requests that must answer a 2xx whose body the route's `output` accepts, for routes
	 * whose params or body must name existing rows. Generated ids name none, so the
	 * generated request reaches only an error.
	 *
	 * Maps `'METHOD /path'` to a function that seeds what the request needs and returns
	 * its `url` and `body`. Without a `url` the generated path is sent, and without a
	 * `body` none is. `acting` isn't added. The requests go out one after another in a
	 * single test, on the shared accounts, so one that ends a session breaks those after
	 * it. A key naming no route fails that test.
	 */
	success_fixtures?: Map<
		string,
		(fixture: TestFixture) => Promise<{ url?: string; body?: Record<string, unknown> }>
	>;
}

/**
 * Assert that a response doesn't refuse the credential its request carried, the REST twin
 * of `assert_rpc_authenticated`. Every other answer passes, and so does any answer to the
 * `'public'` principal.
 *
 * - A 401 whose `error` is `authentication_required`, or that has none, fails
 *   (`is_unauthenticated_refusal`). The credential stopped working, most often because an
 *   earlier request ended it. A 401 with another reason is the handler's own answer.
 * - A 403 `credential_type_required` fails (`is_credential_type_refusal`). A route that
 *   admits `'api_token'` alone answers it too, since no principal sends one.
 *
 * @param route_key - the route, as `METHOD /path`, for the message
 * @param body - the parsed response body, or `undefined` when not JSON
 * @throws AssertionError on either refusal
 */
export const assert_route_authenticated = (
	route_key: string,
	status: number,
	body: unknown,
	principal: AuthPrincipal
): void => {
	if (principal === 'public') return;
	const reason =
		body !== null && typeof body === 'object' ? (body as { error?: unknown }).error : undefined;
	if (is_credential_type_refusal(status, reason)) {
		assert.fail(
			`${route_key} answered 403 ${ERROR_CREDENTIAL_TYPE_REQUIRED} to the ${principal}` +
				` principal — the principal was picked because the route's auth admits its` +
				` credential type, so the credential never arrived as sent`
		);
	}
	if (!is_unauthenticated_refusal(status, reason)) return;
	assert.fail(
		`${route_key} answered 401 (${JSON.stringify(reason ?? null)}) to the ${principal}` +
			` principal's credential — the request carried a credential its auth admits,` +
			` so a 401 here means that credential stopped working`
	);
};

/**
 * Register a test per route that sends one generated request, as the principal
 * `pick_auth_principal` picks, and validates the response against the route's schemas.
 *
 * A declared error passes too, unless it refuses the credential
 * (`assert_route_authenticated`), and so does a 500 `internal_error` or a 503
 * `service_unavailable`, declared or not. So a route whose generated ids name no row is
 * checked on its error alone: give it a `success_fixtures` entry. The 403 of a route whose
 * role the keeper lacks passes too, its handler never reached. No query is generated but
 * `acting`, so a route that requires another query param is checked on its 400.
 *
 * `raw_body` routes and `skip_routes` entries register as skipped tests, and a
 * route that answers an SSE stream skips at run time.
 *
 * @throws Error at collection when a `skip_routes` entry names no route on
 *   the surface, or names a `raw_body` route
 */
export const describe_round_trip_validation = (options: RoundTripTestOptions): void => {
	const describe_time_specs = options.surface_source.route_specs;
	const route_error_maps = options.surface_source.route_error_maps;
	const skip_set = new Set(options.skip_routes);
	assert_skip_entries_known(
		'describe_round_trip_validation',
		'skip_routes',
		skip_set,
		new Set(describe_time_specs.map(format_route_key)),
		'a route on the surface'
	);
	// a `raw_body` route has no JSON body to synthesize or assert, so the spec's
	// marker skips it and consumers needn't list it
	const driven_specs: Array<RouteSpec> = [];
	const skipped_specs: Array<{ spec: RouteSpec; reason: string }> = [];
	for (const spec of describe_time_specs) {
		const route_key = format_route_key(spec);
		if (spec.raw_body) {
			if (skip_set.has(route_key)) {
				throw new Error(
					`describe_round_trip_validation: skip_routes names '${route_key}', which is ` +
						'redundant — the suite skips raw_body routes itself'
				);
			}
			skipped_specs.push({ spec, reason: 'raw_body: no JSON body to synthesize or assert' });
		} else if (skip_set.has(route_key)) {
			skipped_specs.push({ spec, reason: 'in skip_routes' });
		} else {
			driven_specs.push(spec);
		}
	}

	describe('round-trip validation', () => {
		let fixture: TestFixture;
		// `fixture` is unassigned until `beforeAll` runs, which the check allows for
		check_db_invariants_and_close_after_all(() => fixture);
		let authed_account: TestAccount;
		let admin_account: TestAccount;

		beforeAll(async () => {
			fixture = await options.setup_test();
			authed_account = await fixture.create_account({
				username: 'round_trip_authed',
				roles: []
			});
			admin_account = await fixture.create_account({
				username: 'round_trip_admin',
				roles: [ROLE_ADMIN]
			});
		});

		// the actor id of the account the principal calls as, `null` for a public route
		const to_acting_actor_id = (principal: AuthPrincipal, authed: TestAccount): string | null => {
			switch (principal) {
				case 'public':
					return null;
				case 'admin':
					return admin_account.actor.id;
				case 'authed':
					return authed.actor.id;
				case 'daemon_token':
				case 'keeper':
					return fixture.actor.id;
			}
		};

		for (const { spec, reason } of skipped_specs) {
			test.skip(`${spec.method} ${spec.path} produces schema-valid response (${reason})`, () => {});
		}

		test.for(driven_specs)('$method $path produces schema-valid response', async (spec, ctx) => {
			const route_key = format_route_key(spec);

			const url = resolve_valid_path(spec.path, spec.params, options.param_values?.[route_key]);

			const override = options.input_overrides?.get(route_key);
			let body = override ?? generate_valid_body(spec.input);

			const principal = pick_auth_principal(spec.auth);
			const authed = round_trip_uses_fresh_account(principal, spec.method !== 'GET')
				? await fixture.create_account({ roles: [] })
				: authed_account;
			const headers = to_principal_headers(principal, fixture, authed, admin_account);

			// sent explicitly where the route declares it, in `query` or in `input`
			let request_url = url;
			const acting_id = needs_actor(spec.auth) ? to_acting_actor_id(principal, authed) : null;
			if (acting_id !== null) {
				if (spec.query && input_schema_declares_acting(spec.query)) {
					request_url = `${url}${url.includes('?') ? '&' : '?'}acting=${acting_id}`;
				} else if (input_schema_declares_acting(spec.input) && body) {
					body = { ...body, acting: acting_id };
				}
			}

			const request_init: RequestInit = {
				method: spec.method,
				headers: { ...headers, 'content-type': to_route_content_type(spec) },
				...(body ? { body: JSON.stringify(body) } : {})
			};

			const res = await to_principal_transport(principal, fixture)(request_url, request_init);

			if (res.headers.get('Content-Type')?.includes('text/event-stream')) {
				await res.body?.cancel();
				ctx.skip('answered an SSE stream, which has no JSON body to validate');
				return;
			}

			try {
				if (res.status === 401 || res.status === 403) {
					const body: unknown = await res
						.clone()
						.json()
						.catch(() => undefined);
					assert_route_authenticated(route_key, res.status, body, principal);
				}
				await assert_response_matches_spec(
					describe_time_specs,
					spec.method,
					url,
					res,
					route_error_maps
				);
			} catch (e) {
				throw new Error(
					`Round-trip validation failed for ${route_key} (status ${res.status}): ${
						(e as Error).message
					}`
				);
			}
		});

		const success_fixtures = options.success_fixtures;
		test_or_skip(
			'declared success fixtures produce schema-valid success bodies',
			success_fixtures?.size ? null : 'no success_fixtures declared',
			async () => {
				for (const [route_key, build] of success_fixtures ?? []) {
					const space = route_key.indexOf(' ');
					const method = route_key.slice(0, space);
					const path = route_key.slice(space + 1);
					const spec = describe_time_specs.find((s) => s.method === method && s.path === path);
					assert.ok(spec, `success_fixtures references unknown route '${route_key}'`);

					const seeded = await build(fixture);
					const url =
						seeded.url ??
						resolve_valid_path(spec.path, spec.params, options.param_values?.[route_key]);
					const body = seeded.body;
					const headers = pick_auth_headers(spec, fixture, authed_account, admin_account);

					const transport = to_principal_transport(pick_auth_principal(spec.auth), fixture);
					const res = await transport(url, {
						method: spec.method,
						headers: { ...headers, 'content-type': to_route_content_type(spec) },
						...(body ? { body: JSON.stringify(body) } : {})
					});

					try {
						assert.ok(
							res.ok,
							`success fixture expected a 2xx response, got status ${res.status}: ${await res
								.clone()
								.text()
								.catch(() => '<unreadable>')}`
						);
						await assert_response_matches_spec(
							describe_time_specs,
							spec.method,
							url,
							res,
							route_error_maps
						);
					} catch (e) {
						throw new Error(
							`Round-trip success-fixture failed for ${route_key} (status ${res.status}): ${
								(e as Error).message
							}`
						);
					}
				}
			}
		);
	});
};
