/**
 * `actor_search` RPC handler.
 *
 * Pure read — no audit, no side effects. Auth (`account: 'required'`,
 * `actor: 'none'`) + rate-limit (`account`-grain) enforced at the spec
 * layer; see `auth/actor_search_action_specs.ts` for the info-leak audit
 * and threat model.
 *
 * The handler decides the search's reach, which the spec layer can't express:
 *
 * - **Admin** — an account-grain check (any **active** actor on the caller's
 *   account holds a global `admin` role_grant), since the `actor: 'none'`
 *   posture doesn't load `auth.role_grants` for an in-memory check. An admin
 *   reaches everyone.
 * - **Anyone else** — reaches the scopes on which an active actor of the
 *   caller's account holds an active role_grant.
 *
 * `scope_ids` narrows either to the scopes it names. One the caller doesn't hold
 * is dropped silently, so naming only those, or an empty list, answers `[]`.
 *
 * The schema bounds `limit` and `scope_ids`; the handler picks the default
 * `limit` when omitted.
 *
 * `display_name` is omitted (not `null`) when `actor.name` is blank,
 * matching the wire shape `ActorLookupEntryJson.display_name?` — same
 * convention as `auth/actor_lookup_actions.ts`.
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

/** Dependencies for `create_actor_search_actions`. */
export interface ActorSearchActionDeps {
	log: Logger;
}

export const create_actor_search_actions = (_deps: ActorSearchActionDeps): Array<RpcAction> => {
	const handler = async (
		input: ActorSearchInput,
		ctx: ActionAuthContext
	): Promise<ActorSearchOutput> => {
		const { scope_ids } = input;
		// The tombstone-aware query is what every admission gate reads:
		// soft-delete leaves `role_grant` rows intact (undelete restores them),
		// so the blind sibling would admit an account whose only admin grant
		// hangs off a tombstoned actor.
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
