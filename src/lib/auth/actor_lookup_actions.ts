/**
 * The handler of `actor_lookup`, whose contract is in `auth/actor_lookup_action_specs.ts`.
 *
 * @module
 */

import type { Logger } from '@fuzdev/fuz_util/log.ts';

import { rpc_action, type ActionContext, type RpcAction } from '../actions/action_types.ts';

import { query_actors_by_ids } from './actor_lookup_queries.ts';
import {
	actor_lookup_action_spec,
	type ActorLookupInput,
	type ActorLookupOutput,
	type ActorLookupEntryJson
} from './actor_lookup_action_specs.ts';

export interface ActorLookupActionDeps {
	log: Logger;
}

export const create_actor_lookup_actions = (_deps: ActorLookupActionDeps): Array<RpcAction> => {
	const handler = async (
		input: ActorLookupInput,
		ctx: ActionContext
	): Promise<ActorLookupOutput> => {
		const rows = await query_actors_by_ids(ctx, input.ids);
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
	return [rpc_action(actor_lookup_action_spec, handler)];
};
