import './assert_dev_env.ts';

/**
 * Hono test apps whose auth context is preset, one per auth level, for the
 * adversarial suites. They run a route's gates and handler on stub deps, without
 * the auth middleware or a database.
 *
 * @module
 */

import { Hono } from 'hono';
import { Logger } from '@fuzdev/fuz_util/log.ts';

import { apply_route_specs, type RouteSpec } from '../http/route_spec.ts';
import { get_request_path } from '../http/request_target.ts';
import { format_route_key } from '../http/surface_query.ts';
import { is_public_auth, type RouteAuth } from '../http/auth_shape.ts';
import {
	BUILTIN_CREDENTIAL_TYPES,
	CREDENTIAL_TYPE_DAEMON_TOKEN,
	CREDENTIAL_TYPE_SESSION,
	type BuiltinCredentialType
} from '../auth/credential_type_schema.ts';
import { ROLE_KEEPER } from '../auth/role_schema.ts';
import { fuz_auth_guard_resolver } from '../auth/auth_guard_resolver.ts';
import {
	REQUEST_CONTEXT_KEY,
	create_fuz_authorization_handler,
	type RequestContext
} from '../auth/request_context.ts';
import {
	RESOLVED_AUTH_KEY,
	TEST_CONTEXT_PRESET,
	TEST_CONTEXT_PRESET_KEY
} from '../hono_context.ts';
import { create_test_resolved_auth } from './resolved_auth.ts';
import { assert_skip_entries_known } from './integration_helpers.ts';
import { create_stub_db } from './stubs.ts';
import { create_sse_stream } from '../realtime/sse.ts';
import { flush_request_effects } from '../http/pending_effects.ts';
import { create_test_context } from './entities.ts';
import { InboundBytesBudget } from '../http/inbound_budget.ts';

/**
 * The header on the answer to a request no route matched, which tells it from a
 * handler's own 404. `testing/attack_surface.ts` reads it by a copy of this name.
 */
const ROUTE_NOT_REGISTERED_HEADER = 'x-fuz-test-route-not-registered';

/**
 * Create a Hono app over route specs, each request carrying `auth_ctx` as its
 * auth, or none. A request's pending and post-commit effects are flushed before
 * its response returns, as in `create_test_app`.
 *
 * @param credential_type - the channel `auth_ctx` came on, `'session'` by default. Ignored without an `auth_ctx`.
 */
export const create_test_app_from_specs = (
	route_specs: Array<RouteSpec>,
	auth_ctx?: RequestContext,
	credential_type?: BuiltinCredentialType
): Hono => {
	// routes on the raw path, as the assembled server does
	const app = new Hono({ getPath: get_request_path });
	const db = create_stub_db();
	const log = new Logger('test', { level: 'off' });
	app.use('/*', async (c, next) => {
		const pending_effects: Array<Promise<void>> = [];
		const post_commit_effects: Array<() => void | Promise<void>> = [];
		c.set('pending_effects', pending_effects);
		c.set('post_commit_effects', post_commit_effects);
		if (auth_ctx) {
			c.set(
				RESOLVED_AUTH_KEY,
				create_test_resolved_auth({
					credential_type: credential_type ?? CREDENTIAL_TYPE_SESSION,
					account: auth_ctx.account
				})
			);
			c.set(REQUEST_CONTEXT_KEY, auth_ctx);
			c.set(TEST_CONTEXT_PRESET_KEY, TEST_CONTEXT_PRESET);
		}
		try {
			await next();
		} finally {
			await flush_request_effects(pending_effects, post_commit_effects, log);
		}
	});
	app.notFound((c) => c.text('404 Not Found', 404, { [ROUTE_NOT_REGISTERED_HEADER]: '1' }));
	apply_route_specs(app, route_specs, fuz_auth_guard_resolver, log, db, {
		// preset request contexts skip the reconfirm, so nothing to record
		record_role_snapshot_refusal: null,
		inbound_budget: new InboundBytesBudget(),
		authorize: create_fuz_authorization_handler({ db }, log),
		open_sse: create_sse_stream
	});
	return app;
};

/** A Hono app for each auth level, over the same routes. */
export interface AuthTestApps {
	/** Carries no auth. */
	public: Hono;
	/** A session whose actor holds no role. */
	authed: Hono;
	/** The keeper on a daemon token, the `'daemon_token'` app of `by_credential_type`. */
	keeper: Hono;
	/** An app per builtin credential type, each holding the keeper role alone. */
	by_credential_type: Map<BuiltinCredentialType, Hono>;
	/** A session app per role, holding that role alone. */
	by_role: Map<string, Hono>;
}

/**
 * Create the apps of `AuthTestApps` over the same route specs.
 *
 * @param roles - every role to build a `by_role` app for
 */
export const create_auth_test_apps = (
	route_specs: Array<RouteSpec>,
	roles: Array<string>
): AuthTestApps => {
	const by_role = new Map<string, Hono>();
	for (const role of roles) {
		by_role.set(role, create_test_app_from_specs(route_specs, create_test_context([{ role }])));
	}
	const by_credential_type = new Map<BuiltinCredentialType, Hono>(
		BUILTIN_CREDENTIAL_TYPES.map((credential_type) => [
			credential_type,
			create_test_app_from_specs(
				route_specs,
				create_test_context([{ role: ROLE_KEEPER }]),
				credential_type
			)
		])
	);
	return {
		public: create_test_app_from_specs(route_specs),
		authed: create_test_app_from_specs(route_specs, create_test_context()),
		keeper: by_credential_type.get(CREDENTIAL_TYPE_DAEMON_TOKEN)!,
		by_credential_type,
		by_role
	};
};

/**
 * Select the app whose auth a route admits.
 *
 * - A public route gets `public`.
 * - A route whose credential gate leaves out `'session'` gets the app of the first
 *   of `BUILTIN_CREDENTIAL_TYPES` it admits. Those apps hold the keeper role alone.
 * - Any other route gets the app of the first role it lists, or `authed` when it
 *   lists none.
 *
 * @throws Error when it picks by role and the first role listed has no app in
 *   `by_role`, even when a later one does
 * @throws Error when a gate without `'session'` admits no builtin credential type,
 *   or comes with roles that leave out keeper
 */
export const select_auth_app = (apps: AuthTestApps, auth: RouteAuth): Hono => {
	if (is_public_auth(auth)) return apps.public;
	const credential_types = auth.credential_types;
	if (credential_types?.length && !credential_types.includes(CREDENTIAL_TYPE_SESSION)) {
		const channel = BUILTIN_CREDENTIAL_TYPES.find((t) => credential_types.includes(t));
		const app = channel === undefined ? undefined : apps.by_credential_type.get(channel);
		const roles = auth.roles;
		if (app && (!roles?.length || roles.includes(ROLE_KEEPER))) return app;
		throw new Error(
			`No test app for credential types '${credential_types.join("', '")}'${
				roles?.length ? ` with roles '${roles.join("', '")}'` : ''
			} — the channel apps hold the '${ROLE_KEEPER}' role, and only the session channel has per-role apps`
		);
	}
	if (auth.roles?.length) {
		const role = auth.roles[0]!;
		const app = apps.by_role.get(role);
		if (!app) throw new Error(`No test app for role '${role}' — is it in the roles array?`);
		return app;
	}
	return apps.authed;
};

/**
 * Create the predicate for a suite's `skip_routes` option: whether a route's
 * `'METHOD /path'` is listed.
 *
 * @param owner - the suite the option belongs to, for the error message
 * @param skip_routes - the option's value, `undefined` to skip nothing
 * @param routes - every route on the surface the suite runs against
 * @throws Error when an entry names no route in `routes`
 */
export const create_route_skip_filter = (
	owner: string,
	skip_routes: Array<string> | undefined,
	routes: ReadonlyArray<{ method: string; path: string }>
): ((route: { method: string; path: string }) => boolean) => {
	const skip_set = new Set(skip_routes);
	assert_skip_entries_known(
		owner,
		'skip_routes',
		skip_set,
		new Set(routes.map(format_route_key)),
		'a route on the surface'
	);
	return (route) => skip_set.has(format_route_key(route));
};
