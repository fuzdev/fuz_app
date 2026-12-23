/**
 * The `actor_search` action, a case-insensitive prefix search over actor names, for pickers of
 * people. `actor_lookup` is the other direction, from known ids to names.
 *
 * An admin searches everyone. Anyone else searches the scopes on which their account holds an
 * active role grant (`ActorSearchReach`). `scope_ids` narrows either, and grants
 * nothing. One that a non-admin doesn't hold is dropped, not refused, so it answers as an
 * unknown scope does, with no rows.
 *
 * What bounds enumeration within that reach is the per-account rate limit
 * (`default_action_account_rate_limit`) and `ACTOR_SEARCH_LIMIT_MAX`. A row holds what
 * `actor_lookup`'s does, and leaves out the same (`auth/actor_lookup_action_specs.ts`). It
 * doesn't say which scope matched.
 *
 * Twin of the Rust `fuz_auth/src/actor_search_action_specs.rs`. The rule is also in
 * `docs/security.md` §Authorization.
 *
 * @module
 */

import { meta } from '@fuzdev/fuz_schema/meta.ts';
import {
	array,
	integer,
	max_length,
	max_value,
	min_value,
	number,
	object,
	optional,
	pipe,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';

import { Uuid, bounded_string } from '../primitive_schemas.ts';
import type {} from '../id_access.ts';

import type { RequestResponseActionSpec } from '../actions/action_spec.ts';
import { ActorLookupEntryJson } from './actor_lookup_action_specs.ts';

/** Most rows one call may ask for. It bounds how many actors a caller can enumerate. */
export const ACTOR_SEARCH_LIMIT_MAX = 50;

export const ACTOR_SEARCH_LIMIT_DEFAULT = 20;

/** Longest `query`, in UTF-16 code units. */
export const ACTOR_SEARCH_QUERY_LENGTH_MAX = 50;

/**
 * Most scopes a caller can name in `scope_ids`. Omitting them searches the caller's whole
 * reach, however many scopes that is.
 */
export const ACTOR_SEARCH_SCOPE_IDS_MAX = 100;

export const ActorSearchInput = object({
	query: meta(bounded_string({ min: 1, max: ACTOR_SEARCH_QUERY_LENGTH_MAX }), {
		description: `Case-insensitive prefix match against \`actor.name\`. Length 1–${
			ACTOR_SEARCH_QUERY_LENGTH_MAX
		}.`,
		sensitivity: 'personal'
	}),
	scope_ids: meta(optional(pipe(array(Uuid), max_length(ACTOR_SEARCH_SCOPE_IDS_MAX))), {
		id_access: { kind: 'member' },
		description: `Narrow results to actors holding an active role_grant on any of these scopes, at most ${ACTOR_SEARCH_SCOPE_IDS_MAX}; an empty list matches no one. Omitted, an admin searches everyone and anyone else every scope their account holds an active role_grant on, the only scopes that count for them.`
	}),
	limit: meta(optional(pipe(number, integer, min_value(1), max_value(ACTOR_SEARCH_LIMIT_MAX))), {
		description: `Maximum rows to return. Defaults to ${ACTOR_SEARCH_LIMIT_DEFAULT}, hard cap ${
			ACTOR_SEARCH_LIMIT_MAX
		}.`
	})
});
export type ActorSearchInput = Infer<typeof ActorSearchInput>;

/**
 * The matches, ordered by the actor's name and then id, so a search that hits `limit` returns
 * the first of them. No match is an empty list.
 */
export const ActorSearchOutput = object({
	actors: array(ActorLookupEntryJson)
});
export type ActorSearchOutput = Infer<typeof ActorSearchOutput>;

export const actor_search_action_spec = {
	method: 'actor_search',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'none' },
	side_effects: false,
	input: ActorSearchInput,
	output: ActorSearchOutput,
	async: true,
	rate_limit: 'account',
	description: `Case-insensitive prefix search over actor.name, returning {id, username, display_name?} rows. Authenticated + per-account rate-limited; non-admin callers reach only scopes their account holds an active grant on. Default limit ${
		ACTOR_SEARCH_LIMIT_DEFAULT
	}, hard cap ${ACTOR_SEARCH_LIMIT_MAX}.`
} satisfies RequestResponseActionSpec;

/**
 * The specs `create_actor_search_actions` handles. They aren't in
 * `all_standard_action_specs`: spread them beside it when the server mounts these actions.
 */
export const all_actor_search_action_specs = [actor_search_action_spec] as const;
