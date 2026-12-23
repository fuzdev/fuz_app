/**
 * The `actor_lookup` action, which resolves a batch of actor ids to usernames and display
 * names, for surfaces that show actor ids, such as bylines and owner columns.
 *
 * Any signed-in account may resolve any actor id, so what an answer gives away is bounded:
 *
 * - **Volume**: by the per-account rate limit (`default_action_account_rate_limit`) and
 *   `ACTOR_LOOKUP_IDS_MAX`. Actor ids are random UUIDs, so a caller can't guess one.
 * - **Fields**: a row leaves out `account_id`, the email, timestamps, and anything about
 *   roles or sessions.
 * - **Absence**: an id that never existed, a purged actor, and a soft-deleted one all answer
 *   the same way, with no row.
 *
 * A page for anonymous visitors needs labels of its own, such as ones rendered on the server.
 * Don't loosen this action's auth for one.
 *
 * Twin of the Rust `fuz_auth/src/actor_lookup_action_specs.rs`.
 *
 * @module
 */

import { meta } from '@fuzdev/fuz_schema/meta.ts';
import {
	array,
	max_length,
	min_length,
	object,
	optional,
	pipe,
	string,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';

import { Uuid } from '../primitive_schemas.ts';
import type {} from '../id_access.ts';

import type { RequestResponseActionSpec } from '../actions/action_spec.ts';

/** Most ids one call may resolve. It bounds how many usernames a caller can enumerate. */
export const ACTOR_LOOKUP_IDS_MAX = 50;

/**
 * One resolved actor. `username` is its account's. `display_name` is the actor's name,
 * trimmed, and absent when that is blank.
 */
export const ActorLookupEntryJson = object({
	id: Uuid,
	username: string,
	display_name: optional(string)
});
export type ActorLookupEntryJson = Infer<typeof ActorLookupEntryJson>;

export const ActorLookupInput = object({
	ids: meta(pipe(array(Uuid), min_length(1), max_length(ACTOR_LOOKUP_IDS_MAX)), {
		id_access: { kind: 'public' },
		description: `Actor ids to resolve. Capped at ${
			ACTOR_LOOKUP_IDS_MAX
		}; unknown ids are silently absent from the response.`
	})
});
export type ActorLookupInput = Infer<typeof ActorLookupInput>;

/**
 * The actors found, in no particular order. An id with no live actor has no entry, and a
 * repeated id has one.
 */
export const ActorLookupOutput = object({
	actors: array(ActorLookupEntryJson)
});
export type ActorLookupOutput = Infer<typeof ActorLookupOutput>;

export const actor_lookup_action_spec = {
	method: 'actor_lookup',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'none' },
	side_effects: false,
	input: ActorLookupInput,
	output: ActorLookupOutput,
	async: true,
	rate_limit: 'account',
	description: `Batched id → (username, display_name) resolver, keyed by actor id, for labeling surfaces that stamp an actor id (e.g. cell owners, grant grantors). Authenticated + per-account rate-limited to bound batched username enumeration. Cap ${
		ACTOR_LOOKUP_IDS_MAX
	}; unknown ids absent from response.`
} satisfies RequestResponseActionSpec;

/**
 * The specs `create_actor_lookup_actions` handles. They aren't in
 * `all_standard_action_specs`: spread them beside it when the server mounts these actions.
 */
export const all_actor_lookup_action_specs = [actor_lookup_action_spec] as const;
