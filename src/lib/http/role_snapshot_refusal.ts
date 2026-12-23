/**
 * The brand on an error that refuses a request whose authority went away
 * before its commit (`role_revoked_refusal`). The dispatcher that catches one
 * hands it to its `RoleSnapshotRefusalRecorder`.
 *
 * Read by brand, never by the error's `reason`, which any handler may throw.
 * The brand is realm-global (`Symbol.for`), so a second copy of fuz_app reads
 * it.
 *
 * Twin of the Rust spine's `RoleSnapshotError::Revoked`.
 *
 * @module
 */

import type { Uuid } from '../primitive_schemas.ts';
import type { RequestEffectsContext } from './pending_effects.ts';

const ROLE_SNAPSHOT_REFUSAL = Symbol.for('fuz_app.role_snapshot_refusal');

/** What a role snapshot refusal refused on. */
export interface RoleSnapshotRefusal {
	/** The acting actor whose snapshot went stale. */
	readonly actor_id: Uuid;
	/** Its account. */
	readonly account_id: Uuid;
	/**
	 * The snapshot's grant ids found no longer standing, in id order. Empty when
	 * the authority went with the account or the actor, not with a grant.
	 */
	readonly revoked_grant_ids: ReadonlyArray<Uuid>;
}

/** Brand `err`, the error to throw, as a role snapshot refusal, and return it. */
export const mark_role_snapshot_refusal = <T extends object>(
	err: T,
	refusal: RoleSnapshotRefusal
): T => {
	Object.defineProperty(err, ROLE_SNAPSHOT_REFUSAL, { value: refusal });
	return err;
};

/** What a role snapshot refusal refused on, or `null` when `err` is any other thrown value. */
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
 * Records a role snapshot refusal as one `role_snapshot_refused` audit row,
 * written on the pool. The write is pushed to `effects.pending_effects`, not
 * awaited (`create_role_snapshot_refusal_recorder`).
 */
export type RoleSnapshotRefusalRecorder = (
	effects: RequestEffectsContext,
	refusal: RoleSnapshotRefusal,
	site: RoleSnapshotRefusalSite,
	client_ip: string | null
) => void;
