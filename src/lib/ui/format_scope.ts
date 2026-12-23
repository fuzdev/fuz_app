/**
 * Shared `format_scope` callback contract for role-grant-display components.
 *
 * Role grants and offers carry a `scope_id` that names a consumer-owned resource
 * (e.g. a classroom uuid). The default render is the truncated uuid. Consumers wire
 * a `FormatScope` via context to render a human label without per-page
 * lookup or forking the components.
 *
 * @module
 */

import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';

import { truncate_uuid } from './ui_format.ts';

/**
 * A human label for the scope of a role grant or offer. Return `null` for an id
 * you can't name (stale cache, revoked resource), and components show the
 * truncated uuid.
 *
 * `resolve_scope_label` answers a global grant itself, so it never calls this
 * with a `null` `scope_id`.
 */
export type FormatScope = (args: { scope_id: string | null; role: string }) => string | null;

/** The default `FormatScope`: `null` for every scope. */
export const default_format_scope: FormatScope = () => null;

/**
 * A getter for the app's `FormatScope`, set by `provide_admin_rpc_contexts` when
 * given its `format_scope` option. Unset, it returns `default_format_scope`.
 */
export const format_scope_context = create_context<() => FormatScope>(
	() => () => default_format_scope
);

/**
 * A scope's label: `global_label` for a `null` `scope_id`, else what
 * `format_scope` returns, else the truncated uuid.
 *
 * @param global_label - the label of a global grant, usually the texts'
 *   `global_scope`, or `null` to show none
 */
export const resolve_scope_label = <G extends string | null>(
	scope_id: string | null,
	role: string,
	format_scope: FormatScope,
	global_label: G
): string | G => {
	if (scope_id === null) return global_label;
	return format_scope({ scope_id, role }) ?? truncate_uuid(scope_id);
};
