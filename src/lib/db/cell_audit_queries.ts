import type { QueryDeps } from './query_deps.ts';
import { AUDIT_LOG_COLUMNS, audit_log_expr } from '../auth/audit_log_queries.ts';
import { columns_sql } from './sql_columns.ts';
import type { AuditLogEvent } from '../auth/audit_log_schema.ts';
import type { Uuid } from '../primitive_schemas.ts';

/**
 * The metadata keys cell events name a cell by: `cell_id` (cell and grant events),
 * `original_id` and `new_id` (clones), `source_id` and `target_id` (fields),
 * `list_id` and `item_id` (items). An event that names a cell by a new key needs it
 * added here.
 *
 * `query_audit_log_find_by_cell` interpolates these into its SQL, so nothing a
 * caller controls may reach this list.
 */
const CELL_AUDIT_METADATA_KEYS: ReadonlyArray<string> = [
	'cell_id',
	'source_id',
	'original_id',
	'new_id',
	'list_id',
	'item_id',
	'target_id'
];

export interface CellAuditFindOptions {
	limit: number;
	/** Reads only rows with a `seq` below this one. */
	seq_before?: number;
}

/**
 * The audit rows whose metadata names the cell (`CELL_AUDIT_METADATA_KEYS`), newest
 * first by `seq`. A `cell_item_move` row names only the list, so an item cell's
 * timeline doesn't show its moves.
 *
 * It checks no access.
 */
export const query_audit_log_find_by_cell = async (
	deps: QueryDeps,
	cell_id: Uuid,
	options: CellAuditFindOptions
): Promise<Array<AuditLogEvent>> => {
	const params: Array<unknown> = [];
	let i = 1;
	const cell_id_placeholder = `$${i++}`;
	params.push(cell_id);
	// `@>` rather than `->>`, so that `idx_audit_log_metadata` can serve each clause.
	const containment_predicates = CELL_AUDIT_METADATA_KEYS.map(
		(key) => `metadata @> jsonb_build_object('${key}', ${cell_id_placeholder}::text)`
	);
	const conditions = [`(${containment_predicates.join(' OR ')})`];
	if (options.seq_before !== undefined) {
		conditions.push(`seq < $${i++}`);
		params.push(options.seq_before);
	}
	const where = `WHERE ${conditions.join(' AND ')}`;
	const limit_placeholder = `$${i++}`;
	params.push(options.limit);
	return deps.db.query<AuditLogEvent>(
		`SELECT ${columns_sql(AUDIT_LOG_COLUMNS, audit_log_expr(''))} FROM audit_log ${where} ORDER BY seq DESC LIMIT ${limit_placeholder}`,
		params
	);
};
