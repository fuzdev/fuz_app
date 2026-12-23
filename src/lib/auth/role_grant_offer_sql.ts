/**
 * What the queries over `role_grant_offer` share with its DDL: the index-side
 * sentinel constants, and the table's `ROLE_GRANT_OFFER_COLUMNS` projection
 * const with the reads built on it. The table's DDL is in `auth/migrations/`.
 *
 * @module
 */

import { iso8601_timestamp_expr, qualify_columns } from '../db/sql_columns.ts';
import type { RoleGrantOffer } from './role_grant_offer_schema.ts';

/**
 * Sentinel UUID that stands for a null `scope_id` in the partial unique indexes of
 * `role_grant` and `role_grant_offer`, which would otherwise hold nulls distinct. The
 * frozen index text holds it as a literal, which an `ON CONFLICT` target must match,
 * so neither can change alone.
 */
export const ROLE_GRANT_OFFER_SCOPE_SENTINEL_UUID = '00000000-0000-0000-0000-000000000000';

/**
 * Token that stands for a null `scope_kind` in the partial unique indexes of
 * `role_grant` and `role_grant_offer`, a frozen literal there as
 * `ROLE_GRANT_OFFER_SCOPE_SENTINEL_UUID` is. Uppercase, so it is off the
 * `ScopeKindName` grammar and no registered kind can equal it. A global row stores a
 * null `scope_kind`, not this.
 */
export const ROLE_GRANT_OFFER_SCOPE_KIND_GLOBAL_TOKEN = 'GLOBAL';

/**
 * The full `role_grant_offer` column set, named explicitly so a row read
 * fails loud on schema drift (see `ACCOUNT_COLUMNS` in
 * `auth/account_queries.ts` for the outage class).
 */
export const ROLE_GRANT_OFFER_COLUMNS = [
	'id',
	'from_actor_id',
	'to_account_id',
	'to_actor_id',
	'role',
	'scope_kind',
	'scope_id',
	'message',
	'created_at',
	'expires_at',
	'accepted_at',
	'declined_at',
	'decline_reason',
	'retracted_at',
	'superseded_at',
	'resulting_role_grant_id',
	'expire_audited_at'
] as const satisfies ReadonlyArray<keyof RoleGrantOffer>;

/**
 * The `role_grant_offer` timestamp override, by row qualifier (`''` for none).
 *
 * A CTE's inner `RETURNING` projects the raw columns and the select over the CTE
 * applies this: `to_char` over an already-formatted text column would fail.
 */
export const role_grant_offer_expr = iso8601_timestamp_expr(ROLE_GRANT_OFFER_COLUMNS, [
	'created_at',
	'expires_at',
	'accepted_at',
	'declined_at',
	'retracted_at',
	'superseded_at',
	'expire_audited_at'
]);

/**
 * Outer `SELECT` over an `updated` CTE of `role_grant_offer` rows, joining the
 * grantor's `account_id` on as `from_account_id` — the shape of `SupersededOffer`
 * and `DeclinedOffer`. The CTE must be named `updated` and `RETURNING` the full
 * offer row, and the tail ends the statement.
 *
 * Ordered oldest first, by `created_at` then `id`: an `UPDATE … RETURNING`
 * comes back in no fixed order, and the callers write their audit rows in the order
 * returned, so without it two runs (or the two spines) could write the same cascade
 * in different orders. Twin of the Rust
 * `updated_offer_select`.
 */
export const ROLE_GRANT_OFFER_WITH_GRANTOR_SELECT = `SELECT ${qualify_columns(
	ROLE_GRANT_OFFER_COLUMNS,
	'u',
	role_grant_offer_expr('u')
)}, grantor.account_id AS from_account_id
		FROM updated u
		JOIN actor grantor ON grantor.id = u.from_actor_id
		ORDER BY u.created_at, u.id`;
