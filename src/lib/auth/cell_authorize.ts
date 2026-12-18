/**
 * The caller a cell rule binds, read off a request context.
 *
 * The cell rules themselves are SQL (`db/cell_access_sql.ts`), and every gate
 * decides on one read of a cell with the caller's level on it
 * (`query_cell_for_viewer` in `db/cell_queries.ts`). What they need of the
 * caller is a `CellViewer`: the acting actor, the global `admin` grant, and
 * the active role grants a role-shaped cell grant is matched against.
 *
 * The admin bypass is the **global** `admin` grant
 * (`has_scoped_role(auth, ROLE_ADMIN, null)`), never a scoped one.
 *
 * @module
 */

import { has_scoped_role, type RequestContext } from './request_context.ts';
import { ROLE_ADMIN } from './role_schema.ts';

import { CELL_VIEWER_ANONYMOUS, type CellViewer } from '../db/cell_access_sql.ts';

/**
 * The `CellViewer` the SQL cell rules (`db/cell_access_sql.ts`) bind for
 * `auth`: the acting actor, the global `admin` grant, and the role grants a
 * role-shaped cell grant is matched against — the context's, active-filtered
 * at load (`query_role_grant_find_active_for_actor`), so expiry is not judged
 * again; a mutation's pre-commit reconfirm (`confirm_role_grants_active`)
 * refuses one revoked before its commit or expired before its transaction
 * began.
 *
 * An account-grain context binds as anonymous: it acts as no actor and holds
 * no role grants, so for cells it is admitted exactly as anonymous is. Never
 * the unrestricted viewer, so what it builds can reach a gate.
 *
 * @param auth - request context, or `null` for unauthenticated callers
 * @returns the viewer
 */
export const cell_viewer_from_auth = (
	auth: RequestContext | null
): Exclude<CellViewer, { kind: 'unrestricted' }> => {
	if (auth === null || auth.actor === null) return CELL_VIEWER_ANONYMOUS;
	return {
		kind: 'actor',
		actor_id: auth.actor.id,
		is_admin: has_scoped_role(auth, ROLE_ADMIN, null),
		role_grants: auth.role_grants
	};
};
