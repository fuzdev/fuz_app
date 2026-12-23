/**
 * The handler of `actor_search`, whose contract is in `auth/actor_search_action_specs.ts`.
 *
 * @module
 */

import type { Logger } from '@fuzdev/fuz_util/log.ts';

import { rpc_action, type ActionAuthContext, type RpcAction } from '../actions/action_types.ts';

import { query_actor_search, type ActorSearchReach } from './actor_search_queries.ts';
import { query_account_has_active_global_role } from './role_grant_queries.ts';
import { ROLE_ADMIN } from './role_schema.ts';
import type { ActorLookupEntryJson } from './actor_lookup_action_specs.ts';
import {
	ACTOR_SEARCH_LIMIT_DEFAULT,
	actor_search_action_spec,
	type ActorSearchInput,
	type ActorSearchOutput
} from './actor_search_action_specs.ts';

export interface ActorSearchActionDeps {
	log: Logger;
}

export const create_actor_search_actions = (_deps: ActorSearchActionDeps): Array<RpcAction> => {
	const handler = async (
		input: ActorSearchInput,
		ctx: ActionAuthContext
	): Promise<ActorSearchOutput> => {
		const { scope_ids } = input;
		// Read here because `actor: 'none'` loads no role grants. Not
		// `query_account_has_global_role`: a soft delete leaves `role_grant`
		// rows intact, so that one would admit an account whose only admin
		// grant hangs off a tombstoned actor.
		const is_admin = await query_account_has_active_global_role(
			ctx,
			ctx.auth.account.id,
			ROLE_ADMIN
		);
		let reach: ActorSearchReach;
		if (is_admin) {
			reach = scope_ids === undefined ? { kind: 'all' } : { kind: 'scopes', scope_ids };
		} else {
			reach = { kind: 'held_scopes', account_id: ctx.auth.account.id, scope_ids };
		}

		const rows = await query_actor_search(ctx, {
			query: input.query,
			reach,
			limit: input.limit ?? ACTOR_SEARCH_LIMIT_DEFAULT
		});
		return {
			actors: rows.map((row): ActorLookupEntryJson => {
				const display_name = row.display_name?.trim();
				return {
					id: row.id,
					username: row.username,
					...(display_name ? { display_name } : {})
				};
			})
		};
	};
	return [rpc_action(actor_search_action_spec, handler)];
};
