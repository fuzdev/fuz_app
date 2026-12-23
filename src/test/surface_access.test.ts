/**
 * What the surface snapshots must not lose unnoticed, stated by hand: who may
 * call each action and route (the auth axes, the roles, the credential types,
 * the scope a narrowed token needs, the rate limit class, and whether it
 * mutates), and which fields are marked sensitive. `gro gen` rewrites the
 * snapshots, so a gate dropped by mistake could pass as one line of a long
 * generated diff; here it fails until its row is edited.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import type { RouteAuth } from '#lib/http/auth_shape.ts';

import { build_surface_snapshot } from './surface_snapshots.ts';
import {
	COMMITTED_SURFACE_NAMES,
	committed_surface_source,
	type CommittedSurfaceName
} from './surface_test_helpers.ts';

/** The rows of each snapshot, in its order. A role, credential or scope left out is not required. */
const ACCESS: Record<CommittedSurfaceName, Record<string, string>> = {
	account: {
		account_verify: 'account required, actor none, rate none',
		account_session_list: 'account required, actor none, rate none',
		account_session_revoke:
			'account required, actor none, credential session, rate account, mutates',
		account_session_revoke_all:
			'account required, actor none, credential session, rate account, mutates',
		account_token_create: 'account required, actor none, credential session, rate account, mutates',
		account_token_list: 'account required, actor none, rate none',
		account_token_revoke: 'account required, actor none, credential session, rate account, mutates'
	},
	admin: {
		admin_account_list: 'account required, actor required, role admin, rate account',
		admin_session_list: 'account required, actor required, role admin, rate account',
		admin_session_revoke_all: 'account required, actor required, role admin, rate account, mutates',
		admin_token_revoke_all: 'account required, actor required, role admin, rate account, mutates',
		audit_log_list: 'account required, actor required, role admin, rate account',
		audit_log_role_grant_history: 'account required, actor required, role admin, rate account',
		invite_create: 'account required, actor required, role admin, rate account, mutates',
		invite_list: 'account required, actor required, role admin, rate account',
		invite_delete: 'account required, actor required, role admin, rate account, mutates',
		// no role or credential: the handler asks for a session to delete one's own account,
		// and for admin to delete another
		account_delete: 'account required, actor required, rate account, mutates',
		account_purge:
			'account required, actor required, role keeper, credential daemon_token, rate account, mutates',
		account_undelete: 'account required, actor required, role admin, rate account, mutates',
		account_lockout_clear: 'account required, actor required, role admin, rate account, mutates',
		app_settings_get: 'account required, actor required, role admin, rate none',
		app_settings_update: 'account required, actor required, role admin, rate account, mutates'
	},
	role_grant_offer: {
		role_grant_offer_create:
			'account required, actor required, credential session, rate account, mutates',
		role_grant_offer_accept:
			'account required, actor required, credential session, rate account, mutates',
		role_grant_offer_decline: 'account required, actor required, rate account, mutates',
		role_grant_offer_retract: 'account required, actor required, rate account, mutates',
		role_grant_offer_list: 'account required, actor required, rate none',
		role_grant_offer_history: 'account required, actor required, rate none',
		role_grant_revoke: 'account required, actor required, role admin, rate account, mutates',
		role_grant_assign: 'account required, actor required, role admin, rate account, mutates'
	},
	self_service_role: {
		self_service_role_set:
			'account required, actor required, credential session, rate account, mutates'
	},
	actor_lookup: {
		actor_lookup: 'account required, actor none, rate account'
	},
	actor_search: {
		actor_search: 'account required, actor none, rate account'
	},
	account_routes: {
		'POST /login': 'account none, actor none, rate both, mutates',
		'POST /logout': 'account required, actor none, credential session, rate none, mutates',
		'POST /password': 'account required, actor none, credential session, rate both, mutates',
		'GET /status': 'account none, actor none, rate none',
		'POST /signup': 'account none, actor none, rate both, mutates',
		'POST /bootstrap': 'account none, actor none, rate ip, mutates'
	},
	admin_routes: {
		'GET /api/surface':
			'account required, actor required, role admin, scope surface:app_surface, rate none',
		'GET /audit/stream':
			'account required, actor required, role admin, credential session, scope surface:audit_stream, rate none'
	},
	db_routes: {
		'GET /health':
			'account required, actor required, role keeper, credential daemon_token, rate none',
		'GET /tables':
			'account required, actor required, role keeper, credential daemon_token, rate none',
		'GET /tables/:name':
			'account required, actor required, role keeper, credential daemon_token, rate none',
		'DELETE /tables/:name/rows/:id':
			'account required, actor required, role keeper, credential daemon_token, rate none, mutates'
	},
	common_routes: {
		'GET /health': 'account none, actor none, rate none',
		'GET /ready': 'account none, actor none, rate none',
		'GET /api/server/status': 'account required, actor none, rate none',
		// no account: the handler answers by whether the caller can see the cell
		'GET /api/cells/:cell_id/facts/:hash': 'account none, actor none, rate none',
		'GET /api/facts/:hash':
			'account required, actor required, role admin, scope surface:fact_bare, rate none'
	}
};

/** The sensitive fields of each entry that has one, at their paths in it. */
const SENSITIVE: Record<string, Array<string>> = {
	actor_search: ['personal input_schema.query'],
	'POST /login': ['secret input_schema.password'],
	'POST /password': ['secret input_schema.current_password', 'secret input_schema.new_password'],
	'POST /signup': ['secret input_schema.password'],
	'POST /bootstrap': ['secret input_schema.token', 'secret input_schema.password']
};

/** An entry's gates as `ACCESS` writes them. */
const describe_access = (auth: RouteAuth, rate_limit: string | null, mutates: boolean): string => {
	const { account, actor, roles, credential_types, required_scope, ...rest } = auth;
	assert.deepStrictEqual(rest, {}, 'an auth field `ACCESS` has no words for');
	return [
		`account ${account}`,
		`actor ${actor}`,
		roles && `role ${roles.join(' or ')}`,
		credential_types && `credential ${credential_types.join(' or ')}`,
		required_scope !== undefined && `scope ${required_scope}`,
		`rate ${rate_limit ?? 'none'}`,
		mutates && 'mutates'
	]
		.filter((part) => typeof part === 'string')
		.join(', ');
};

/** Every node of an entry's schemas with a `sensitivity`, as `secret input_schema.password`. */
const find_sensitive = (value: unknown, path: ReadonlyArray<string> = []): Array<string> => {
	if (value === null || typeof value !== 'object') return [];
	const found = Object.entries(value).flatMap(([key, v]) =>
		find_sensitive(v, key === 'properties' ? path : [...path, key])
	);
	const { sensitivity } = value as { sensitivity?: unknown };
	return typeof sensitivity === 'string' ? [`${sensitivity} ${path.join('.')}`, ...found] : found;
};

describe('surface access', () => {
	test('the sensitive fields are the ones stated', () => {
		const sensitive = COMMITTED_SURFACE_NAMES.flatMap((name) => {
			const {
				methods = [],
				events = [],
				routes = []
			} = build_surface_snapshot(committed_surface_source(name));
			return [
				...methods.map((m) => [m.name, find_sensitive(m)] as const),
				...events.map((e) => [e.method, find_sensitive(e)] as const),
				...routes.map((r) => [`${r.method} ${r.path}`, find_sensitive(r)] as const)
			].filter(([, fields]) => fields.length > 0);
		});
		assert.deepStrictEqual(sensitive, Object.entries(SENSITIVE));
	});

	for (const name of COMMITTED_SURFACE_NAMES) {
		test(`${name} is gated as stated`, () => {
			const { methods = [], routes = [] } = build_surface_snapshot(committed_surface_source(name));
			const entries = [
				...methods.map((m) => [m.name, describe_access(m.auth, m.rate_limit_key, m.side_effects)]),
				...routes.map((r) => [
					`${r.method} ${r.path}`,
					describe_access(r.auth, r.rate_limit_key, r.is_mutation)
				])
			];
			// as entries, so a duplicate and the order count
			assert.deepStrictEqual(entries, Object.entries(ACCESS[name]));
		});
	}
});
