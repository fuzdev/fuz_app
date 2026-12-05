/**
 * The `role_snapshot_refused` audit row: what a refusal of the pre-commit
 * role snapshot reconfirm (`confirm_role_grants_active`, 403 `role_revoked`),
 * or of a per-site re-read (`role_revoked_refusal`), leaves behind. The
 * refused request's writes roll back with its success rows; this one failure
 * row, written on the pool, records the attempt —
 * where it was dispatched and which of its grants were found inactive. Twin
 * of the Rust spine's `role_snapshot_refused_input`.
 *
 * @module
 */

import type {
	RoleSnapshotRefusalRecorder,
	RoleSnapshotRefusalSite
} from '../http/role_snapshot_refusal.ts';
import type { AuditEmitter } from './audit_emitter.ts';

/**
 * The recorder every dispatcher hands a role snapshot refusal to
 * (`create_app_server` builds it over `AppDeps.audit`): one
 * `role_snapshot_refused` failure row on the pool — the acting actor and its
 * account, the client IP, and `{surface, name, revoked_grant_ids}`.
 *
 * @param audit - the bound emitter
 * @returns the recorder
 */
export const create_role_snapshot_refusal_recorder =
	(audit: Pick<AuditEmitter, 'emit'>): RoleSnapshotRefusalRecorder =>
	(effects, refusal, site: RoleSnapshotRefusalSite, client_ip) => {
		effects.pending_effects.push(
			audit.emit(effects, {
				event_type: 'role_snapshot_refused',
				outcome: 'failure',
				actor_id: refusal.actor_id,
				account_id: refusal.account_id,
				ip: client_ip,
				metadata: {
					surface: site.surface,
					name: site.name,
					revoked_grant_ids: [...refusal.revoked_grant_ids]
				}
			})
		);
	};
