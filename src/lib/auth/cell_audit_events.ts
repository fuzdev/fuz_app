/**
 * The cell layer's audit event types and their metadata schemas, gathered from the
 * `auth/cell_*audit_metadata.ts` modules for a consumer to register at once.
 *
 * @module
 */

import type { AnySchema } from '@fuzdev/fuz_schema/schema.ts';

import { CellAuditMetadata, CellCloneAuditMetadata } from './cell_audit_metadata.ts';
import {
	CellGrantCreateAuditMetadata,
	CellGrantRevokeAuditMetadata
} from './cell_grant_audit_metadata.ts';
import {
	CellFieldSetAuditMetadata,
	CellFieldRemoveAuditMetadata
} from './cell_field_audit_metadata.ts';
import {
	CellMemberInsertAuditMetadata,
	CellMemberMoveAuditMetadata,
	CellMemberRemoveAuditMetadata
} from './cell_member_audit_metadata.ts';

/**
 * Every cell event type the cell handlers emit, with its metadata schema. The read
 * verbs emit none.
 *
 * Spread it into the consumer's registry:
 * `create_audit_log_config({extra_events: {...cell_audit_events, ...}})`. A row of an
 * unregistered type is still written, and each logs an error.
 */
export const cell_audit_events: Readonly<Record<string, AnySchema>> = {
	cell_create: CellAuditMetadata,
	cell_update: CellAuditMetadata,
	cell_delete: CellAuditMetadata,
	cell_clone: CellCloneAuditMetadata,
	cell_grant_create: CellGrantCreateAuditMetadata,
	cell_grant_revoke: CellGrantRevokeAuditMetadata,
	cell_field_set: CellFieldSetAuditMetadata,
	cell_field_remove: CellFieldRemoveAuditMetadata,
	cell_member_insert: CellMemberInsertAuditMetadata,
	cell_member_move: CellMemberMoveAuditMetadata,
	cell_member_remove: CellMemberRemoveAuditMetadata
};
