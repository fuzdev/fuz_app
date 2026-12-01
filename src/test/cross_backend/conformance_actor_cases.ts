/**
 * Conformance cases for the opt-in actor resolvers, `actor_lookup` and
 * `actor_search` — live-mounted on the spine RPC path and kept off the
 * declared surface, so the table resolves them through `live_rpc_endpoints`.
 *
 * The anonymous 401 on each is a generated row
 * (`generate_rpc_auth_conformance_cases` given the live mount); these rows pin
 * what a handler decides from its input:
 *
 * - **`actor_lookup` input bound** — an empty `ids` is `invalid_params` (400).
 *   The populated round trip (the keeper's own actor resolves to its id and
 *   username, with no control field) names the fixture's actor id, so it stays
 *   the imperative `describe_actor_lookup_cross_tests`.
 * - **`actor_search` reach** — an unbounded search is admin-only: a non-admin
 *   holding no scope finds no one, with no `scope_ids` or an unknown one, and
 *   an admin reaches the unbounded search. `scope_ids` is bounded, and an empty
 *   list matches no one, an admin's included. Those rows query the keeper's own
 *   name, which an unbounded search finds.
 *   That a *populated* scope the caller doesn't hold answers the same empty
 *   list needs seeded grants, so it is the imperative
 *   `describe_actor_search_cross_tests`.
 *
 * @module
 */

import { ACTOR_SEARCH_SCOPE_IDS_MAX } from '#lib/auth/actor_search_action_specs.ts';
import { default_test_keeper_username } from '#lib/testing/cross_backend/default_secrets.ts';
import type { ConformanceCase } from '#lib/testing/cross_backend/conformance_case.ts';

/** A well-formed UUID no role grant is scoped to. */
const NIL_UUID = '00000000-0000-0000-0000-000000000000';

export const conformance_actor_cases: ReadonlyArray<ConformanceCase> = [
	{
		name: 'keeper → actor_lookup {ids: []} → 400',
		request: { method: 'actor_lookup', as: 'keeper', params: { ids: [] } },
		expect: { status: 400, error_reason: null },
		note: 'auth/actor_lookup_action_specs.ts — `ids` is bounded to at least one id'
	},
	{
		name: 'fresh non-admin → actor_search with no scope_ids → 200 []',
		request: {
			method: 'actor_search',
			as: 'fresh_non_admin',
			params: { query: default_test_keeper_username }
		},
		expect: { status: 200, fields: { actors: [] } },
		note: 'security.md §Authorization — an unbounded actor search is admin-only'
	},
	{
		name: 'fresh non-admin → actor_search with an unknown scope → 200 []',
		request: {
			method: 'actor_search',
			as: 'fresh_non_admin',
			params: { query: default_test_keeper_username, scope_ids: [NIL_UUID] }
		},
		expect: { status: 200, fields: { actors: [] } },
		note: 'security.md §Authorization — a scoped search needs no admin; an unknown scope matches no actor (a populated foreign one: `describe_actor_search_cross_tests`)'
	},
	{
		name: 'fresh non-admin → actor_search past the scope_ids cap → 400',
		request: {
			method: 'actor_search',
			as: 'fresh_non_admin',
			params: {
				query: 'a',
				scope_ids: Array.from({ length: ACTOR_SEARCH_SCOPE_IDS_MAX + 1 }, () => NIL_UUID)
			}
		},
		expect: { status: 400, error_reason: null },
		note: 'auth/actor_search_action_specs.ts — `scope_ids` is bounded by `ACTOR_SEARCH_SCOPE_IDS_MAX`'
	},
	{
		name: 'admin → actor_search with no scope_ids → 200',
		request: { method: 'actor_search', as: 'keeper', params: { query: 'a' } },
		expect: { status: 200 },
		note: 'security.md §Authorization — an admin reaches the unbounded search'
	},
	{
		name: 'admin → actor_search with an empty scope_ids → 200 []',
		request: {
			method: 'actor_search',
			as: 'keeper',
			params: { query: default_test_keeper_username, scope_ids: [] }
		},
		expect: { status: 200, fields: { actors: [] } },
		note: 'security.md §Authorization — `scope_ids` narrows, so an empty list matches no one'
	},
	{
		name: 'admin → actor_search {limit: 5.0} → 200',
		request: { method: 'actor_search', as: 'keeper', params_json: '{"query":"a","limit":5.0}' },
		expect: { status: 200 },
		note: '`limit` is fuz_schema `integer`, which reads any integral spelling; `params_json` keeps the `5.0`'
	},
	{
		name: 'admin → actor_search {limit: 5.5} → 400',
		request: { method: 'actor_search', as: 'keeper', params_json: '{"query":"a","limit":5.5}' },
		expect: { status: 400, error_reason: null },
		note: '`limit` is fuz_schema `integer`, which refuses a fraction'
	}
];
