/**
 * What the queries over `role_grant_offer` share with its DDL: the index-side
 * sentinel constants, and the table's `ROLE_GRANT_OFFER_COLUMNS` projection
 * const with the reads built on it. The table and its indexes are created by
 * `auth/migrations/role_grant_offer_and_scoped_role_grants.sql`.
 *
 * Separated from `auth/role_grant_offer_schema.ts` so the schema module stays
 * schemas only.
 *
 * An offer is a pending grant awaiting recipient consent. Lifecycle states
 * are mutually exclusive via a CHECK constraint (`role_grant_offer_single_terminal`):
 * at most one of `accepted_at` / `declined_at` / `retracted_at` may be set.
 * On accept, the offer's `resulting_role_grant_id` links to the role_grant row
 * produced by `query_accept_offer`.
 *
 * @module
 */

import { iso8601_timestamp_expr, qualify_columns } from '../db/sql_columns.ts';
import type { RoleGrantOffer } from './role_grant_offer_schema.ts';

/**
 * Sentinel UUID used inside the partial unique indexes to collapse
 * `scope_id IS NULL` into a comparable value. The frozen index text holds it as
 * a literal, which an `ON CONFLICT` target must match, so neither can change
 * alone (`src/test/auth/migrations.scope_sentinels.test.ts` compares them).
 */
export const ROLE_GRANT_OFFER_SCOPE_SENTINEL_UUID = '00000000-0000-0000-0000-000000000000';

/**
 * Index-side token for the global case in the partial unique index.
 * Uppercase, so it is off the `ScopeKindName` grammar: no registry declares
 * it, and the grant inputs refuse it, so no row they write holds it.
 * Column-level `scope_kind = NULL` and `scope_id = NULL` together encode the
 * global case. A literal in the frozen index text, as
 * `ROLE_GRANT_OFFER_SCOPE_SENTINEL_UUID` is.
 */
export const ROLE_GRANT_OFFER_SCOPE_KIND_GLOBAL_TOKEN = 'GLOBAL';

/**
 * The full `role_grant_offer` column set, named explicitly so a row read
 * fails loud on schema drift (see `ACCOUNT_COLUMNS` in
 * `auth/account_queries.ts` for the outage class). Column order follows
 * `RoleGrantOffer` and the `CREATE TABLE`, with `expire_audited_at` last — the appended `role_grant_offer_expire_audited_at`
 * migration adds it after the frozen `CREATE TABLE`.
 *
 * Lives here rather than in `auth/role_grant_offer_queries.ts` because two
 * query modules project this table — see the placement rule in
 * `db/sql_columns.ts`.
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
 * The `role_grant_offer` timestamp override, by row qualifier (`''` bare,
 * `o` for the history JOIN, `u` for the `updated` CTE's outer select). Lives
 * beside the const for the same reason the const does — both query modules
 * that project this table need it.
 *
 * A cascade's inner `RETURNING` deliberately projects the *raw* columns: the
 * outer select over the `updated` CTE applies this, and `to_char` over an
 * already-formatted text column would fail.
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
 * Outer `SELECT` over an `updated` CTE of `role_grant_offer` rows, joining
 * the grantor's `account_id` on as `from_account_id` — the `SupersededOffer` /
 * `DeclinedOffer` shape every offer-superseding cascade returns (the revoke
 * cascades in `auth/role_grant_queries.ts`, decline + accept-supersede in
 * `auth/role_grant_offer_queries.ts`). The CTE must be named `updated` and
 * `RETURNING` the full offer row, and the tail ends the statement.
 *
 * Ordered oldest first, by `created_at` then `id`: an `UPDATE … RETURNING`
 * comes back in no fixed order, and the callers emit an audit row and a
 * notification per row in the order returned, so without it two runs (or the
 * two spines) write the same cascade in different orders. Twin of the Rust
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
