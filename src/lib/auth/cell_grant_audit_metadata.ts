/**
 * Audit metadata schemas of `cell_grant_create` and `cell_grant_revoke`, registered
 * through `cell_audit_events`. Actors and scopes are recorded by id, with no snapshot of
 * a display name: a viewer resolves those when it reads.
 *
 * @module
 */

import {
	literal,
	loose_object,
	nullable,
	optional,
	string,
	union,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';

import { Uuid } from '../primitive_schemas.ts';
import { CellGrantLevel } from './cell_grant_action_specs.ts';

/** Who the grant admits: `{actor_id}` or `{role, scope_id}`, told apart by which keys are present. */
export const CellGrantPrincipalAuditMetadata = union([
	loose_object({ actor_id: Uuid }),
	loose_object({ role: string, scope_id: nullable(Uuid) })
]);
export type CellGrantPrincipalAuditMetadata = Infer<typeof CellGrantPrincipalAuditMetadata>;

/**
 * Metadata of `cell_grant_create`, written for a new grant and a re-grant alike. A
 * re-grant to the same principal repeats the `grant_id`.
 */
export const CellGrantCreateAuditMetadata = loose_object({
	cell_id: Uuid,
	grant_id: Uuid,
	level: CellGrantLevel,
	principal: CellGrantPrincipalAuditMetadata
});
export type CellGrantCreateAuditMetadata = Infer<typeof CellGrantCreateAuditMetadata>;

/**
 * Metadata of `cell_grant_revoke`. `self` marks a grant that named the caller, an
 * admin's own included, and `steward` a revoke that the consumer's
 * `CellGrantRevokeAuthorize` admitted. With neither, a manager revoked a grant that
 * doesn't name them.
 */
export const CellGrantRevokeAuditMetadata = loose_object({
	cell_id: Uuid,
	grant_id: Uuid,
	level: CellGrantLevel,
	principal: CellGrantPrincipalAuditMetadata,
	self: optional(literal(true)),
	steward: optional(literal(true))
});
export type CellGrantRevokeAuditMetadata = Infer<typeof CellGrantRevokeAuditMetadata>;
