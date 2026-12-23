/**
 * The liveness predicates `role_grant` and `role_grant_offer` queries share, so
 * a new terminal state or liveness condition lands here instead of at every
 * query that filters on it.
 *
 * A query that means an unrevoked grant, expired or not, tests `revoked_at`
 * alone: an expired grant keeps its slot in the unique index until it is
 * revoked.
 *
 * Twins of the Rust spine's `role_grant_active_sql`, `role_grant_live_sql`, and
 * `offer_pending_predicate` (with its `OFFER_TERMINAL_COLUMNS`). The frozen
 * partial-index DDL (`auth/migrations/`) keeps its literal predicate text,
 * since a migration body never changes.
 *
 * @module
 */

/**
 * Prefix `column` with `alias`, or leave it bare when `alias` is empty.
 */
const qualify = (alias: string, column: string): string =>
	alias === '' ? column : `${alias}.${column}`;

/**
 * The SQL predicate for an **active** role grant: not revoked and not
 * expired.
 *
 * The grant row's own liveness only. Whether its holder is live — the actor
 * and its account not soft-deleted, which doesn't revoke grants — is
 * `role_grant_live_sql`, for the reads that need it (a member list, an
 * admission gate); a read off an already-resolved actor doesn't.
 *
 * @param alias - the table alias qualifying the columns, or `''` for unqualified columns
 * @returns the predicate, with no surrounding parentheses (it is a top-level `AND` chain)
 */
export const role_grant_active_sql = (alias: string): string => {
	const revoked_at = qualify(alias, 'revoked_at');
	const expires_at = qualify(alias, 'expires_at');
	return `${revoked_at} IS NULL AND (${expires_at} IS NULL OR ${expires_at} > NOW())`;
};

/**
 * The SQL predicate for a **live** role grant: active (`role_grant_active_sql`)
 * and held by a live actor of a live account, neither soft-deleted.
 *
 * A soft delete keeps the grants of the actor or account it tombstones (an
 * undelete restores them), so a read that lists or admits holders of a role
 * needs this predicate, not `role_grant_active_sql`. The caller joins `grant`'s
 * actor as `actor` and that actor's account as `account`.
 *
 * @param grant - the alias of the `role_grant` row
 * @param actor - the alias of the grant's `actor` row
 * @param account - the alias of that actor's `account` row
 * @returns the predicate, with no surrounding parentheses (it is a top-level `AND` chain)
 */
export const role_grant_live_sql = (grant: string, actor: string, account: string): string =>
	`${role_grant_active_sql(grant)} AND ${actor}.deleted_at IS NULL AND ${account}.deleted_at IS NULL`;

/**
 * The `role_grant_offer` timestamp columns that each end an offer. An offer is
 * pending while every one is null.
 */
export const OFFER_TERMINAL_COLUMNS = [
	'accepted_at',
	'declined_at',
	'retracted_at',
	'superseded_at'
] as const;

/**
 * The still-pending predicate for a role grant offer — every
 * `OFFER_TERMINAL_COLUMNS` entry `IS NULL`, `AND`-joined.
 *
 * Expiry is not part of it: an expired offer that no sweep has terminated is
 * still pending here, and each read that must refuse one adds its own
 * `expires_at` condition.
 *
 * @param alias - the table alias qualifying the columns, or `''` for unqualified columns
 * @returns the predicate, with no surrounding parentheses
 */
export const offer_pending_predicate = (alias: string): string =>
	OFFER_TERMINAL_COLUMNS.map((column) => `${qualify(alias, column)} IS NULL`).join(' AND ');

/**
 * The predicate a multi-row write of `role_grant_offer` takes its rows
 * through: `id` in an id-ordered locking subselect over `where`.
 *
 * Every transaction that writes several pending offer rows locks them in id
 * order, so two of them never wait on each other's pending rows in opposite
 * orders, whatever plan the database picks. A write that takes one statement does it with this.
 *
 * A transaction that writes them across statements, or after another table's
 * row, locks all of them first in one id-ordered statement, then writes only
 * pending rows that lock took. To keep a new offer out of the later writes, it holds an
 * account row that an offer create takes (a removal its account's, a revoke its
 * revokee's, an accept its recipient's), or names the locked ids (a scope
 * teardown).
 *
 * A row changed by a transaction it waited on is re-checked against `where` and
 * drops out when it no longer matches. Twin of the Rust
 * `offer_rows_locked_in_id_order`.
 *
 * @param alias - the alias qualifying the written table's `id`, or `''`
 * @param where - the rows' condition, over unqualified `role_grant_offer` columns
 * @returns the predicate, with no surrounding parentheses
 */
export const offer_rows_locked_in_id_order = (alias: string, where: string): string =>
	`${qualify(alias, 'id')} IN (SELECT id FROM role_grant_offer WHERE ${where} ORDER BY id FOR UPDATE)`;
