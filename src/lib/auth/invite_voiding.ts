/**
 * Ending the invites an actor can no longer stand behind.
 *
 * An invite records no authority, so one that outlives its issuer's account or `admin`
 * grant would still admit a signup.
 *
 * @module
 */

import type { ActionActorContext } from '../actions/action_types.ts';
import type { Uuid } from '../primitive_schemas.ts';
import type { AuditEmitter } from './audit_emitter.ts';
import { query_invite_delete_unclaimed_by_creators } from './invite_queries.ts';

/**
 * Delete the unclaimed invites the actors issued, each with an `invite_delete` audit row
 * as the caller's.
 *
 * Lock the actors' account rows first, as an invite create locks its issuer's: an invite
 * created in flight then commits first and is deleted here, or waits. Twin of the Rust
 * `void_unclaimed_invites`.
 *
 * @returns how many were deleted
 * @mutates `invite` table - deletes the actors' unclaimed rows
 */
export const void_unclaimed_invites = async (
	ctx: ActionActorContext,
	audit: AuditEmitter,
	actor_ids: ReadonlyArray<Uuid>
): Promise<number> => {
	const invite_ids = await query_invite_delete_unclaimed_by_creators(ctx, actor_ids);
	for (const invite_id of invite_ids) {
		await audit.emit(ctx, {
			event_type: 'invite_delete',
			actor_id: ctx.auth.actor.id,
			account_id: ctx.auth.account.id,
			ip: ctx.client_ip,
			metadata: { invite_id }
		});
	}
	return invite_ids.length;
};
