/**
 * Route spec factories with no auth-domain dependencies: health, readiness, and
 * server status. The account status route is in `auth/account_routes.ts`.
 *
 * @module
 */

import { readFileSync } from 'node:fs';

import {
	integer,
	literal,
	loose_object,
	min_value,
	number,
	object,
	pipe,
	string
} from '@fuzdev/fuz_schema/schema.ts';
import type { Logger } from '@fuzdev/fuz_util/log.ts';

import { define_route, type RouteSpec } from './route_spec.ts';
import { route_fail, route_ok } from './route_result.ts';
import { HEALTH_PATH, HealthResponse } from './health_schema.ts';
import { REST_DB_UNREACHABLE, REST_SCHEMA_DRIFT } from './error_schemas.ts';
import {
	check_schema_drift,
	format_schema_drift,
	type ExpectedSchema
} from '../db/schema_ready.ts';
import type { Db } from '../db/db.ts';

/**
 * Create the public `GET /health` route spec, a liveness check that always
 * answers `{status: 'ok'}` and reads no database (`create_ready_route_spec`
 * does).
 */
export const create_health_route_spec = (): RouteSpec =>
	define_route({
		method: 'GET',
		path: HEALTH_PATH,
		auth: { account: 'none', actor: 'none' },
		handler: () => route_ok({ status: 'ok' }),
		description: 'Health check',
		input: literal(null),
		output: HealthResponse
	});

/** Module-level cache of loaded expected-schema fixtures, keyed by URL. */
const expected_schema_cache = new Map<string, ExpectedSchema>();

/**
 * Load the `expected_schema.json` fixture an app commits, the column map its
 * own migrations produce, for `create_ready_route_spec`. The file is read once
 * per URL, so a later change to it isn't seen.
 *
 * ```ts
 * create_ready_route_spec({
 *   expected: load_expected_schema(new URL('./expected_schema.json', import.meta.url)),
 *   log: deps.log,
 * });
 * ```
 *
 * Write the fixture, and hold it to the migrations in a test, with
 * `sync_expected_schema_fixture`.
 *
 * @param url - a file URL, or a path, which resolves from the working directory when relative
 * @throws Error when the file can't be read, isn't JSON, or holds an empty map
 */
export const load_expected_schema = (url: URL | string): ExpectedSchema => {
	const key = url.toString();
	let cached = expected_schema_cache.get(key);
	if (!cached) {
		cached = JSON.parse(readFileSync(url, 'utf8')) as ExpectedSchema;
		if (Object.keys(cached).length === 0) {
			throw new Error(
				`load_expected_schema: ${key} parsed to an empty schema map — a readiness gate with ` +
					`no expected tables passes for any live DB. Regenerate the fixture (see ` +
					`testing/schema_ready_fixture.ts).`
			);
		}
		expected_schema_cache.set(key, cached);
	}
	return cached;
};

export interface ReadyRouteOptions {
	/** The columns the database must have, usually from `load_expected_schema`. */
	expected: ExpectedSchema;
	/** Receives the missing tables and columns, and a failed check's error. */
	log?: Logger;
}

/** Milliseconds a `/ready` answer is served again before the schema is checked anew. */
export const READY_ANSWER_TTL_MS = 1000;

/** What a `/ready` check found. */
type ReadyAnswer = 'ready' | 'schema_drift' | 'db_unreachable';

/**
 * Create the public `GET /ready` route spec, the deploy gate. A deploy poll
 * should treat its `503` as a failed release.
 *
 * - `200 {ready: true}`: the live database has every table and column of
 *   `expected`. Extra ones don't matter.
 * - `503` `schema_drift`: some are missing. Only the log names them, since the
 *   route is public.
 * - `503` `db_unreachable`: the check threw, which is logged.
 *
 * One answer serves every request for `READY_ANSWER_TTL_MS` after it, and
 * requests that arrive while a check runs share it, so anonymous callers can't
 * make the database introspect itself more than about once a second.
 *
 * @throws Error when `options.expected` is empty, which any database would pass
 */
export const create_ready_route_spec = (options: ReadyRouteOptions): RouteSpec => {
	if (Object.keys(options.expected).length === 0) {
		throw new Error(
			'create_ready_route_spec: `expected` is empty — a readiness gate with no expected ' +
				'tables passes for any live DB. Pass a non-empty expected column map.'
		);
	}
	const check = async (db: Db): Promise<ReadyAnswer> => {
		try {
			const drift = await check_schema_drift(db, options.expected);
			if (drift.ok) return 'ready';
			options.log?.error(`[ready] schema drift detected:\n${format_schema_drift(drift)}`);
			return 'schema_drift';
		} catch (err) {
			options.log?.error('[ready] readiness check failed (db unreachable?):', err);
			return 'db_unreachable';
		}
	};
	let running: Promise<ReadyAnswer> | null = null;
	let last: { answer: ReadyAnswer; at: number } | null = null;
	const read_answer = async (db: Db): Promise<ReadyAnswer> => {
		if (last && performance.now() - last.at < READY_ANSWER_TTL_MS) return last.answer;
		running ??= check(db).then((answer) => {
			last = { answer, at: performance.now() };
			running = null;
			return answer;
		});
		return running;
	};
	return define_route({
		method: 'GET',
		path: '/ready',
		auth: { account: 'none', actor: 'none' },
		description: 'Readiness probe — verifies the live DB schema matches the expected column map',
		input: literal(null),
		output: object({ ready: literal(true) }),
		errors: [REST_SCHEMA_DRIFT, REST_DB_UNREACHABLE],
		handler: async (route) => {
			switch (await read_answer(route.db)) {
				case 'ready':
					return route_ok({ ready: true });
				case 'schema_drift':
					return route_fail(REST_SCHEMA_DRIFT);
				case 'db_unreachable':
					return route_fail(REST_DB_UNREACHABLE);
			}
		}
	});
};

export interface ServerStatusOptions {
	version: string;
	/** Returns whole milliseconds since server start, which the route's output requires. */
	get_uptime_ms: () => number;
}

/**
 * Create the `GET /api/server/status` route spec, the version and uptime for any
 * authenticated caller, a scope-narrowed api token included.
 */
export const create_server_status_route_spec = (options: ServerStatusOptions): RouteSpec =>
	define_route({
		method: 'GET',
		path: '/api/server/status',
		auth: { account: 'required', actor: 'none' },
		handler: () => route_ok({ version: options.version, uptime_ms: options.get_uptime_ms() }),
		description: 'Server version and uptime',
		input: literal(null),
		output: loose_object({ version: string, uptime_ms: pipe(number, integer, min_value(0)) })
	});
