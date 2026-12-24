/**
 * Route specs for database administration: a health check, and a table browser
 * over the `public` schema that lists tables, pages through rows, and deletes a
 * row by primary key. The browser reaches only the tables the app allowlists
 * (`DbRouteOptions.browsable_tables`), less a credential floor
 * (`NON_BROWSABLE_TABLES`).
 *
 * Rows are returned as stored, but for `bytea` values, which read as
 * `<N bytes>`. Each deleted row is audited as `db_admin_row_delete`.
 *
 * @module
 */

import type { Logger } from '@fuzdev/fuz_util/log.ts';
import { meta } from '@fuzdev/fuz_schema/meta.ts';
import {
	array,
	boolean,
	integer,
	literal,
	loose_object,
	max_value,
	min_value,
	nullable,
	number,
	object,
	pipe,
	record,
	regex,
	safe_integer,
	string,
	transform,
	unknown,
	with_default
} from '@fuzdev/fuz_schema/schema.ts';
import { ActingActor } from '../primitive_schemas.ts';

import type { Db, DbType } from '../db/db.ts';
import { define_route, type RouteSpec } from './route_spec.ts';
import { route_fail, route_ok } from './route_result.ts';
import {
	transaction_with_post_commit_rollback,
	type RequestEffectsContext
} from './pending_effects.ts';
import {
	REST_DATABASE_CONNECTION_FAILED,
	REST_FOREIGN_KEY_VIOLATION,
	REST_ROW_NOT_FOUND,
	REST_TABLE_NO_PRIMARY_KEY,
	REST_TABLE_NOT_DELETABLE,
	REST_TABLE_NOT_FOUND
} from './error_schemas.ts';
import { assert_valid_sql_identifier, VALID_SQL_IDENTIFIER } from '../db/sql_identifier.ts';
import { pg_error_code } from '../db/pg_error.ts';
import type { AuditEmitter } from '../auth/audit_emitter.ts';

export interface TableInfo {
	table_name: string;
}

export interface TableWithCount {
	name: string;
	row_count: number;
}

export interface PrimaryKeyInfo {
	column_name: string;
}

/** A column as `information_schema.columns` describes it. */
export interface ColumnInfo {
	column_name: string;
	data_type: string;
	/** `'YES'` or `'NO'`. */
	is_nullable: string;
}

// the spellings `query_int` reads as an integer: decimal digits with an optional sign
const QUERY_INT_PATTERN = /^[+-]?\d+$/;

/**
 * A strict integer query param with bounds and a default — accepts exactly
 * the spellings the Rust twin's `str::parse::<i64>` does (`[+-]?digits`), so
 * the twins refuse the same ones (`""`, `" 5"`, `"1e2"`, `"5.0"`, `"0x10"`),
 * then a safe integer within `[min, max]`. An absent param is `fallback`.
 *
 * The surface writes it as a string with `QUERY_INT_PATTERN`, its bounds in
 * the description: the steps after the `transform` read a number JSON Schema
 * can't say the string becomes.
 */
const query_int = (min: number, max: number, fallback: number) =>
	meta(
		with_default(
			pipe(
				pipe(string, regex(QUERY_INT_PATTERN), transform(Number)),
				safe_integer,
				min_value(min),
				max_value(max)
			),
			fallback
		),
		{ description: `an integer from ${min} to ${max}, as decimal digits with an optional sign` }
	);

/** A count or position the db routes answer with: a non-negative integer. */
const Count = pipe(number, integer, min_value(0));

/** A table name in a path: a valid SQL identifier. */
const TableName = pipe(string, regex(VALID_SQL_IDENTIFIER));

/** Default page size for `GET /tables/:name` rows. */
export const DB_TABLE_ROWS_DEFAULT_LIMIT = 100;
/** Maximum page size for `GET /tables/:name` rows. */
export const DB_TABLE_ROWS_LIMIT_MAX = 1000;

/**
 * Milliseconds one statement may run in the table-list, table-detail, and
 * row-`DELETE` transactions (`SET LOCAL statement_timeout`). It bounds each
 * statement, not the request: the table list counts its tables one after
 * another.
 *
 * On a route remounted with `transaction: false` it covers only the row delete's
 * own transaction. The reads run without it.
 */
export const DB_ADMIN_STATEMENT_TIMEOUT_MS = 5000;

/** What every answer of the three reads carries, so no browser or proxy cache keeps a table's rows. */
const READ_RESPONSE_HEADERS = { 'Cache-Control': 'no-store' } as const;

/**
 * Tables the browser can never expose, whatever `browsable_tables` names —
 * the credential floor, subtracted from the consumer's allowlist and not
 * overridable:
 *
 * - `account` — the one surface that would return the argon2 password-hash
 *   corpus in bulk (no other route returns a hash).
 * - `auth_session` / `api_token` — credential digests plus per-account
 *   session/token metadata.
 * - `bootstrap_lock` — the first-admin gate; its row is load-bearing state,
 *   not content.
 *
 * A table on the floor answers exactly like one that doesn't exist (404
 * `table_not_found`) so the browser doesn't confirm its presence.
 */
export const NON_BROWSABLE_TABLES: ReadonlyArray<string> = Object.freeze([
	'account',
	'auth_session',
	'api_token',
	'bootstrap_lock'
]);

/**
 * Tables this endpoint refuses to delete rows from, whatever their key shape.
 *
 * One rule — a generic storage endpoint has no business deleting a
 * row whose meaning lives in the domain layer:
 *
 * - `audit_log` — the trail and the tamper path would otherwise be the same
 *   surface. It is also part of how revocation propagates: the revocation guard
 *   (`create_revocation_guard`) closes live connections by listening to audit
 *   events, so a raw row delete here is invisible to it.
 * - `bootstrap_lock` — deleting the singleton closes bootstrap for good:
 *   `is_bootstrap_available` reads a missing row as unavailable (logged as an
 *   error), so a database that has not bootstrapped never can until the row
 *   is restored.
 * - `app_settings` — deleting the singleton makes every settings read throw.
 * - `actor` and `role_grant` — authority. A row delete removes a persona or a
 *   role past the keeper and last-admin guards of `role_grant_revoke` and
 *   `account_delete`, and writes none of their audit events, so the
 *   revocation guard closes no live connection. Revoke through those verbs.
 * - `role_grant_offer` and `invite` — the paths to authority. A row delete
 *   only narrows access, but it writes no `role_grant_offer_retract` or
 *   `invite_delete` row and sends the offer's recipient nothing, and deleting
 *   an accepted offer leaves its grant's `source_offer_id` naming a row that is
 *   gone. Retract or delete through `role_grant_offer_retract` and
 *   `invite_delete`.
 * - `cell` and `cell_grant` — content whose delete is a domain verb. A row
 *   delete hard-deletes the cell (cascading its grants, fields and members)
 *   where `cell_delete` soft-deletes it under the cell's scope lock, so a
 *   grant or offer racing it at that cell-backed scope is not serialized
 *   against it, and it writes no `cell_delete` or `cell_grant_revoke` row.
 *   Delete through `cell_delete` and `cell_grant_revoke`.
 * - `schema_version` — the migration tracker. Its composite key is refused
 *   already; naming it holds if the key ever changes.
 *
 * Consumers extend this with `DbRouteOptions.non_deletable_tables` — the
 * builtin set is a floor, never replaced.
 */
export const NON_DELETABLE_TABLES: ReadonlyArray<string> = Object.freeze([
	'audit_log',
	'bootstrap_lock',
	'app_settings',
	'actor',
	'role_grant',
	'role_grant_offer',
	'invite',
	'cell',
	'cell_grant',
	'schema_version'
]);

/**
 * What the db routes need of the app's deps. An `AppDeps` or a `RouteFactoryDeps`
 * (`auth/deps.ts`) satisfies it.
 */
export interface DbRouteDeps {
	/**
	 * Writes the `db_admin_row_delete` row in the delete's transaction, so the
	 * two commit together or not at all.
	 */
	audit: Pick<AuditEmitter, 'emit'>;
}

export interface DbRouteOptions {
	db_type: DbType;
	db_name: string;
	/**
	 * The tables the browser exposes, in the table list, table detail, and row
	 * `DELETE` alike. There is no "all", so a new table stays hidden until it is
	 * named. `NON_BROWSABLE_TABLES` is subtracted even when named. The table list
	 * leaves out a name that matches no table. A view can be listed, and has no
	 * deletable rows.
	 */
	browsable_tables: ReadonlyArray<string>;
	/**
	 * App-specific stats, spread over the health response's own keys, which one
	 * of the same name replaces. A throw answers the 503
	 * `database_connection_failed`.
	 */
	extra_stats?: (db: Db) => Promise<Record<string, unknown>>;
	/** Receives a failed health check's error, and the constraint that blocked a delete. */
	log?: Logger;
	/**
	 * Consumer tables to exclude from row deletion, unioned with the builtin
	 * `NON_DELETABLE_TABLES` (which this never replaces).
	 */
	non_deletable_tables?: ReadonlyArray<string>;
}

/**
 * Resolve a table's primary-key column names in key order
 * (`key_column_usage.ordinal_position`). Empty for a table with no primary key;
 * length `> 1` for a composite primary key. Every column is returned, since a
 * delete by one column of a composite key over-matches.
 */
const query_primary_key_columns = async (db: Db, name: string): Promise<Array<string>> => {
	const pk_rows = await db.query<PrimaryKeyInfo>(
		`SELECT kcu.column_name
		 FROM information_schema.table_constraints tc
		 JOIN information_schema.key_column_usage kcu
		   ON tc.constraint_name = kcu.constraint_name
		   AND tc.table_schema = kcu.table_schema
		   AND tc.table_name = kcu.table_name
		 WHERE tc.constraint_type = 'PRIMARY KEY'
		   AND tc.table_schema = 'public'
		   AND tc.table_name = $1
		 ORDER BY kcu.ordinal_position`,
		[name]
	);
	return pk_rows.map((row) => row.column_name);
};

/**
 * Whether `name` is a table or view in the `public` schema. Both the detail and
 * row-`DELETE` routes gate on this before interpolating the name into SQL, so
 * an unknown table is a 404 rather than a raw PG error.
 */
const query_table_exists = async (db: Db, name: string): Promise<boolean> => {
	const row = await db.query_one<TableInfo>(
		`SELECT table_name FROM information_schema.tables
		 WHERE table_schema = 'public' AND table_name = $1`,
		[name]
	);
	return row !== undefined;
};

/**
 * Create the database administration route specs: `GET /health`,
 * `GET /tables`, `GET /tables/:name`, and `DELETE /tables/:name/rows/:id`. The
 * paths are relative, to mount under a prefix (`prefix_route_specs`).
 *
 * `GET /tables/:name` pages by `limit` and `offset`, in primary-key order. A table
 * with no key has no stable order, so its pages can repeat or skip rows. A `limit`
 * or `offset` out of range is refused with a 400, not clamped. The `DELETE` takes a
 * browsable table with a single-column primary key, unless `NON_DELETABLE_TABLES`
 * or `DbRouteOptions.non_deletable_tables` names it.
 *
 * Every route requires the `keeper` role over a daemon token. That credential
 * gate is what keeps api tokens out, so a consumer that rewrites `auth` to admit
 * them should also declare `RouteAuth.required_scope`.
 */
export const create_db_route_specs = (
	deps: DbRouteDeps,
	options: DbRouteOptions
): Array<RouteSpec> => {
	const { db_type, db_name, browsable_tables, extra_stats, log, non_deletable_tables } = options;

	const non_deletable: ReadonlySet<string> = new Set([
		...NON_DELETABLE_TABLES,
		...(non_deletable_tables ?? [])
	]);

	// The credential floor is subtracted, not merely documented — a consumer
	// naming `account` in its allowlist still gets no `account` browsing.
	const browsable: ReadonlySet<string> = new Set(
		browsable_tables.filter((name) => !NON_BROWSABLE_TABLES.includes(name))
	);

	// `SET` can't be parameterized; the value is a module constant, never input.
	const set_statement_timeout = async (db: Db): Promise<void> => {
		await db.query(`SET LOCAL statement_timeout = ${DB_ADMIN_STATEMENT_TIMEOUT_MS}`);
	};

	/**
	 * The shared masked gate prologue for the detail and row-`DELETE`
	 * handlers: allowlist check (before any catalog read), then the statement
	 * timeout, then existence — an unbrowsable table and a missing one get
	 * the same 404 from the same place, so the masking invariant has one
	 * home. Returns whether the table is browsable AND exists.
	 */
	const gate_browsable_table = async (db: Db, name: string): Promise<boolean> => {
		if (!browsable.has(name)) return false;
		await set_statement_timeout(db);
		return query_table_exists(db, name);
	};

	return [
		define_route({
			method: 'GET',
			path: '/health',
			auth: {
				account: 'required',
				actor: 'required',
				roles: ['keeper'],
				credential_types: ['daemon_token']
			},
			description: 'Database health and stats',
			query: object({ acting: ActingActor }),
			input: literal(null),
			output: loose_object({ connected: boolean }),
			errors: [REST_DATABASE_CONNECTION_FAILED],
			response_headers: READ_RESPONSE_HEADERS,
			handler: async (route) => {
				try {
					await route.db.query('SELECT 1');

					// Deliberately schema-wide (not allowlist-filtered): the count
					// is a did-migrations-run diagnostic, and a bare number leaks
					// no table contents or names.
					const table_result = await route.db.query<{ count: string }>(
						`SELECT COUNT(*) as count FROM information_schema.tables WHERE table_schema = 'public'`
					);
					const table_count = table_result[0] ? parseInt(table_result[0].count, 10) : 0;

					const stats = extra_stats ? await extra_stats(route.db) : {};

					return route_ok({
						connected: true,
						type: db_type,
						name: db_name,
						table_count,
						...stats
					});
				} catch (err) {
					log?.error('Database health check failed:', err);
					return route_fail(REST_DATABASE_CONNECTION_FAILED, { connected: false, type: db_type });
				}
			}
		}),
		define_route({
			method: 'GET',
			path: '/tables',
			auth: {
				account: 'required',
				actor: 'required',
				roles: ['keeper'],
				credential_types: ['daemon_token']
			},
			description: 'List browsable tables with row counts',
			query: object({ acting: ActingActor }),
			input: literal(null),
			output: loose_object({
				tables: array(object({ name: string, row_count: Count }))
			}),
			response_headers: READ_RESPONSE_HEADERS,
			transaction: true,
			handler: async (route) => {
				await set_statement_timeout(route.db);
				// Existence still comes from `information_schema` — a listed table
				// that hasn't migrated in yet is silently absent, not a 500.
				const table_names = await route.db.query<TableInfo>(
					`SELECT table_name FROM information_schema.tables
					 WHERE table_schema = 'public'
					 ORDER BY table_name`
				);

				const tables: Array<TableWithCount> = [];
				for (const { table_name } of table_names) {
					if (!browsable.has(table_name)) continue;
					const result = await route.db.query_one<{ count: string }>(
						`SELECT COUNT(*) as count FROM "${assert_valid_sql_identifier(table_name)}"`
					);
					tables.push({
						name: table_name,
						row_count: result ? parseInt(result.count, 10) : 0
					});
				}

				return route_ok({ tables });
			}
		}),
		define_route({
			method: 'GET',
			path: '/tables/:name',
			auth: {
				account: 'required',
				actor: 'required',
				roles: ['keeper'],
				credential_types: ['daemon_token']
			},
			description: 'Get table columns and rows (paginated)',
			params: object({ name: TableName }),
			query: object({
				acting: ActingActor,
				offset: query_int(0, Number.MAX_SAFE_INTEGER, 0),
				limit: query_int(1, DB_TABLE_ROWS_LIMIT_MAX, DB_TABLE_ROWS_DEFAULT_LIMIT)
			}),
			input: literal(null),
			errors: [REST_TABLE_NOT_FOUND],
			response_headers: READ_RESPONSE_HEADERS,
			output: loose_object({
				columns: array(object({ column_name: string, data_type: string, is_nullable: string })),
				rows: array(record(unknown)),
				total: Count,
				offset: Count,
				limit: Count,
				primary_key: nullable(string),
				deletable: boolean
			}),
			transaction: true,
			handler: async (route) => {
				const { name } = route.params;
				const { offset, limit } = route.query;

				// Allowlist gate, masked: an unlisted (or floor) table answers
				// exactly like one that doesn't exist.
				if (!(await gate_browsable_table(route.db, name))) {
					return route_fail(REST_TABLE_NOT_FOUND);
				}

				// `udt_name` is internal (drives the byte-value placeholder;
				// `data_type` reports only `ARRAY` for array columns) — it is
				// stripped from the response so the wire shape twins Rust's.
				const column_rows = await route.db.query<ColumnInfo & { udt_name: string }>(
					`SELECT column_name, data_type, is_nullable, udt_name
					 FROM information_schema.columns
					 WHERE table_schema = 'public' AND table_name = $1
					 ORDER BY ordinal_position`,
					[name]
				);
				const columns: Array<ColumnInfo> = column_rows.map(
					({ column_name, data_type, is_nullable }) => ({ column_name, data_type, is_nullable })
				);

				const count_result = await route.db.query_one<{ count: string }>(
					`SELECT COUNT(*) as count FROM "${assert_valid_sql_identifier(name)}"`
				);
				const total = count_result ? parseInt(count_result.count, 10) : 0;

				// Surface a single-column PK for the delete affordance; a
				// composite (or absent) PK has no single deletable column, so
				// report null — twinning the row-DELETE's single-column rule.
				const pk_columns = await query_primary_key_columns(route.db, name);
				const primary_key = pk_columns.length === 1 ? pk_columns[0]! : null;
				// `deletable` is exactly what the row-DELETE will accept, so a
				// client can hide the affordance rather than discover the refusal.
				// `primary_key` stays a truthful report of the key shape — a policy
				// exclusion must not masquerade as one.
				const deletable = primary_key !== null && !non_deletable.has(name);

				// byte values never leave the server — a full page of e.g.
				// `fact.bytes` would otherwise materialize GiBs in one response.
				// The column stays in the result with a `<N bytes>` placeholder
				// per cell (NULL stays NULL); `columns` metadata is untouched.
				// Keyed on `udt_name` so `bytea[]` (`data_type: 'ARRAY'`,
				// `udt_name: '_bytea'`) is covered too — `octet_length` doesn't
				// take arrays, so those report the stored `pg_column_size`.
				const select_list =
					column_rows.length === 0 // zero-column tables are legal PG
						? '*'
						: column_rows
								.map(({ column_name, udt_name }) => {
									const ident = assert_valid_sql_identifier(column_name);
									if (udt_name === 'bytea')
										return `('<' || octet_length("${ident}") || ' bytes>') AS "${ident}"`;
									if (udt_name === '_bytea')
										return `('<' || pg_column_size("${ident}") || ' bytes>') AS "${ident}"`;
									return `"${ident}"`;
								})
								.join(', ');
				// paged by the primary key, so an offset walks a stable order
				// (without one Postgres promises none, and a page could repeat or
				// skip rows); a table with no key keeps the unordered read, as the
				// Rust twin does. Each key column is qualified with the table: a bare
				// name in `ORDER BY` resolves to an output column first, and a bytea
				// key's output is its `<N bytes>` placeholder, which would order
				// nearly every row as a tie.
				const table = assert_valid_sql_identifier(name);
				const order_by =
					pk_columns.length === 0
						? ''
						: ` ORDER BY ${pk_columns.map((c) => `"${table}"."${assert_valid_sql_identifier(c)}"`).join(', ')}`;
				const rows = await route.db.query<Record<string, unknown>>(
					`SELECT ${select_list} FROM "${table}"${order_by} LIMIT $1 OFFSET $2`,
					[limit, offset]
				);

				return route_ok({ columns, rows, total, offset, limit, primary_key, deletable });
			}
		}),
		define_route({
			method: 'DELETE',
			path: '/tables/:name/rows/:id',
			auth: {
				account: 'required',
				actor: 'required',
				roles: ['keeper'],
				credential_types: ['daemon_token']
			},
			description: 'Delete a row by primary key',
			params: object({ name: TableName, id: string }),
			query: object({ acting: ActingActor }),
			input: literal(null),
			output: loose_object({ success: boolean }),
			errors: [
				REST_TABLE_NOT_DELETABLE,
				REST_TABLE_NO_PRIMARY_KEY,
				REST_TABLE_NOT_FOUND,
				REST_ROW_NOT_FOUND,
				REST_FOREIGN_KEY_VIOLATION
			],
			handler: async (route) => {
				const { name, id } = route.params;

				// Same allowlist gate and masking as the detail route — an
				// unbrowsable table exposes no rows to delete either.
				if (!(await gate_browsable_table(route.db, name))) {
					return route_fail(REST_TABLE_NOT_FOUND);
				}

				// Policy exclusion (`NON_DELETABLE_TABLES`), checked before the key shape.
				// 400 rather than 403: it says nothing about the caller's authority.
				if (non_deletable.has(name)) {
					return route_fail(REST_TABLE_NOT_DELETABLE);
				}

				// Single-column primary keys only. Deleting by a single
				// `WHERE "<col>" = $1` is safe only when the PK is exactly one
				// column: on a composite PK that filter matches every row sharing
				// the column's value and silently over-deletes (deleting one
				// cell_field row would wipe every field of that name on every
				// cell); an absent PK has nothing to target. Refuse both.
				const pk_columns = await query_primary_key_columns(route.db, name);
				if (pk_columns.length !== 1) {
					return route_fail(REST_TABLE_NO_PRIMARY_KEY);
				}
				const pk_column = pk_columns[0]!;

				// The delete and its audit row are one transaction: the route's, or —
				// remounted with `transaction: false` — one opened here around just
				// them, so the row is written with the delete either way.
				const delete_row = async (tx_ctx: RequestEffectsContext) => {
					// A refusal below answers from a failed DELETE, which on PostgreSQL
					// aborts the transaction. The route's own is rolled back by
					// `route_fail` anyway, but one opened here (the `transaction: false`
					// remount) commits on a refusal: aborted, its COMMIT would come back
					// as a ROLLBACK, which the pg driver throws on (`db/db_pg.ts`). A
					// savepoint keeps the failure out of it.
					await tx_ctx.db.query('SAVEPOINT db_admin_row_delete');
					let deleted_id: string;
					try {
						// Typed PK compare, twinning the Rust spine: `$1` travels as an
						// untyped text-format parameter, so PG infers the PK column's
						// type and coerces the id with that type's input function —
						// index-scan deletes and canonical per-type semantics (citext
						// case-insensitivity, char(n) padding, any valid uuid spelling).
						// An id that cannot be a value of the PK type errors at bind.
						// `RETURNING "<pk>"::text` reads back only the PK cell — the
						// deleted row's other values (e.g. a bytea column) are never
						// materialized — so the audit trail records the row's canonical
						// PK rendering rather than whatever spelling the URL supplied.
						const pk_ident = assert_valid_sql_identifier(pk_column);
						const result = await tx_ctx.db.query<{ pk_text: string }>(
							`DELETE FROM "${assert_valid_sql_identifier(
								name
							)}" WHERE "${pk_ident}" = $1 RETURNING "${pk_ident}"::text AS pk_text`,
							[id]
						);

						if (result.length === 0) {
							return route_fail(REST_ROW_NOT_FOUND);
						}
						deleted_id = result[0]!.pk_text;
					} catch (err) {
						const code = pg_error_code(err);
						// 22P02 invalid_text_representation / 22003 numeric_value_out_of_range
						// / 22007 invalid_datetime_format / 22008 datetime_field_overflow
						// (a malformed date or timestamp, and one the calendar doesn't
						// have) / 22021 character_not_in_repertoire: the id cannot be
						// coerced to the PK column's type — or cannot even be a text value
						// (a NUL byte, rejected by the server encoding whatever the PK
						// type) — so no row can match; answer with the same masked 404
						// as a typed miss.
						// A trigger on the table that raises one of these itself reads the same.
						// TODO: other codes answer 500, such as bad `bytea` hex (22023)
						const uncoercible =
							code === '22P02' ||
							code === '22003' ||
							code === '22007' ||
							code === '22008' ||
							code === '22021';
						// 23503 foreign_key_violation / 23001 restrict_violation — the
						// same referencing-row refusal. Which one depends on the
						// constraint: `ON DELETE RESTRICT` raises 23001 on PG 18, PGlite
						// and pglet (23503 on PG ≤17), and `NO ACTION` — the default,
						// when the constraint names no action — raises 23503 on all of
						// them.
						const referenced = code === '23503' || code === '23001';
						// anything else fails the request, and the transaction rolls back
						// whole
						if (!uncoercible && !referenced) throw err;
						await tx_ctx.db.query('ROLLBACK TO SAVEPOINT db_admin_row_delete');
						if (uncoercible) {
							return route_fail(REST_ROW_NOT_FOUND);
						}
						const pg_err = err as Error & { detail?: string; constraint?: string };
						log?.warn('Foreign key violation:', pg_err.detail, pg_err.constraint);
						return route_fail(REST_FOREIGN_KEY_VIOLATION);
					}

					// The trail for the trail-adjacent surface: every successful row
					// delete through this endpoint is audited, in the delete's
					// transaction, so the row commits with the delete or neither does.
					// Outside the savepoint's `try`, so a refused audit write fails the
					// request (and rolls the delete back) rather than reading as a row
					// refusal. Attributed to the acting actor the role gate admitted.
					await deps.audit.emit(tx_ctx, {
						event_type: 'db_admin_row_delete',
						account_id: route.auth.account.id,
						actor_id: route.auth.actor.id,
						ip: route.client_ip,
						metadata: { table: name, pk_column, id: deleted_id }
					});

					return route_ok({ success: true });
				};
				if (route.db.in_transaction) return delete_row(route);
				return transaction_with_post_commit_rollback(route, async (tx_ctx) => {
					// the gate's `SET LOCAL` ran on the pool, outside this transaction
					await set_statement_timeout(tx_ctx.db);
					return delete_row(tx_ctx);
				});
			}
		})
	];
};
