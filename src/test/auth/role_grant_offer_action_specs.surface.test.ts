/**
 * The role_grant_offer domain's surface, held to the one captured in
 * `fixtures/surface/role_grant_offer.json`: the RPC and WS entries of the
 * methods, the notifications as event specs, and the diagnostics. Equal as
 * JSON apart from the declared moves, each applied to the capture here:
 *
 * - the offer's `scope_kind` is a `ScopeKindName` or `null` on every output
 *   side, so its node gains the grammar's `maxLength` and `pattern`
 * - the offer's timestamps are `Timestamp`s, so each node gains
 *   `format: 'date-time'` and the `iso_datetime` `pattern`, the nullable ones
 *   as an `anyOf` with `null`
 * - the revokee's notification is renamed from `role_grant_revoke`, the admin
 *   action's method, to `role_grant_revoked`, and its params gain a required
 *   `scope_kind`, beside `scope_id`
 * - the `check` that pairs `scope_kind` with `scope_id` on the create and
 *   assign inputs has no JSON Schema form, an `info` diagnostic on each
 * - the WS endpoint lists the role_grant_offer notifications after the
 *   actions, as `remote_notification` methods
 * - the supersede notification's `reason` trades `scope_destroyed`, which no
 *   spine sends, for `account_deleted`, and its description names both parties
 * - the offer's `superseded_at` description names every cascade that sets it
 * - `role_grant_offer_decline` and `role_grant_offer_retract` declare
 *   `rate_limit: 'account'`, where the captured ones declared none
 * - `role_grant_revoke`'s description names the re-check of the revokee's
 *   outgoing offers and the `revoked_with` cascade
 * - `role_grant_offer_create`'s, `role_grant_offer_accept`'s and
 *   `role_grant_assign`'s descriptions name the scope rules: the kind is one
 *   the role applies at, and the scope exists
 *
 * @module
 */

import { describe, test, assert } from 'vitest';
import { readFileSync } from 'node:fs';

import { all_role_grant_offer_action_specs } from '#lib/auth/role_grant_offer_action_specs.ts';
import {
	role_grant_offer_notification_actions,
	role_grant_offer_notification_event_specs,
	role_grant_offer_supersede_action_spec,
	ROLE_GRANT_OFFER_SUPERSEDE_NOTIFICATION_METHOD,
	ROLE_GRANT_REVOKED_NOTIFICATION_METHOD
} from '#lib/auth/role_grant_offer_notifications.ts';
import { to_ws_actions, protocol_actions } from '#lib/actions/protocol.ts';
import type { ResolvedWsEndpointSpec } from '#lib/actions/ws_endpoint_spec.ts';
import { generate_app_surface, type AppSurfaceDiagnostic } from '#lib/http/surface.ts';
import { NAME_LENGTH_MAX, NAME_REGEX } from '#lib/auth/name_schema.ts';

import { with_timestamp_format } from '../surface_test_helpers.ts';

/** The offer's `superseded_at` description, as the schema now declares it. */
const SUPERSEDED_AT_DESCRIPTION =
	'ISO timestamp when a cascade ended this pending offer: a sibling accept, a revoke of the recipient’s grant of its role and scope, a revoke that left its grantor unable to confer it, the removal of either party’s account, or the teardown of its scope.';

const FIXTURE_PATH = new URL('../fixtures/surface/role_grant_offer.json', import.meta.url);

interface SurfaceCapture {
	rpc: Array<Record<string, unknown>>;
	ws: Array<Record<string, unknown>>;
	events: Array<{ method: string; params_schema: unknown }>;
	diagnostics: Array<AppSurfaceDiagnostic>;
}

const METHODS: ReadonlySet<string> = new Set(
	all_role_grant_offer_action_specs.map((s) => s.method)
);

const capture_surface = () => {
	const actions = all_role_grant_offer_action_specs.map((spec) => ({ spec, handler: () => null }));
	const ws_endpoint: ResolvedWsEndpointSpec = {
		path: '/ws',
		allowed_origins: [],
		actions: to_ws_actions(actions)
	};
	const surface = generate_app_surface({
		route_specs: [],
		middleware_specs: [],
		rpc_endpoints: [{ path: '/api/rpc', actions }],
		ws_endpoints: [ws_endpoint],
		event_specs: role_grant_offer_notification_event_specs
	});
	return surface;
};

/** The JSON Schema of `nullable(ScopeKindName)`, `ScopeKindName`'s with a `null` beside it. */
const NULLABLE_SCOPE_KIND = {
	anyOf: [
		{ type: 'string', maxLength: NAME_LENGTH_MAX, pattern: NAME_REGEX.source },
		{ type: 'null' }
	]
};

// declared: every offer's `scope_kind` node, a nullable string at capture,
// gains the grammar; the node is found by its form at capture
const with_strict_scope_kind = (value: unknown): unknown => {
	if (Array.isArray(value)) return value.map(with_strict_scope_kind);
	if (typeof value !== 'object' || value === null) return value;
	const out: Record<string, unknown> = {};
	for (const [key, child] of Object.entries(value)) {
		if (
			key === 'scope_kind' &&
			JSON.stringify((child as { type?: unknown }).type) === '["string","null"]'
		) {
			const { type: _, ...rest } = child as Record<string, unknown>;
			out[key] = { ...rest, ...NULLABLE_SCOPE_KIND };
		} else {
			out[key] = with_strict_scope_kind(child);
		}
	}
	return out;
};

// the offer's `superseded_at` description at capture
const HEAD_SUPERSEDED_AT_DESCRIPTION =
	'ISO timestamp when this offer was obsoleted by a sibling accept or by revoke of the resulting role_grant.';

// declared: every `superseded_at` node's description names every cascade
const with_superseded_at_description = (value: unknown): unknown => {
	if (Array.isArray(value)) return value.map(with_superseded_at_description);
	if (typeof value !== 'object' || value === null) return value;
	const out: Record<string, unknown> = {};
	for (const [key, child] of Object.entries(value)) {
		out[key] =
			key === 'description' && child === HEAD_SUPERSEDED_AT_DESCRIPTION
				? SUPERSEDED_AT_DESCRIPTION
				: with_superseded_at_description(child);
	}
	return out;
};

// the moved descriptions at capture, by method
const HEAD_DESCRIPTIONS: Record<string, string> = {
	role_grant_revoke:
		"Revoke an active role_grant on a target actor. Admin-only. Refuses the keeper account's global admin grant and the last active admin's. Supersedes any pending offers for the same (account, role, scope), and every pending offer the target actor made. Fires role_grant_revoke + role_grant_offer_supersede notifications.",
	role_grant_offer_create:
		"Offer a role_grant to another account. Admin-only by default (a consumer authorize callback may widen it for app roles); role's `grant_paths` must include `'admin'`. A builtin role is global-only and offered only by a global admin, whatever the callback says.",
	role_grant_offer_accept:
		'Accept an offer. Atomically marks the offer accepted, inserts the role_grant, and supersedes sibling pending offers for the same (account, role, scope). A builtin-role offer is refused (and stays pending) when it is `keeper`, scoped, or its grantor no longer holds a global admin.',
	role_grant_assign:
		"Immediately assign a role_grant to a target account — global-admin-only, no consent step (the capability-unlock UX). The role's `grant_paths` must include `'admin'`, and the consumer's offer `authorize` callback must admit it; `scope_kind` + `scope_id` are paired, and a builtin role is global-only. Idempotent: re-assigning an active grant returns it. Emits a role_grant_create audit event."
};

// declared: `role_grant_revoke`'s description names the re-check of the
// revokee's offers and the `revoked_with` cascade; create's, accept's and
// assign's name the scope rules (the kind applies, the scope exists)
const with_moved_descriptions = (entries: unknown): unknown =>
	(entries as Array<Record<string, any>>).map((entry) => {
		const head_description = HEAD_DESCRIPTIONS[entry.name];
		if (head_description === undefined) return entry;
		assert.strictEqual(entry.description, head_description, entry.name);
		const spec = all_role_grant_offer_action_specs.find((s) => s.method === entry.name)!;
		return { ...entry, description: spec.description };
	});

/** The scope_kind, timestamp and `superseded_at` moves, which every entry and event takes. */
const with_declared_moves = (value: unknown): unknown =>
	with_superseded_at_description(with_timestamp_format(with_strict_scope_kind(value)));

// declared: the decline and retract are account-rate-limited
const ACCOUNT_CLASSED_DECISIONS = ['role_grant_offer_decline', 'role_grant_offer_retract'];
const with_decision_rate_limit = (entries: unknown): unknown =>
	(entries as Array<Record<string, any>>).map((entry) => {
		if (!ACCOUNT_CLASSED_DECISIONS.includes(entry.name)) return entry;
		assert.strictEqual(entry.rate_limit_key, null, entry.name);
		return { ...entry, rate_limit_key: 'account' };
	});

// the method the revokee's notification had in the capture, the admin action's
const HEAD_REVOKE_NOTIFICATION_METHOD = 'role_grant_revoke';

// declared: the revoke notification's params gain a required `scope_kind` before `scope_id`
const with_revoke_scope_kind = (params_schema: any): unknown => {
	const properties: Record<string, unknown> = {};
	for (const [key, node] of Object.entries(params_schema.properties)) {
		if (key === 'scope_id') properties.scope_kind = NULLABLE_SCOPE_KIND;
		properties[key] = node;
	}
	const required = (params_schema.required as Array<string>).flatMap((key) =>
		key === 'scope_id' ? ['scope_kind', key] : [key]
	);
	return { ...params_schema, properties, required };
};

// declared: the supersede notification's reasons and description
const with_supersede_reasons = (event: SurfaceCapture['events'][number]): unknown => {
	const params_schema = event.params_schema as any;
	return {
		...event,
		description: role_grant_offer_supersede_action_spec.description,
		params_schema: {
			...params_schema,
			properties: {
				...params_schema.properties,
				reason: {
					...params_schema.properties.reason,
					enum: ['sibling_accepted', 'role_grant_revoked', 'account_deleted']
				}
			}
		}
	};
};

const check_diagnostic = (source: string): AppSurfaceDiagnostic => ({
	level: 'info',
	category: 'schema',
	message:
		'Part of the schema has no JSON Schema form and is left out or written as {} there: cannot express `check` at #: it holds a function',
	source
});

describe('role_grant_offer surface', () => {
	const head: SurfaceCapture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'));
	const surface = capture_surface();

	test('the capture is of the eight methods and the six notifications', () => {
		assert.deepStrictEqual(
			head.rpc.map((m) => m.name),
			[...METHODS]
		);
		assert.deepStrictEqual(
			head.ws.map((m) => m.name),
			[...METHODS]
		);
		assert.deepStrictEqual(
			head.events.map((e) =>
				e.method === HEAD_REVOKE_NOTIFICATION_METHOD
					? ROLE_GRANT_REVOKED_NOTIFICATION_METHOD
					: e.method
			),
			role_grant_offer_notification_event_specs.map((e) => e.method)
		);
		assert.deepStrictEqual(head.diagnostics, []);
	});

	test('the RPC entries are the captured ones but for the declared moves', () => {
		assert.deepStrictEqual(
			surface.rpc_endpoints[0]!.methods,
			with_moved_descriptions(with_decision_rate_limit(with_declared_moves(head.rpc)))
		);
	});

	test('the events are the captured ones but for the declared moves', () => {
		const expected = (with_declared_moves(head.events) as SurfaceCapture['events']).map((e) =>
			e.method === HEAD_REVOKE_NOTIFICATION_METHOD
				? {
						...e,
						method: ROLE_GRANT_REVOKED_NOTIFICATION_METHOD,
						params_schema: with_revoke_scope_kind(e.params_schema)
					}
				: e.method === ROLE_GRANT_OFFER_SUPERSEDE_NOTIFICATION_METHOD
					? with_supersede_reasons(e)
					: e
		);
		assert.deepStrictEqual(surface.events, expected);
	});

	test('the WS entries are the captured ones, then the notifications', () => {
		const methods = surface.ws_endpoints[0]!.methods;
		const protocol = protocol_actions.length;
		assert.deepStrictEqual(
			methods.slice(protocol, protocol + METHODS.size),
			with_moved_descriptions(with_decision_rate_limit(with_declared_moves(head.ws)))
		);
		const notifications = methods.slice(protocol + METHODS.size);
		// every notification, `role_grant_revoked` among them
		assert.deepStrictEqual(
			notifications.map((m) => m.name),
			role_grant_offer_notification_actions.map((a) => a.spec.method)
		);
		assert.include(
			notifications.map((m) => m.name),
			ROLE_GRANT_REVOKED_NOTIFICATION_METHOD
		);
		for (const entry of notifications) {
			const event = surface.events.find((e) => e.method === entry.name)!;
			assert.deepStrictEqual(entry, {
				name: entry.name,
				kind: 'remote_notification',
				auth: null,
				input_schema: event.params_schema,
				output_schema: null,
				description: event.description,
				side_effects: true,
				rate_limit_key: null
			});
		}
	});

	test('the diagnostics are the pairing check of each grant input', () => {
		assert.deepStrictEqual(surface.diagnostics, [
			check_diagnostic('/api/rpc role_grant_offer_create input'),
			check_diagnostic('/api/rpc role_grant_assign input'),
			check_diagnostic('/ws role_grant_offer_create input'),
			check_diagnostic('/ws role_grant_assign input')
		]);
	});
});

describe('to_ws_actions without the role_grant_offer actions', () => {
	test('appends no notification to an RPC list that lacks role_grant_offer_create', () => {
		const others = all_role_grant_offer_action_specs
			.filter((spec) => spec.method !== 'role_grant_offer_create')
			.map((spec) => ({ spec, handler: () => null }));
		for (const rpc of [[], others]) {
			assert.deepStrictEqual(
				to_ws_actions(rpc).map((a) => a.spec.method),
				[...protocol_actions, ...rpc].map((a) => a.spec.method)
			);
		}
	});
});
