/**
 * Audit log database queries: the insert, the list and history reads, the
 * retention delete, and the drift counters. A request handler writes through
 * `AppDeps.audit.emit` (`auth/audit_emitter.ts`), not `query_audit_log`.
 *
 * @module
 */
import { parse } from '@fuzdev/fuz_schema/schema.ts';

import type { Logger } from '@fuzdev/fuz_util/log.ts';

import type { QueryDeps } from '../db/query_deps.ts';
import { assert_row } from '../db/assert_row.ts';
import { columns_sql, iso8601_timestamp_expr, qualify_columns } from '../db/sql_columns.ts';
import {
	AUDIT_LOG_LIST_LIMIT_DEFAULT,
	builtin_audit_log_config,
	type AuditLogConfig,
	type AuditLogEvent,
	type AuditLogInput,
	type AuditLogListOptions,
	type AuditLogEventWithUsernamesJson,
	type AuditOutcome,
	type RoleGrantHistoryEventJson
} from './audit_log_schema.ts';

/**
 * The full `audit_log` column set. Rows go out raw in RPC responses and the SSE
 * broadcast, so every read names its columns: a `SELECT *` would carry a
 * leftover column into the strict wire shapes. Keep in sync with
 * `AuditLogEvent` and the migration chain's end state.
 */
export const AUDIT_LOG_COLUMNS = [
	'id',
	'seq',
	'event_type',
	'outcome',
	'actor_id',
	'account_id',
	'target_account_id',
	'target_actor_id',
	'ip',
	'created_at',
	'metadata'
] as const satisfies ReadonlyArray<keyof AuditLogEvent>;

/**
 * The `audit_log` timestamp override, by row qualifier (`''` bare, `al` for the
 * username JOINs).
 */
export const audit_log_expr = iso8601_timestamp_expr(AUDIT_LOG_COLUMNS, ['created_at']);

/**
 * Audit metadata validation failures since process start. `query_audit_log`
 * writes the row anyway: schema drift should not break auth flows. A
 * hand-rolled `AuditLogConfig` whose schema entry has no matching `event_types`
 * entry can bump both drift counters on one row.
 */
let audit_metadata_validation_failures = 0;

/** Number of audit metadata validation failures observed since process start. */
export const get_audit_metadata_validation_failures = (): number =>
	audit_metadata_validation_failures;

/** Reset the counter — for tests only. */
export const reset_audit_metadata_validation_failures = (): void => {
	audit_metadata_validation_failures = 0;
};

/**
 * Audit rows whose `event_type` is missing from the active config, since
 * process start: a typo, or a missing `extra_events` registration. The row is
 * written anyway, its metadata still validated when the config has a schema for
 * it.
 */
let audit_unknown_event_type_failures = 0;

/** Number of audit unknown-event-type failures observed since process start. */
export const get_audit_unknown_event_type_failures = (): number =>
	audit_unknown_event_type_failures;

/** Reset the counter — for tests only. */
export const reset_audit_unknown_event_type_failures = (): void => {
	audit_unknown_event_type_failures = 0;
};

/**
 * Deps for `query_audit_log`, which logs the drift it counts (an unknown
 * `event_type`, a metadata mismatch) on `log`.
 */
export interface AuditLogQueryDeps extends QueryDeps {
	log: Logger;
}

/**
 * Insert an audit log entry and return the full row, its DB-assigned `id`,
 * `seq`, and `created_at` included.
 *
 * An `event_type` not in `config`, or `metadata` its schema in
 * `config.metadata_schemas` refuses, is logged and counted, and the row is
 * written anyway. Null or omitted metadata isn't validated, even where the
 * schema has required fields.
 *
 * For query helpers that write the row in the transaction of other mutations
 * (`query_accept_offer`). No listener hears of it: pass the row to
 * `AuditEmitter.notify` after the commit. Request handlers call
 * `AppDeps.audit.emit` instead, which picks the transaction or the pool by
 * outcome.
 *
 * @param config - pass the consumer's own when the event is one of its
 *   `extra_events`
 * @mutates `audit_log` table - inserts the new row
 * @mutates drift counters - bumps `audit_unknown_event_type_failures` and/or
 *   `audit_metadata_validation_failures` on mismatch
 */
export const query_audit_log = async <T extends string>(
	deps: AuditLogQueryDeps,
	input: AuditLogInput<T>,
	config: AuditLogConfig = builtin_audit_log_config
): Promise<AuditLogEvent> => {
	if (!config.event_types.includes(input.event_type)) {
		audit_unknown_event_type_failures++;
		deps.log.error(
			`[audit_log] unknown event_type '${
				input.event_type
			}' — register via create_audit_log_config({extra_events})`
		);
	}
	if (input.metadata != null) {
		// an own entry only: `constructor` is a valid event type, and inherited
		const schema = Object.hasOwn(config.metadata_schemas, input.event_type)
			? config.metadata_schemas[input.event_type]
			: undefined;
		if (schema) {
			const result = parse(schema, input.metadata);
			if (!result.ok) {
				audit_metadata_validation_failures++;
				deps.log.error(`[audit_log] metadata mismatch for '${input.event_type}':`, result.issues);
			}
		}
	}
	const rows = await deps.db.query<AuditLogEvent>(
		`INSERT INTO audit_log (event_type, outcome, actor_id, account_id, target_account_id, target_actor_id, ip, metadata)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
		 RETURNING ${columns_sql(AUDIT_LOG_COLUMNS, audit_log_expr(''))}`,
		[
			input.event_type,
			input.outcome ?? 'success',
			input.actor_id ?? null,
			input.account_id ?? null,
			input.target_account_id ?? null,
			input.target_actor_id ?? null,
			input.ip ?? null,
			input.metadata ? JSON.stringify(input.metadata) : null
		]
	);
	return assert_row(rows[0], 'INSERT INTO audit_log');
};

/** List audit log entries, newest first. */
export const query_audit_log_list = async (
	deps: QueryDeps,
	options?: AuditLogListOptions
): Promise<Array<AuditLogEvent>> => {
	const conditions: Array<string> = [];
	const params: Array<unknown> = [];
	let param_index = 1;

	if (options?.event_type) {
		conditions.push(`event_type = $${param_index++}`);
		params.push(options.event_type);
	}

	if (options?.event_type_in && options.event_type_in.length > 0) {
		const placeholders = options.event_type_in.map(() => `$${param_index++}`);
		conditions.push(`event_type IN (${placeholders.join(', ')})`);
		params.push(...options.event_type_in);
	}

	if (options?.account_id) {
		conditions.push(`(account_id = $${param_index} OR target_account_id = $${param_index})`);
		param_index++;
		params.push(options.account_id);
	}

	if (options?.outcome) {
		conditions.push(`outcome = $${param_index++}`);
		params.push(options.outcome);
	}

	if (options?.since_seq != null) {
		conditions.push(`seq > $${param_index++}`);
		params.push(options.since_seq);
	}

	const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
	const limit = options?.limit ?? AUDIT_LOG_LIST_LIMIT_DEFAULT;
	const offset = options?.offset ?? 0;

	return deps.db.query<AuditLogEvent>(
		`SELECT ${columns_sql(AUDIT_LOG_COLUMNS, audit_log_expr(''))} FROM audit_log ${where} ORDER BY seq DESC LIMIT $${param_index++} OFFSET $${
			param_index
		}`,
		[...params, limit, offset]
	);
};

/** `query_audit_log_list` with each row's `username` and `target_username` resolved. */
export const query_audit_log_list_with_usernames = async (
	deps: QueryDeps,
	options?: AuditLogListOptions
): Promise<Array<AuditLogEventWithUsernamesJson>> => {
	const conditions: Array<string> = [];
	const params: Array<unknown> = [];
	let param_index = 1;

	if (options?.event_type) {
		conditions.push(`al.event_type = $${param_index++}`);
		params.push(options.event_type);
	}

	if (options?.event_type_in && options.event_type_in.length > 0) {
		const placeholders = options.event_type_in.map(() => `$${param_index++}`);
		conditions.push(`al.event_type IN (${placeholders.join(', ')})`);
		params.push(...options.event_type_in);
	}

	if (options?.account_id) {
		conditions.push(`(al.account_id = $${param_index} OR al.target_account_id = $${param_index})`);
		param_index++;
		params.push(options.account_id);
	}

	if (options?.outcome) {
		conditions.push(`al.outcome = $${param_index++}`);
		params.push(options.outcome);
	}

	// TODO: `seq` is assigned at INSERT and an in-transaction row commits later,
	// so a strict `seq >` cursor can miss a row that commits while the stream is
	// down — anchor the gap fill at the cursor minus a margin, or on `created_at`,
	// and de-dupe by `id` (the UI already does)
	if (options?.since_seq != null) {
		conditions.push(`al.seq > $${param_index++}`);
		params.push(options.since_seq);
	}

	const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
	const limit = options?.limit ?? AUDIT_LOG_LIST_LIMIT_DEFAULT;
	const offset = options?.offset ?? 0;

	// An actor id resolves through its actor's account. The direct `account_id`
	// / `target_account_id` JOIN covers a row with no actor id, such as a login
	// or a session revoke.
	return deps.db.query<AuditLogEventWithUsernamesJson>(
		`SELECT ${qualify_columns(AUDIT_LOG_COLUMNS, 'al', audit_log_expr('al'))},
			COALESCE(origin_act_acc.username, origin_acc.username) AS username,
			COALESCE(target_act_acc.username, target_acc.username) AS target_username
		 FROM audit_log al
		 LEFT JOIN actor origin_act ON origin_act.id = al.actor_id
		 LEFT JOIN account origin_act_acc ON origin_act_acc.id = origin_act.account_id
		 LEFT JOIN account origin_acc ON origin_acc.id = al.account_id
		 LEFT JOIN actor target_act ON target_act.id = al.target_actor_id
		 LEFT JOIN account target_act_acc ON target_act_acc.id = target_act.account_id
		 LEFT JOIN account target_acc ON target_acc.id = al.target_account_id
		 ${where} ORDER BY al.seq DESC LIMIT $${param_index++} OFFSET $${param_index}`,
		[...params, limit, offset]
	);
};

/**
 * List `role_grant_create` and `role_grant_revoke` events with resolved
 * usernames, newest first, refused attempts (`outcome` `'failure'`) included.
 */
export const query_audit_log_list_role_grant_history = async (
	deps: QueryDeps,
	limit = AUDIT_LOG_LIST_LIMIT_DEFAULT,
	offset = 0
): Promise<Array<RoleGrantHistoryEventJson>> => {
	// the actor-chained JOIN of `query_audit_log_list_with_usernames`
	return deps.db.query<RoleGrantHistoryEventJson>(
		`SELECT ${qualify_columns(AUDIT_LOG_COLUMNS, 'al', audit_log_expr('al'))},
			COALESCE(origin_act_acc.username, origin_acc.username) AS username,
			COALESCE(target_act_acc.username, target_acc.username) AS target_username
		 FROM audit_log al
		 LEFT JOIN actor origin_act ON origin_act.id = al.actor_id
		 LEFT JOIN account origin_act_acc ON origin_act_acc.id = origin_act.account_id
		 LEFT JOIN account origin_acc ON origin_acc.id = al.account_id
		 LEFT JOIN actor target_act ON target_act.id = al.target_actor_id
		 LEFT JOIN account target_act_acc ON target_act_acc.id = target_act.account_id
		 LEFT JOIN account target_acc ON target_acc.id = al.target_account_id
		 WHERE al.event_type IN ('role_grant_create', 'role_grant_revoke')
		 ORDER BY al.seq DESC LIMIT $1 OFFSET $2`,
		[limit, offset]
	);
};

/**
 * Delete up to `limit` audit rows of one outcome older than `max_age_days` by
 * the database's clock, oldest first, and return how many: one batch of the
 * retention sweep (`cleanup_expired_audit_log`).
 *
 * Twin of the Rust `query_audit_log_delete_expired`.
 *
 * @mutates `audit_log` table - deletes up to `limit` expired rows of `outcome`
 */
export const query_audit_log_delete_expired = async (
	deps: QueryDeps,
	outcome: AuditOutcome,
	max_age_days: number,
	limit: number
): Promise<number> => {
	// Postgres has no DELETE ... LIMIT, so a subquery bounds the batch. It locks in
	// created_at order, so two sweepers on one database wait rather than deadlock.
	const rows = await deps.db.query<{ id: string }>(
		`DELETE FROM audit_log WHERE id IN (SELECT id FROM audit_log WHERE outcome = $1 AND created_at < NOW() - $2::int * INTERVAL '1 day' ORDER BY created_at LIMIT $3 FOR UPDATE) RETURNING id`,
		[outcome, max_age_days, limit]
	);
	return rows.length;
};
