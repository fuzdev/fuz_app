/**
 * `to_ws_actions` as the surface shows it: each action's WebSocket entry is its
 * RPC entry, as the surface snapshots have it (`surface_snapshots.ts`), and
 * the role_grant_offer notifications follow the actions that push them.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import { protocol_actions, to_ws_actions } from '#lib/actions/protocol.ts';
import { all_role_grant_offer_action_specs } from '#lib/auth/role_grant_offer_action_specs.ts';
import { generate_app_surface } from '#lib/http/surface.ts';

import {
	build_surface_snapshot,
	SNAPSHOT_RPC_PATH,
	SURFACE_SNAPSHOT_NAMES,
	surface_snapshot_source
} from '../surface_snapshots.ts';

const WS_PATH = '/ws';

describe('to_ws_actions', () => {
	for (const name of SURFACE_SNAPSHOT_NAMES) {
		const { actions } = surface_snapshot_source(name);
		if (!actions) continue;
		test(`${name}: the WebSocket entries are the RPC ones, then the notifications`, () => {
			const surface = generate_app_surface({
				route_specs: [],
				middleware_specs: [],
				ws_endpoints: [
					{
						path: WS_PATH,
						allowed_origins: [],
						actions: to_ws_actions(actions.map((spec) => ({ spec, handler: () => null })))
					}
				]
			});
			const {
				methods,
				events = [],
				diagnostics
			} = build_surface_snapshot(surface_snapshot_source(name));
			assert.isNotEmpty(methods);
			const entries = surface.ws_endpoints[0]!.methods;
			assert.deepStrictEqual(
				entries.slice(0, protocol_actions.length).map((m) => m.name),
				protocol_actions.map((a) => a.spec.method)
			);
			assert.deepStrictEqual(entries.slice(protocol_actions.length), [
				...methods!.map((m) => ({ ...m, kind: 'request_response' as const })),
				...events.map((e) => ({
					name: e.method,
					kind: 'remote_notification' as const,
					auth: null,
					input_schema: e.params_schema,
					output_schema: null,
					description: e.description,
					side_effects: true,
					rate_limit_key: null
				}))
			]);
			assert.deepStrictEqual(
				surface.diagnostics,
				diagnostics.map((d) => ({
					...d,
					source: d.source!.replace(`${SNAPSHOT_RPC_PATH} `, `${WS_PATH} `)
				}))
			);
		});
	}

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
