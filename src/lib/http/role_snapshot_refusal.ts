/**
 * The pre-commit role snapshot reconfirm's refusal, as the dispatchers read
 * it: the brand `confirm_role_grants_active` puts on its 403 `role_revoked`,
 * carrying the grant ids it found inactive, and the recorder each dispatcher
 * hands it to, which writes the one `role_snapshot_refused` audit row.
 *
 * Read by brand, never by the error's `reason`, which any handler may throw:
 * only the reconfirm's own refusal is recorded. The brand is realm-global
 * (`Symbol.for`), so a second copy of fuz_app reads it. Twin of the Rust
 * spine's `RoleSnapshotError::Revoked`.
 *
 * @module
 */

import type { Uuid } from '../primitive_schemas.ts';
import type { RequestEffectsContext } from './pending_effects.ts';

const ROLE_SNAPSHOT_REFUSAL = Symbol.for('fuz_app.role_snapshot_refusal');

/** What the reconfirm refused on. */
export interface RoleSnapshotRefusal {
	/** The acting actor whose snapshot went stale. */
	readonly actor_id: Uuid;
	/** Its account. */
	readonly account_id: Uuid;
	/** The snapshot's grant ids found revoked or expired, in id order. */
	readonly revoked_grant_ids: ReadonlyArray<Uuid>;
}

/**
 * Brand `err` as the pre-commit role snapshot reconfirm's refusal.
 *
 * @param err - the refusal the reconfirm throws
 * @param refusal - what it refused on
 * @returns `err`, branded
 * @mutates `err` - sets the brand
 */
export const mark_role_snapshot_refusal = <T extends object>(
	err: T,
	refusal: RoleSnapshotRefusal
): T => {
	Object.defineProperty(err, ROLE_SNAPSHOT_REFUSAL, { value: refusal });
	return err;
};

/**
 * What the reconfirm refused on, when `err` is its branded refusal.
 *
 * @param err - the thrown value
 * @returns the refusal, or `null` for any other throw
 */
export const read_role_snapshot_refusal = (err: unknown): RoleSnapshotRefusal | null =>
	typeof err === 'object' && err !== null
		? ((err as { [ROLE_SNAPSHOT_REFUSAL]?: RoleSnapshotRefusal })[ROLE_SNAPSHOT_REFUSAL] ?? null)
		: null;

/** Where a refused request was dispatched: an action by method, a route by `<METHOD> <path pattern>`. */
export interface RoleSnapshotRefusalSite {
	readonly surface: 'action' | 'route';
	readonly name: string;
}

/**
 * Records a role snapshot refusal — writes the `role_snapshot_refused` audit
 * row on the pool, onto `effects.pending_effects`
 * (`create_role_snapshot_refusal_recorder`, which `create_app_server` hands
 * every dispatcher).
 */
export type RoleSnapshotRefusalRecorder = (
	effects: RequestEffectsContext,
	refusal: RoleSnapshotRefusal,
	site: RoleSnapshotRefusalSite,
	client_ip: string | null
) => void;
