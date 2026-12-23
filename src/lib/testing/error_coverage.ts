import './assert_dev_env.ts';

/**
 * Error coverage: which of the error codes declared for a set of routes the tests
 * observed.
 *
 * `ErrorCoverageCollector` records the error responses, and `assert_error_coverage`
 * holds the share observed to a minimum. Each code declared at each status of a
 * route's error map (`resolve_route_error_map`) is one path.
 *
 * @module
 */

import { assert } from 'vitest';

import type { RouteSpec } from '../http/route_spec.ts';
import { format_route_key } from '../http/surface_query.ts';
import { get_route_error_map, type RouteErrorMap } from '../http/route_errors.ts';
import { find_route_spec, assert_response_matches_spec } from './integration_helpers.ts';

/** A declared error path no test observed: one code at one status of a route. */
export interface UncoveredEntry {
	method: string;
	path: string;
	status: number;
	code: string;
}

export interface CoverageFilterOptions {
	/** Routes to skip, in `'METHOD /path'` format. An entry that names no route is ignored. */
	ignore_routes?: Array<string>;
	/** HTTP status codes to skip. */
	ignore_statuses?: Array<number>;
	/** Error codes to skip, at any status. */
	ignore_codes?: ReadonlyArray<string>;
}

interface CoverageEntry {
	method: string;
	path: string;
	status: number;
	code: string;
	covered: boolean;
}

/**
 * One entry per code declared at each status of each route, less the filtered ones,
 * in route order. It is `covered` when the code was observed at that status, or the
 * status was observed with a `null` code.
 */
const walk_coverage = (
	collector: ErrorCoverageCollector,
	route_specs: Array<RouteSpec>,
	options?: CoverageFilterOptions
): Array<CoverageEntry> => {
	const ignore_routes = new Set(options?.ignore_routes);
	const ignore_statuses = new Set(options?.ignore_statuses);
	const ignore_codes: ReadonlySet<string> = new Set(options?.ignore_codes);
	const entries: Array<CoverageEntry> = [];
	for (const spec of route_specs) {
		const route_key = format_route_key(spec);
		if (ignore_routes.has(route_key)) continue;
		// a code with two shapes at one status is one path
		const seen: Set<string> = new Set();
		for (const { status, code } of get_route_error_map(collector.route_error_maps, spec).defs) {
			if (ignore_statuses.has(status) || ignore_codes.has(code)) continue;
			const status_key = `${spec.method} ${spec.path}:${status}`;
			const code_key = `${status_key}:${code}`;
			if (seen.has(code_key)) continue;
			seen.add(code_key);
			const covered = collector.observed.has(status_key) || collector.observed.has(code_key);
			entries.push({ method: spec.method, path: spec.path, status, code, covered });
		}
	}
	return entries;
};

/**
 * Collects the error responses tests observe (`assert_and_record`, or `record` for a
 * response already checked), and lists the declared error paths left (`uncovered`).
 */
export class ErrorCoverageCollector {
	/**
	 * Each route's error map, keyed `METHOD path`, or `null` when none was given. A route
	 * with no entry throws when its errors are read.
	 */
	readonly route_error_maps: ReadonlyMap<string, RouteErrorMap> | null;

	/**
	 * @param route_error_maps - `AppSurfaceSpec.route_error_maps`. Without it the errors
	 *   middleware declares are left out, and one a response carries fails
	 *   `assert_and_record`.
	 */
	constructor(route_error_maps?: ReadonlyMap<string, RouteErrorMap> | null) {
		this.route_error_maps = route_error_maps ?? null;
	}

	/**
	 * What was observed: `METHOD /template:STATUS:CODE` for a response with a code, and
	 * `METHOD /template:STATUS` for one without.
	 */
	readonly observed: Set<string> = new Set();

	/**
	 * Record an observed error response, unchecked, under the method and template of the
	 * route `find_route_spec` finds, so a `HEAD` covers the `GET` route's errors. A path that
	 * matches no route is recorded and covers nothing.
	 *
	 * @param path - the request path, or the route's template
	 * @param code - the body's `error` code, which covers that code alone. `null`, for a
	 *   response that has none, covers every code declared at the status.
	 */
	record(
		route_specs: Array<RouteSpec>,
		method: string,
		path: string,
		status: number,
		code: string | null
	): void {
		const spec = find_route_spec(route_specs, method, path);
		const base_key = `${format_route_key(spec ?? { method, path })}:${status}`;
		this.observed.add(code === null ? base_key : `${base_key}:${code}`);
	}

	/**
	 * Check a response with `assert_response_matches_spec`, then record its status and
	 * its body's `error` code. The body is read through a clone, so it has to be unread
	 * and stays so.
	 *
	 * A body with no string `error` records `null`, which covers every code declared at
	 * the status. A JSON-RPC error envelope is one, so on an RPC endpoint assert the
	 * status without recording it.
	 *
	 * @param code - recorded in place of the body's own code
	 * @throws Error when the response fails the check, or its body was consumed. With a
	 *   `code`, a consumed body can pass unchecked, as at a status the route doesn't declare
	 */
	async assert_and_record(
		route_specs: Array<RouteSpec>,
		method: string,
		path: string,
		response: Response,
		code?: string | null
	): Promise<void> {
		if (code === undefined && response.bodyUsed) {
			throw new Error(
				`assert_and_record: the body of ${method} ${path} was consumed; pass its code ` +
					'(or `null` for none)'
			);
		}
		await assert_response_matches_spec(route_specs, method, path, response, this.route_error_maps);
		let resolved_code = code;
		if (resolved_code === undefined) {
			resolved_code = null;
			try {
				const body = await response.clone().json();
				if (body && typeof (body as { error?: unknown }).error === 'string') {
					resolved_code = (body as { error: string }).error;
				}
			} catch {
				// non-JSON body — no code to extract
			}
		}
		this.record(route_specs, method, path, response.status, resolved_code);
	}

	/** The declared error paths never observed, in route order. */
	uncovered(route_specs: Array<RouteSpec>, options?: CoverageFilterOptions): Array<UncoveredEntry> {
		return walk_coverage(this, route_specs, options)
			.filter((entry) => !entry.covered)
			.map(({ method, path, status, code }) => ({ method, path, status, code }));
	}
}

/**
 * The error coverage `describe_standard_integration_tests` requires by default. It is
 * low because the suite can't provoke every error its routes declare.
 */
export const DEFAULT_INTEGRATION_ERROR_COVERAGE = 0.2;

export interface ErrorCoverageOptions extends CoverageFilterOptions {
	/**
	 * The least share of the declared error paths that must be observed, 0 to 1. At `0`
	 * the coverage is only logged.
	 *
	 * @default 0
	 */
	min_coverage?: number;
}

const format_uncovered = (
	entry: Pick<CoverageEntry, 'method' | 'path' | 'status' | 'code'>
): string => `${entry.method} ${entry.path} → ${entry.status} (${entry.code})`;

/**
 * Log the share of declared error paths a collector observed, with the uncovered
 * ones, and fail when it is below `options.min_coverage`. With no path left to count
 * the share is 1.
 *
 * @throws AssertionError listing the uncovered paths when the share is below the minimum
 */
export const assert_error_coverage = (
	collector: ErrorCoverageCollector,
	route_specs: Array<RouteSpec>,
	options?: ErrorCoverageOptions
): void => {
	const min_coverage = options?.min_coverage ?? 0;
	const entries = walk_coverage(collector, route_specs, options);
	const total = entries.length;
	const uncovered_entries = entries.filter((e) => !e.covered);
	const covered = total - uncovered_entries.length;
	const uncovered_lines = uncovered_entries.map(format_uncovered);

	const ratio = total > 0 ? covered / total : 1;
	console.log(
		`[error coverage] ${covered}/${total} (${(ratio * 100).toFixed(1)}%)` +
			(uncovered_lines.length > 0 ? `\n  uncovered:\n    ${uncovered_lines.join('\n    ')}` : '')
	);

	if (min_coverage > 0) {
		assert.ok(
			ratio >= min_coverage,
			`Error coverage ${(ratio * 100).toFixed(1)}% below threshold ${(min_coverage * 100).toFixed(
				1
			)}%` + `\n  uncovered:\n    ${uncovered_lines.join('\n    ')}`
		);
	}
};
