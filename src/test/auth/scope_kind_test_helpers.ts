/**
 * Scope-kind fixtures for tests whose subject isn't scope existence.
 *
 * @module
 */

import type { ScopeExists, ScopeKindMeta } from '#lib/auth/scope_kind_schema.ts';

/**
 * Admits every scope — a resolver for a test that scopes grants at fresh
 * uuids and isn't about whether the scope exists. Production kinds read a
 * real row (`create_cell_scope_exists`, a consumer's own query).
 */
export const scope_exists_any: ScopeExists = async () => true;

/** A scope kind whose every scope exists (`scope_exists_any`). */
export const test_scope_kind: ScopeKindMeta = { exists: scope_exists_any };
