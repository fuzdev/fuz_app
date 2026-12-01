/**
 * `actor_search` RPC spec — authenticated case-insensitive prefix search
 * over `actor.name`, returning the same `{id, username, display_name?}`
 * wire shape as `actor_lookup`.
 *
 * Powers person-target pickers — visiones' `CellGrantsEditor.svelte`
 * teacher-picks-student flow replaces the deferred `actor_by_name` arm of
 * `cell_grant_create` with a debounced search against this method. Sibling
 * to `actor_lookup`: that resolves a known batch of ids → labels; this
 * resolves a partial name → candidate actors.
 *
 * ## Auth + rate-limit posture
 *
 * `{account: 'required', actor: 'none'}` + `rate_limit: 'account'`. Same
 * shape as `actor_lookup`: only that the caller is signed in matters, not
 * which actor is calling. The auth gate, the per-account rate limit
 * (default 1200/15min), and the `ACTOR_SEARCH_LIMIT_MAX` per-call cap
 * bound the enumeration surface this method would otherwise present.
 *
 * The handler bounds whose actors a caller can reach:
 *
 * - **An admin** (account-grain: any active actor on the caller's account
 *   holds a global `admin` role_grant, matching the `actor: 'none'` posture)
 *   searches everyone, or the scopes it names.
 * - **Anyone else** must name at least one scope, and reaches only the named
 *   scopes on which an active actor of its account holds an active role_grant
 *   — any role, so every holder on a scope may search that scope. Omitting
 *   `scope_ids` is refused `actor_search_scope_required`.
 *
 * `scope_ids` is a filter, never an authority claim: the server checks the
 * account's own grants in the search's statement, and a consumer pre-filters
 * only for its UI.
 *
 * A scope the caller doesn't hold is dropped, not refused, so it answers as an
 * unknown scope does: no rows. For a scope the caller doesn't hold, the method
 * is no existence or membership oracle.
 *
 * ## Wire shape — info-leak audit
 *
 * Output `{actors: [{id, username, display_name?}]}` is identical to
 * `actor_lookup`'s — see `auth/actor_lookup_action_specs.ts` for the full
 * field-by-field audit. Same omissions (`account_id`, email,
 * timestamps, role / role_grants / session state), same `display_name`
 * omitted-not-null contract, same response-order-unspecified rule.
 *
 * Additional `actor_search`-specific posture:
 *
 * - Prefix match (`LOWER(name) LIKE LOWER(query) || '%'`), not full
 *   `%query%`. Full-LIKE would let a single call enumerate one
 *   alphabetical bucket spread across many starting letters, which
 *   defeats the per-call cap as an enumeration bound.
 * - Hard-deleted actors silently drop (cascade through `actor.account_id`
 *   FK) — no tombstone oracle, same posture as `actor_lookup`.
 * - Empty result set on no-match — fail-soft like `cell_list`. No
 *   "no actor matches" error message that would leak an existence
 *   boundary on the search-term axis.
 *
 * ## Why not extend `actor_lookup`?
 *
 * Splitting the methods keeps the wire contracts independent: `actor_lookup`'s
 * input is `{ids}`, `actor_search`'s is `{query}` + optional filters.
 * Both surface the same `ActorLookupEntryJson` row shape (re-used here),
 * so the labels arc on the consumer side stays uniform.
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

import type { RequestResponseActionSpec } from '../actions/action_spec.ts';
import { ActorLookupEntryJson } from './actor_lookup_action_specs.ts';

/**
 * Hard cap on the number of rows returned per call. Bounds the search-result
 * enumeration surface. Default limit (`ACTOR_SEARCH_LIMIT_DEFAULT`) is
 * smaller — most pickers render fewer rows than the cap.
 */
export const ACTOR_SEARCH_LIMIT_MAX = 50;

/** Default `limit` when the caller omits it. */
export const ACTOR_SEARCH_LIMIT_DEFAULT = 20;

/**
 * Hard cap on the query string length, in UTF-16 code units. Long inputs offer no extra search
 * value once they exceed `actor.name` realistic lengths, and a low cap
 * keeps the per-request work bounded for pathological inputs.
 */
export const ACTOR_SEARCH_QUERY_LENGTH_MAX = 50;

/**
 * Hard cap on `scope_ids`. Bounds the per-request work, and the most scopes a
 * caller can name at once.
 */
export const ACTOR_SEARCH_SCOPE_IDS_MAX = 100;

/**
 * Reason: `scope_ids` was empty and the caller is not admin. Distinct from
 * standard `invalid_params` issues so the visiones picker can surface a
 * specific "pick a scope first" message rather than echoing validation issues.
 */
export const ERROR_ACTOR_SEARCH_SCOPE_REQUIRED = 'actor_search_scope_required' as const;

/** Input for `actor_search`, a `@fuzdev/fuz_schema` schema. */
export const ActorSearchInput = object({
	query: meta(bounded_string({ min: 1, max: ACTOR_SEARCH_QUERY_LENGTH_MAX }), {
		description: `Case-insensitive prefix match against \`actor.name\`. Length 1–${
			ACTOR_SEARCH_QUERY_LENGTH_MAX
		}.`,
		sensitivity: 'personal'
	}),
	scope_ids: meta(optional(pipe(array(Uuid), max_length(ACTOR_SEARCH_SCOPE_IDS_MAX))), {
		description: `Restrict results to actors holding an active role_grant on any of these scopes, at most ${ACTOR_SEARCH_SCOPE_IDS_MAX}. Required (non-empty) for non-admin callers, for whom a scope counts only where the caller's account holds an active role_grant itself; admin callers may omit it or pass empty for unbounded search.`
	}),
	limit: meta(optional(pipe(number, integer, min_value(1), max_value(ACTOR_SEARCH_LIMIT_MAX))), {
		description: `Maximum rows to return. Defaults to ${ACTOR_SEARCH_LIMIT_DEFAULT}, hard cap ${
			ACTOR_SEARCH_LIMIT_MAX
		}.`
	})
});
export type ActorSearchInput = Infer<typeof ActorSearchInput>;

/** Output for `actor_search`, a `@fuzdev/fuz_schema` schema. */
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
	error_reasons: [ERROR_ACTOR_SEARCH_SCOPE_REQUIRED],
	description: `Case-insensitive prefix search over actor.name, returning {id, username, display_name?} rows. Authenticated + per-account rate-limited; non-admin callers must pass at least one scope_id and reach only scopes their account holds an active grant on. Default limit ${
		ACTOR_SEARCH_LIMIT_DEFAULT
	}, hard cap ${ACTOR_SEARCH_LIMIT_MAX}.`
} satisfies RequestResponseActionSpec;

/**
 * All actor_search action specs — independent opt-in registry. Like
 * `all_actor_lookup_action_specs`, not folded into `all_standard_action_specs`
 * because consumers without a person-target picker can skip it.
 */
export const all_actor_search_action_specs = [actor_search_action_spec] as const;
