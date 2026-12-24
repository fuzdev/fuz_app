import '../assert_dev_env.ts';

/**
 * Helpers for suites that run several spines over one database (a
 * `TestDatabase`, on a `pglet_server` or PostgreSQL): the backend swap
 * (`testing/cross_backend/backend_swap.ts`, one backend at a time) and both
 * spines live (`testing/cross_backend/backend_both_live.ts`, at once).
 *
 * @module
 */

import { createHash } from 'node:crypto';
import { assert } from 'vitest';
import type { Schema } from '@fuzdev/fuz_schema/schema.ts';

import { SessionAccountJson } from '../../auth/account_schema.ts';
import { InviteFindOutput } from '../../auth/admin_action_specs.ts';
import { DAEMON_TOKEN_HEADER } from '../../auth/daemon_token.ts';
import type { Db } from '../../db/db.ts';
import { query_schema_version_has_checksum } from '../../db/migrate.ts';
import {
	ERROR_AUTHENTICATION_REQUIRED,
	ERROR_INSUFFICIENT_PERMISSIONS
} from '../../http/error_schemas.ts';
import { DbInvariantRows } from '../db_invariant_queries.ts';
import { assert_db_invariant_rows } from '../db_invariants.ts';
import { create_fetch_transport, type FetchTransport } from '../transports/fetch_transport.ts';
import type { BackendConfig } from './backend_config.ts';
import { cross_rpc_call, error_reason, expect_output, type RpcResult } from './cross_rpc.ts';
import { spawn_backend, type BackendHandle } from './spawn_backend.ts';

/** The env var a backend's database URL rides in on both spine families. */
const DATABASE_URL_ENV = 'DATABASE_URL';

/** The cookie-signing keys env var both spine families read. */
const COOKIE_KEYS_ENV = 'SECRET_FUZ_COOKIE_KEYS';

/** The backdoors every shared-database suite drives: the drain and the invariants. */
export const SHARED_DATABASE_BACKDOORS = [
	'_testing_drain_effects',
	'_testing_db_invariants'
] as const;

/**
 * One order of a shared-database suite: the two configs it runs over the one
 * database. `BackendSwapTestOptions.orders` and `BackendBothLiveTestOptions.orders`
 * say what each side does.
 */
export interface SharedDatabaseOrder {
	/** Names the order's `describe`. */
	readonly label: string;
	readonly first: BackendConfig;
	readonly second: BackendConfig;
}

/** One table's content: its row count and a digest of its rows as text, sorted. */
export interface SharedDatabaseTableContent {
	readonly rows: number;
	readonly digest: string;
}

/**
 * The migrations a database holds (with when each was applied and the checksum
 * recorded, `null` on a tracker without the column) and every
 * table's content, keyed `schema.table` — a row added, deleted or changed in
 * place changes its table's digest.
 */
export interface SharedDatabaseSnapshot {
	readonly schema_version: ReadonlyArray<Record<string, unknown>>;
	readonly tables: Readonly<Record<string, SharedDatabaseTableContent>>;
}

/**
 * One table's content: every column cast to text by the engine, so a value
 * reads exactly as stored (no driver parsing, no lost precision), each row
 * serialized and the rows sorted and digested here rather than in SQL, since
 * the shared database may be a `pglet_server`, and pglet has no `string_agg`.
 */
const read_table_content = async (
	db: Db,
	schemaname: string,
	tablename: string
): Promise<SharedDatabaseTableContent> => {
	const columns = await db.query<{ column_name: string }>(
		'SELECT column_name FROM information_schema.columns ' +
			'WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position',
		[schemaname, tablename]
	);
	const select = columns
		.map(({ column_name }, i) => `"${column_name.replaceAll('"', '""')}"::text AS c${i}`)
		.join(', ');
	const rows = await db.query<Record<string, string | null>>(
		`SELECT ${select || 'NULL'} FROM "${schemaname}"."${tablename}"`
	);
	const lines = rows
		.map((row) => JSON.stringify(columns.map((_, i) => row[`c${i}`] ?? null)))
		.sort();
	return {
		rows: rows.length,
		digest: createHash('sha256').update(lines.join('\n')).digest('hex')
	};
};

/**
 * Read the migrations and every table's content over `db`. Read it after the
 * backends' drains (`drain_backend_effects`), or a detached write may land
 * after it.
 *
 * @param db - a direct connection to the shared database
 */
export const read_shared_database_snapshot = async (db: Db): Promise<SharedDatabaseSnapshot> => {
	const checksum_sql = (await query_schema_version_has_checksum(db))
		? 'checksum'
		: 'NULL AS checksum';
	const schema_version = await db.query<Record<string, unknown>>(
		`SELECT namespace, name, sequence, applied_at::text AS applied_at, ${checksum_sql}
		 FROM schema_version ORDER BY namespace, sequence`
	);
	const tables = await db.query<{ schemaname: string; tablename: string }>(
		'SELECT schemaname, tablename FROM pg_tables ' +
			"WHERE schemaname NOT IN ('pg_catalog', 'information_schema') ORDER BY schemaname, tablename"
	);
	const content: Record<string, SharedDatabaseTableContent> = {};
	for (const { schemaname, tablename } of tables) {
		content[`${schemaname}.${tablename}`] = await read_table_content(db, schemaname, tablename);
	}
	return { schema_version, tables: content };
};

/**
 * The tables whose content differs between two snapshots, sorted — a table
 * present in only one counts as changed. Each is its `schema.table` key.
 */
export const to_changed_tables = (
	before: SharedDatabaseSnapshot,
	after: SharedDatabaseSnapshot
): Array<string> => {
	const names = new Set([...Object.keys(before.tables), ...Object.keys(after.tables)]);
	return [...names]
		.filter((name) => before.tables[name]?.digest !== after.tables[name]?.digest)
		.sort();
};

/**
 * Each way `configs` can't share `database_url`: they must name it in
 * `DATABASE_URL` (compared as exact strings, so two spellings of one database
 * are refused), share the session cookie name and a set
 * `SECRET_FUZ_COOKIE_KEYS` (a cookie one spine signs, another must verify),
 * and declare the `SHARED_DATABASE_BACKDOORS`.
 *
 * @param database_url - the `postgres://` database they share (a `TestDatabase`'s URL)
 * @returns the problems, empty when they can share it
 */
export const to_shared_database_problems = (
	configs: ReadonlyArray<BackendConfig>,
	database_url: string
): Array<string> => {
	const problems: Array<string> = [];
	const cookie_names = new Set(configs.map((config) => config.cookie_name));
	if (cookie_names.size > 1) {
		problems.push(`cookie names differ (${[...cookie_names].join(', ')})`);
	}
	const cookie_keys = configs.map((config) => config.env[COOKIE_KEYS_ENV]);
	if (cookie_keys.every((keys) => keys === undefined)) {
		problems.push(`no config sets ${COOKIE_KEYS_ENV}`);
	} else if (new Set(cookie_keys).size > 1) {
		problems.push(`${COOKIE_KEYS_ENV} differs`);
	}
	for (const config of configs) {
		const url = config.env[DATABASE_URL_ENV];
		if (url === undefined) {
			problems.push(`${config.name} sets no ${DATABASE_URL_ENV}`);
		} else if (url !== database_url) {
			problems.push(`${config.name}'s ${DATABASE_URL_ENV} is not the shared database`);
		}
		for (const method of SHARED_DATABASE_BACKDOORS) {
			if (!config.capabilities.testing_backdoors.includes(method)) {
				problems.push(`${config.name} doesn't declare ${method}`);
			}
		}
	}
	return problems;
};

/**
 * A spawned backend, held where an `afterEach` or `afterAll` can reach it: a
 * test that times out leaves its body running and the backend up, so the next
 * spawn would find the port taken.
 */
export interface LiveBackend {
	handle: BackendHandle | null;
}

/**
 * Spawn `config`, run `body`, tear the backend down, and return what `body`
 * returned. A teardown failure (such as an exit other than `0`, or an
 * unexpected error in the log) rejects. When `body` rejects, its error is
 * rethrown and a teardown failure is only logged.
 *
 * @param live - holds the handle while `body` runs, and `null` once teardown starts,
 *   unless a later call has put its own handle there
 */
export const with_live_backend = async <T>(
	config: BackendConfig,
	live: LiveBackend,
	body: (handle: BackendHandle) => Promise<T>
): Promise<T> => {
	const handle = await spawn_backend(config);
	live.handle = handle;
	/** Clears `live`, unless this call's test timed out and a later one holds it. */
	const release = (): void => {
		if (live.handle === handle) live.handle = null;
	};
	let result: T;
	try {
		result = await body(handle);
	} catch (err) {
		release();
		await handle.teardown().catch((teardown_error: unknown) => console.error(teardown_error));
		throw err;
	}
	release();
	await handle.teardown();
	return result;
};

/**
 * Tear down a backend left running — one whose test timed out — logging a
 * failed teardown rather than throwing. Clears `live`, and does nothing when it
 * holds no handle.
 */
export const teardown_live_backend = async (live: LiveBackend): Promise<void> => {
	const { handle } = live;
	if (!handle) return;
	live.handle = null;
	await handle.teardown().catch((err: unknown) => console.error(err));
};

/**
 * A transport on `config`'s backend, holding `cookies` when given. It sends
 * `config.base_url` as the `Origin` by default, and none when `origin` is `null`,
 * as a bearer or daemon token requires.
 *
 * @param cookies - `Set-Cookie` lines to start the jar with
 */
export const backend_transport = (
	config: BackendConfig,
	cookies?: ReadonlyArray<string>,
	origin?: null
): FetchTransport =>
	create_fetch_transport({
		base_url: config.base_url,
		...(cookies && { initial_cookies: cookies }),
		...(origin === null && { origin: null })
	});

/**
 * Call `method` on `config`'s RPC endpoint over `transport` (`cross_rpc_call`). A
 * JSON-RPC refusal resolves, with its `error`.
 */
export const backend_rpc = (
	config: BackendConfig,
	transport: FetchTransport,
	method: string,
	params: unknown,
	headers: Record<string, string> = {}
): Promise<RpcResult> => cross_rpc_call(transport, config.rpc_path, method, params, headers);

/**
 * Call `method` as the session in `cookies`, on a fresh transport, and return its
 * parsed output. A refusal, or a result `output` doesn't parse, fails the test.
 *
 * @param cookies - the session's `Set-Cookie` lines
 */
export const backend_rpc_as = async <T>(
	config: BackendConfig,
	cookies: ReadonlyArray<string>,
	method: string,
	params: unknown,
	output: Schema<T, any>
): Promise<T> =>
	expect_output(
		await backend_rpc(config, backend_transport(config, cookies), method, params),
		output
	);

/**
 * Call a `_testing_*` backdoor with the backend's daemon token. It sends no
 * `Origin`, since a token beside one is ignored. The token acts as the keeper, so a
 * backend that has found no keeper account answers 401.
 */
export const backend_daemon_rpc = (handle: BackendHandle, method: string): Promise<RpcResult> =>
	backend_rpc(handle.config, backend_transport(handle.config, undefined, null), method, undefined, {
		[DAEMON_TOKEN_HEADER]: handle.daemon_token
	});

/**
 * Wait for the backend's detached writes before a snapshot or a teardown
 * (`testing_drain_effects_action_spec`). Fails the test when the call is refused.
 */
export const drain_backend_effects = async (handle: BackendHandle): Promise<void> => {
	const drained = await backend_daemon_rpc(handle, '_testing_drain_effects');
	assert.deepStrictEqual(drained.result, { ok: true }, `${handle.config.name}: the drain answers`);
};

/**
 * Assert no database invariant is broken, as `handle`'s backend reads them
 * (`_testing_db_invariants`).
 */
export const assert_backend_invariants = async (handle: BackendHandle): Promise<void> => {
	const answer = expect_output(
		await backend_daemon_rpc(handle, '_testing_db_invariants'),
		DbInvariantRows
	);
	assert_db_invariant_rows(answer.rows, handle.config.name);
};

/** A REST answer: its status, parsed body (`null` when empty) and `Set-Cookie` lines. */
export interface BackendJsonAnswer {
	readonly status: number;
	readonly body: unknown;
	readonly set_cookies: Array<string>;
}

/**
 * Send `body` as a JSON `POST` to a REST route.
 *
 * @throws SyntaxError when the answer's body is neither empty nor JSON
 */
export const backend_post_json = async (
	transport: FetchTransport,
	path: string,
	body: unknown
): Promise<BackendJsonAnswer> => {
	const res = await transport(path, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body)
	});
	const text = await res.text();
	return {
		status: res.status,
		body: text ? JSON.parse(text) : null,
		set_cookies: res.headers.getSetCookie()
	};
};

/**
 * Who a credential authenticates as on `config`'s backend (`account_verify`):
 * an account id, or `null` on a 401 `authentication_required`. Any other refusal
 * fails the test.
 *
 * @param credential - a session's `Set-Cookie` lines or a bearer token
 */
export const verified_account_id = async (
	config: BackendConfig,
	credential: { cookies: ReadonlyArray<string> } | { bearer: string }
): Promise<string | null> => {
	const res =
		'cookies' in credential
			? await backend_rpc(
					config,
					backend_transport(config, credential.cookies),
					'account_verify',
					undefined
				)
			: // Origin-free: a bearer beside an `Origin` is discarded as browser context
				await backend_rpc(
					config,
					backend_transport(config, undefined, null),
					'account_verify',
					undefined,
					{ authorization: `Bearer ${credential.bearer}` }
				);
	if (res.status === 401) {
		assert.strictEqual(error_reason(res), ERROR_AUTHENTICATION_REQUIRED);
		return null;
	}
	return expect_output(res, SessionAccountJson).id;
};

/**
 * Whether a session passes the admin gate: `invite_find` answered (`true`) or
 * refused 403 `insufficient_permissions` (`false`). Any other refusal, a dead
 * session's 401 included, fails the test.
 *
 * @param cookies - the session's `Set-Cookie` lines
 */
export const passes_admin_gate = async (
	config: BackendConfig,
	cookies: ReadonlyArray<string>
): Promise<boolean> => {
	const res = await backend_rpc(
		config,
		backend_transport(config, cookies),
		'invite_find',
		undefined
	);
	if (res.status === 403) {
		assert.strictEqual(error_reason(res), ERROR_INSUFFICIENT_PERMISSIONS);
		return false;
	}
	expect_output(res, InviteFindOutput);
	return true;
};
