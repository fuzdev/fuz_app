/**
 * What an in-process setup over the spine surface adds so its suites can make
 * scopes: the spine's scope kind is cell-backed (`SPINE_SCOPE_KIND`), so a
 * scoped grant needs a live `space` cell, made through `cell_create`
 * (`create_spine_space_scope`). The cell namespace, the cell audit events the
 * create emits — beside `create_cell_actions` on the endpoint, the parts of the
 * spine binary's full mount (`full_spine_mount.ts`) the scoped suites reach.
 *
 * @module
 */

import { create_audit_emitter } from '#lib/auth/audit_emitter.ts';
import { create_audit_log_config } from '#lib/auth/audit_log_schema.ts';
import { cell_audit_events } from '#lib/auth/cell_audit_events.ts';
import { CELL_MIGRATION_NS } from '#lib/db/cell_migrations.ts';
import type { AuditFactory } from '#lib/server/app_backend.ts';

/** The cell namespace, for `InProcessSetupOptions.migration_namespaces`. */
export const SPINE_SCOPE_MIGRATION_NAMESPACES = [CELL_MIGRATION_NS];

/** An audit emitter that knows the cell events `cell_create` emits. */
export const spine_scope_audit_factory: AuditFactory = ({ db, log }) =>
	create_audit_emitter({
		db,
		log,
		audit_log_config: create_audit_log_config({ extra_events: cell_audit_events })
	});
