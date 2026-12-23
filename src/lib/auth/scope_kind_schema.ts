/**
 * Scope-kind registry for role_grants and role_grant offers.
 *
 * Role grants have a polymorphic `scope_id` that references whatever entity
 * the consumer chooses (a classroom, a tenant, a workspace, etc.); the
 * `scope_kind` column tags each row with a machine-readable kind, and each
 * registered kind says how to tell whether a scope of it exists
 * (`ScopeKindMeta.exists`). The grant verbs hold every scoped grant and offer
 * to both: the kind must be one the role lists
 * (`RoleSpec.applicable_scope_kinds`), and the scope must exist
 * (`auth/grant_scope.ts`).
 *
 * `scope_kind` is encoded as nullable paired with the existing nullable
 * `scope_id` — both null for global, both non-null for scoped, mismatch
 * rejected at the DB layer by the `role_grant_scope_kind_paired` /
 * `role_grant_offer_scope_kind_paired` CHECK constraints.
 *
 * Open registry, no builtins. Consumers declare their kinds via
 * `create_scope_kind_registry(consumer_kinds)` and pass the result to
 * `create_role_registry`, which checks every `RoleSpec.applicable_scope_kinds`
 * entry against it and carries it to the grant verbs. Twin of the Rust
 * `fuz_auth::scope_kind`.
 *
 * The literal `'GLOBAL'` (uppercase) appears as an index expression
 * inside the partial unique indexes on `role_grant` and `role_grant_offer`
 * (`COALESCE(scope_kind, 'GLOBAL')`), never as a registry entry. It is off
 * the `ScopeKindName` grammar, so no registry declares it and the grant
 * inputs (`role_grant_offer_create`, `role_grant_assign`) refuse it: a row
 * written through them never holds it. One written by other means could,
 * and with the all-zeros `scope_id` it would share a global grant's index
 * key.
 *
 * @module
 */

import { format_issue, parse, type Infer } from '@fuzdev/fuz_schema/schema.ts';

import type { QueryDeps } from '../db/query_deps.ts';
import type { Uuid } from '../primitive_schemas.ts';

import {
	create_name_schema,
	format_name_length_message,
	format_name_pattern_message
} from './name_schema.ts';

/** The message of a scope-kind name longer than `NAME_LENGTH_MAX`. */
export const SCOPE_KIND_NAME_LENGTH_MESSAGE = format_name_length_message('Scope-kind');

/** The message of a scope-kind name off `NAME_REGEX`. */
export const SCOPE_KIND_NAME_PATTERN_MESSAGE = format_name_pattern_message('Scope-kind');

/**
 * Valid scope-kind name: the shared name grammar (`auth/name_schema.ts`), at
 * most `NAME_LENGTH_MAX` UTF-16 code units. A registered name and the
 * `scope_kind` the grant inputs take are both held to it, so no registry
 * declares a name the grant inputs would refuse as malformed.
 *
 * A string it refuses gets `SCOPE_KIND_NAME_LENGTH_MESSAGE` or
 * `SCOPE_KIND_NAME_PATTERN_MESSAGE`; a value that is no string, fuz_schema's
 * message. Twin of the Rust spine's `is_valid_name`.
 */
export const ScopeKindName = create_name_schema('Scope-kind');
export type ScopeKindName = Infer<typeof ScopeKindName>;

/**
 * Whether a scope of a kind exists — a live row of whatever the kind names (a
 * classroom, a space cell). The grant verbs call it for a scoped
 * `role_grant_offer_create` and `role_grant_assign` (after the caller's
 * `authorize` admits it, under the scope lock shared), and the offer re-check
 * calls it for a pending scoped offer at accept and at its grantor's next
 * revoke (`OfferGrantorCheck.scope_exists`).
 *
 * `deps` is the request's transaction: read through it, so the answer sees the
 * request's own writes. **Read-only**, as `RoleGrantOfferCreateAuthorize` is. A
 * throw aborts the request, answered 500 for an ordinary error, and a revoke
 * whose re-check throws revokes nothing.
 *
 * Under the scope lock (create, assign, accept) a teardown that committed first
 * is seen and one still to come waits. That holds only for a teardown that ends
 * the scope's grants (`query_role_grant_revoke_for_scope`) or takes
 * `query_scope_lock_exclusive` before it removes the scope's row, as
 * `cell_delete` does for a cell-backed kind (`create_cell_scope_kind`). Twin of
 * the Rust `fuz_auth::scope_kind::ScopeExists`.
 */
export type ScopeExists = (deps: QueryDeps, scope_id: Uuid) => Promise<boolean>;

/** What a consumer declares for a scope kind. */
export interface ScopeKindMeta {
	/** What the kind is, for a consumer's own UI: fuz_app displays none of it. */
	description?: string;
	/**
	 * Whether a scope of this kind exists. Required: a kind the spine can't
	 * check would let a grant land at a scope that was never made.
	 */
	exists: ScopeExists;
	/**
	 * The `cell.kind` whose cells are this kind's scopes, when its scopes are
	 * cells (`create_cell_scope_kind`). `cell_delete` reads it
	 * (`cell_kind_is_scope`): deleting a cell of a kind some registered scope
	 * kind names tears the scope down in the delete's transaction. A
	 * hand-written `exists` over cells that leaves it unset gets no teardown —
	 * its scopes keep their grants after the delete. Twin of the Rust
	 * `ScopeExists::cell_kind`.
	 */
	cell_kind?: string;
}

/** The result of `create_scope_kind_registry` — the metadata map. */
export interface ScopeKindRegistry {
	/** Every registered scope kind's metadata, keyed by name. */
	scope_kinds: ReadonlyMap<string, ScopeKindMeta>;
}

/**
 * Create a scope-kind registry from the consumer-declared set.
 *
 * Call once at server init, and pass the result as `create_role_registry`'s
 * `scope_kinds` option.
 *
 * @param consumer_kinds - each kind's `ScopeKindMeta`, keyed by its name
 * @throws Error if a name fails `ScopeKindName`, or a kind has no `exists` function
 *
 * @example
 * ```ts
 * const scope_kinds = create_scope_kind_registry({
 *   classroom: {
 *     description: 'A classroom — teacher and student role_grants scope here.',
 *     exists: (deps, scope_id) => query_classroom_exists(deps, scope_id),
 *   },
 * });
 * ```
 */
export const create_scope_kind_registry = (
	consumer_kinds: Record<string, ScopeKindMeta>
): ScopeKindRegistry => {
	const names = Object.keys(consumer_kinds);

	const seen: Set<string> = new Set();
	for (const name of names) {
		const parsed = parse(ScopeKindName, name);
		if (!parsed.ok) {
			throw new Error(`Invalid scope-kind name "${name}": ${format_issue(parsed.issues[0]!)}`);
		}
		if (seen.has(name)) {
			throw new Error(`Duplicate scope-kind name "${name}"`);
		}
		if (typeof consumer_kinds[name]?.exists !== 'function') {
			throw new Error(`Scope kind "${name}" has no exists resolver`);
		}
		seen.add(name);
	}

	const scope_kinds: Map<string, ScopeKindMeta> = new Map();
	for (const name of names) {
		scope_kinds.set(name, consumer_kinds[name]!);
	}

	return { scope_kinds };
};
