import './assert_dev_env.ts';

/**
 * Auth test app factories for adversarial testing.
 *
 * Creates Hono test apps at each auth level (public, authenticated, keeper,
 * per-role) for use in adversarial auth enforcement and input validation tests.
 *
 * @module
 */

import { Hono } from 'hono';
import { Logger } from '@fuzdev/fuz_util/log.ts';

import { apply_route_specs, type RouteSpec } from '../http/route_spec.ts';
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
 * Create a Hono test app from route specs with optional auth context. Each
 * request's pending and post-commit effects are flushed before its response
 * returns, as `create_test_app` awaits them.
 *
 * @param route_specs - the route specs to register
 * @param auth_ctx - optional request context to inject via middleware
 * @param credential_type - optional credential type (default: `'session'` when `auth_ctx` provided)
 */
export const create_test_app_from_specs = (
	route_specs: Array<RouteSpec>,
	auth_ctx?: RequestContext,
	credential_type?: BuiltinCredentialType
): Hono => {
	const app = new Hono();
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
		// flushed as the server's pending-effects layer flushes them, and awaited
		// as `await_pending_effects: true` awaits them, so a handler's effects
		// run within the request that queued them
		try {
			await next();
		} finally {
			await flush_request_effects(pending_effects, post_commit_effects, log);
		}
	});
	apply_route_specs(app, route_specs, fuz_auth_guard_resolver, log, db, {
		// preset request contexts skip the reconfirm, so nothing to record
		record_role_snapshot_refusal: null,
		inbound_budget: new InboundBytesBudget(),
		authorize: create_fuz_authorization_handler({ db }),
		open_sse: create_sse_stream
	});
	return app;
};

/** Pre-built Hono apps for each auth level, shared across adversarial test suites. */
export interface AuthTestApps {
	public: Hono;
	authed: Hono;
	keeper: Hono;
	/**
	 * One authenticated app per builtin credential type, each holding the
	 * keeper role — the channel axis, where `by_role` is the authority axis.
	 *
	 * A credential gate is pre-authorization, so probing it needs an app on a
	 * channel the route refuses, and proving a gated route still works needs
	 * one on a channel it admits. `keeper` is the `'daemon_token'` entry of
	 * this map, not a second app.
	 */
	by_credential_type: Map<BuiltinCredentialType, Hono>;
	by_role: Map<string, Hono>;
}

/**
 * Create one Hono test app per auth level.
 *
 * @param route_specs - the route specs to register
 * @param roles - all roles in the app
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
 * Select the Hono test app with correct auth for a route.
 *
 * The credential channel is decided first, because the channel gate is
 * pre-authorization: an app whose credential the route refuses never reaches
 * the role gate, so a role-correct app on the wrong channel answers
 * `credential_type_required`, and a "correct auth passes guard" case reads it
 * as a failure of the role gate that never ran.
 *
 * A gate admitting `'session'` falls through to the `by_role` /
 * `authed` apps, which carry that channel. Any other gate leaves the
 * `by_credential_type` app as the only candidate — those hold the keeper
 * role, which is why a route pairing a non-session channel with some *other*
 * role has no app and says so.
 *
 * @throws Error if `auth.roles` names a role not present in `apps.by_role` —
 *   surfaces a missing entry in the `roles` array passed to
 *   `create_auth_test_apps`.
 * @throws Error if the route pairs a non-session channel with a role the
 *   channel apps don't hold. Silently handing back a session app would turn
 *   every case on the route into a misattributed 403.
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
		// Multi-role disjunction: any of the named roles admits the caller.
		// Tests pick the first role's app; consumers wanting per-role coverage
		// should hit each role's app explicitly.
		const role = auth.roles[0]!;
		const app = apps.by_role.get(role);
		if (!app) throw new Error(`No test app for role '${role}' — is it in the roles array?`);
		return app;
	}
	return apps.authed;
};

/**
 * Build the skip predicate an adversarial suite applies from its
 * `skip_routes` option — routes named in `'METHOD /path'` form, the surface
 * key. `undefined` skips nothing.
 *
 * @param owner - the suite the option belongs to, for the error message
 * @param skip_routes - the suite's `skip_routes`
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
