/**
 * Content-addressed fact serving over HTTP.
 *
 * - `GET /api/cells/:cell_id/facts/:hash` — the **per-reference read**, the path
 *   for non-admin callers. It is authorized on one cell→fact edge: the caller
 *   can view the named cell, and that cell's `refs` include the hash.
 * - `GET /api/facts/:hash` — the **bare-hash read**, for admins only.
 *
 * Facts are global and owner-less: identical bytes from different owners are one
 * `fact` row. Admitting a read on the hash alone would union visibility across
 * every cell that references it, so access is decided on the edge. The edge is
 * only as safe as what may create it, which `auth/cell_ref_admission.ts` gates.
 * The access design is in `docs/security.md` §Fact Access Control.
 *
 * On the per-reference read, a cell that is missing, that the caller can't view,
 * or that doesn't reference the hash answers the same 404, so the answer reveals
 * neither a fact nor an edge (`create_serve_cell_fact_route_spec`).
 *
 * A ref is a `data` string value that is exactly a fact hash
 * (`derive_cell_refs`), so a hash inside prose or markup is not one. A doc cell
 * that shows images stores each image's hash as its own string value, such as in
 * an attachment list.
 *
 * Embedded facts are sent from the `fact.bytes` column, and external ones by
 * nginx or from disk (`CreateServeFactRouteSpecOptions.x_accel`). Every served
 * fact carries `FACT_SECURITY_HEADERS`.
 *
 * REST, not RPC: binary responses don't fit the JSON-RPC envelope. Twin of the
 * Rust `fuz_fact_serving`.
 *
 * @module
 */

import { open, type FileHandle } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { join } from 'node:path';
import type { Logger } from '@fuzdev/fuz_util/log.ts';
import type { FactHash } from '@fuzdev/fuz_util/hash_schemas.ts';
import { ActingActor, FactHashSchema, Uuid } from '../primitive_schemas.ts';
import { literal, object } from '@fuzdev/fuz_schema/schema.ts';

import {
	build_request_context,
	get_public_account,
	has_scoped_role,
	type RequestContext
} from '../auth/request_context.ts';
import { ROLE_ADMIN } from '../auth/role_schema.ts';
import { query_active_actors_by_account } from '../auth/account_queries.ts';
import { define_route, type RouteContext, type RouteSpec } from '../http/route_spec.ts';
import { route_fail, route_raw, type RouteFailOf, type RouteRaw } from '../http/route_result.ts';
import { REST_INTERNAL_ERROR } from '../http/error_schemas.ts';
import { query_get_fact, query_get_fact_meta } from '../db/fact_queries.ts';
import { to_uint8 } from '../db/fact_store.ts';
import { query_cell_for_caller } from '../db/cell_queries.ts';
import { file_fact_url_addresses, parse_file_fact_url } from '../db/file_fact_url.ts';
import type { XAccelConfig } from './x_accel.ts';
import { FACT_CACHE_CONTROL, FACT_SECURITY_HEADERS } from './fact_security_headers.ts';

/** `FactHashSchema` makes a malformed hash the framework's own 400 (`ERROR_INVALID_ROUTE_PARAMS`). */
const bare_hash_params_schema = object({ hash: FactHashSchema });

const cell_fact_params_schema = object({ cell_id: Uuid, hash: FactHashSchema });

export interface CreateServeFactRouteSpecOptions {
	/**
	 * Absolute path of the facts directory, read only when `x_accel` is unset. A
	 * file missing there answers 404 and logs a warning. One that can't be opened
	 * answers 500 and logs an error.
	 */
	facts_dir: string;
	/**
	 * When set, external facts return an `X-Accel-Redirect` pointing at
	 * `${x_accel.redirect_prefix}<shard>/<rest>` — nginx's internal facts
	 * location serves the bytes. When unset, external facts stream from
	 * `<facts_dir>/<shard>/<rest>` directly, as in dev and tests. Build it with
	 * `create_x_accel_config`, which checks the nginx config.
	 */
	x_accel?: XAccelConfig;
	log: Logger;
}

/** The type of a fact stored without a `content_type`, or with one `to_served_content_type` can't use. */
const DEFAULT_FACT_CONTENT_TYPE = 'application/octet-stream';

/** What a script or a style sheet is served as, a type `nosniff` stops a page from running or applying. */
const INERT_FACT_CONTENT_TYPE = 'text/plain';

/**
 * The types a browser runs from a `<script src>` or an import, or applies from a
 * `<link rel="stylesheet">`: every JavaScript MIME type of the MIME Sniffing
 * standard, WebAssembly, which HTML runs as a module script, and CSS.
 *
 * JSON isn't here, since a JSON module is data that a running script asked for.
 * Neither is XSLT (`text/xsl`), because `nosniff` checks the type of scripts and
 * style sheets alone, so another type wouldn't stop a page from applying one.
 */
const SCRIPT_AND_STYLE_TYPES: ReadonlySet<string> = new Set([
	'application/ecmascript',
	'application/javascript',
	'application/x-ecmascript',
	'application/x-javascript',
	'text/ecmascript',
	'text/javascript',
	'text/javascript1.0',
	'text/javascript1.1',
	'text/javascript1.2',
	'text/javascript1.3',
	'text/javascript1.4',
	'text/javascript1.5',
	'text/jscript',
	'text/livescript',
	'text/x-ecmascript',
	'text/x-javascript',
	'application/wasm',
	'text/css'
]);

/**
 * Whether a browser could read `content_type` as one of `SCRIPT_AND_STYLE_TYPES`,
 * whatever its case and the text after it. A browser may split the header at its
 * commas and take the first type or the last, so one anywhere in the list counts.
 * Firefox ends a type at whitespace too (`text/javascript charset=utf-8`), so it
 * ends here at the first character a type can't hold. Both can only refuse more.
 */
const is_script_or_style_type = (content_type: string): boolean =>
	content_type
		.split(',')
		.some((value) =>
			SCRIPT_AND_STYLE_TYPES.has(/^[\t ]*([\w!#$%&'*+\-.^`|~/]*)/.exec(value)![1]!.toLowerCase())
		);

/**
 * The `Content-Type` to serve a fact with: the stored one, or
 * `DEFAULT_FACT_CONTENT_TYPE` when it is `null`, blank, or not a value a header
 * can carry, or `INERT_FACT_CONTENT_TYPE` when it is a script's or a style
 * sheet's. The fact stores don't check the type a producer gives.
 */
const to_served_content_type = (stored: string | null): string => {
	// Node's rule for a header value, which is stricter than what a `Headers` refuses
	if (stored === null || !/^[\t\x20-\x7e\x80-\xff]*$/.test(stored) || !/[^\t ]/.test(stored)) {
		return DEFAULT_FACT_CONTENT_TYPE;
	}
	return is_script_or_style_type(stored) ? INERT_FACT_CONTENT_TYPE : stored;
};

interface ServeFactConfig {
	facts_dir: string;
	x_accel?: XAccelConfig;
	log: Logger;
}

/**
 * Serve a fact's bytes by hash, after the caller has been authorized for it.
 *
 * The shared tail of both routes. It never re-checks authz, so it must only be
 * called once the caller has been admitted.
 *
 * Answers the bare 404 when the fact's metadata is missing, its embedded bytes
 * have vanished (a race), its `external_url` isn't the hash's own address, or,
 * streaming from disk, its file is missing, so an absent fact reads the same as
 * an unviewable one. Any other failure to open the file answers a logged 500.
 * With `x_accel` the file isn't opened here, and nginx answers for a missing one.
 *
 * A `HEAD` opens the disk file too, so it answers the same statuses.
 */
const serve_fact_bytes = async (
	route: RouteContext,
	hash: FactHash,
	config: ServeFactConfig
): Promise<RouteRaw | RouteFailOf<typeof REST_INTERNAL_ERROR>> => {
	const { facts_dir, x_accel, log } = config;

	const meta = await query_get_fact_meta({ db: route.db }, hash);
	if (!meta) {
		return route_raw({ status: 404 });
	}

	const content_type = to_served_content_type(meta.content_type);
	const size = String(meta.size);

	if (meta.external_url === null) {
		// Embedded — bytes live in the PG row.
		const row = await query_get_fact({ db: route.db }, hash);
		if (!row || row.bytes === null) {
			// Race: meta said embedded but bytes vanished. Treat as not-found.
			log.warn(
				`serve_fact: embedded bytes missing for ${hash} (meta said embedded, row=${
					row ? 'present' : 'null'
				})`
			);
			return route_raw({ status: 404 });
		}
		const bytes = to_uint8(row.bytes);
		return route_raw({
			status: 200,
			headers: {
				'Content-Type': content_type,
				'Content-Length': size,
				'Cache-Control': FACT_CACHE_CONTROL,
				...FACT_SECURITY_HEADERS
			},
			body: bytes
		});
	}

	// External — `PgFactStore` writes only this hash's own `file:` URL, but the
	// column is free text, so a row written past the store could hand nginx a
	// chosen path or serve another fact's bytes behind this hash's admission.
	// Nothing below re-hashes the bytes, so this check is what ties them to the hash.
	const parsed = parse_file_fact_url(meta.external_url);
	if (!parsed) {
		log.error(
			`serve_fact: external_url for ${hash} is not a file:<shard>/<rest> URL; answering 404`
		);
		return route_raw({ status: 404 });
	}
	if (!file_fact_url_addresses(parsed, hash)) {
		log.error(`serve_fact: external_url for ${hash} addresses another fact's file; answering 404`);
		return route_raw({ status: 404 });
	}
	const { shard, rest } = parsed;

	if (x_accel !== undefined) {
		// Production: hand off to nginx via the validated `internal;` facts location.
		// The hardening headers the client gets are that location's own `add_header`
		// lines, not this response's, so the validator requires them there.
		return route_raw({
			status: 200,
			headers: {
				'Content-Type': content_type,
				'Content-Length': size,
				'Cache-Control': FACT_CACHE_CONTROL,
				'X-Accel-Redirect': `${x_accel.redirect_prefix}${shard}/${rest}`,
				...FACT_SECURITY_HEADERS
			}
		});
	}

	// Dev / tests: stream from disk. Open before committing the 200 so a
	// missing file answers 404 and any other open failure a logged 500, as the
	// Rust twin does — a lazy stream would send the headers, then truncate.
	const file_path = join(facts_dir, shard, rest);
	let handle: FileHandle;
	try {
		handle = await open(file_path, 'r');
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
			log.warn(`serve_fact: disk file for ${hash} is missing; answering 404`);
			return route_raw({ status: 404 });
		}
		log.error(`serve_fact: disk open for ${hash} failed`, err);
		return route_fail(REST_INTERNAL_ERROR);
	}
	const headers = {
		'Content-Type': content_type,
		'Content-Length': size,
		'Cache-Control': FACT_CACHE_CONTROL,
		...FACT_SECURITY_HEADERS
	};
	// the stream's cancel closes the handle, which releases it whenever the
	// answer isn't sent
	const web_stream = Readable.toWeb(handle.createReadStream()) as ReadableStream<Uint8Array>;
	return route_raw({ status: 200, headers, body: web_stream });
};

/**
 * Resolve the caller's `RequestContext` on a pure-public route from the
 * account the auth middleware resolved, or `null` for a caller treated as
 * anonymous. Twin of the Rust `AuthGate::public_request_context`.
 *
 * `null` for an unauthenticated caller, for a scope-narrowed API token
 * (`get_public_account`), and for an account without exactly one active actor:
 * a public route has no `acting` slot to choose between several. Tombstoned
 * actors aren't counted (`query_active_actors_by_account`).
 */
const build_public_request_context = async (
	route: RouteContext
): Promise<RequestContext | null> => {
	const account = get_public_account(route);
	if (!account) return null;
	const actors = await query_active_actors_by_account({ db: route.db }, account.id);
	if (actors.length !== 1) return null;
	return build_request_context({ db: route.db }, account, actors[0]!);
};

/**
 * Build the per-reference `GET /api/cells/:cell_id/facts/:hash` `RouteSpec`.
 *
 * Serves the bytes when the caller can view the named cell and its `refs`
 * include the hash. A missing or soft-deleted cell, one the caller can't view, a
 * hash it doesn't reference, and a missing fact all answer the same 404.
 *
 * Anonymous callers are admitted by a public cell. Two authenticated callers
 * read as anonymous too, and so get the 404 on a cell of their own that isn't
 * public: an account without exactly one active actor, since the route has no
 * `acting` selector, and a scope-narrowed API token (`get_public_account`).
 */
export const create_serve_cell_fact_route_spec = (
	options: CreateServeFactRouteSpecOptions
): RouteSpec => {
	const { facts_dir, x_accel, log } = options;
	const config: ServeFactConfig = { facts_dir, x_accel, log };
	return define_route({
		method: 'GET',
		path: '/api/cells/:cell_id/facts/:hash',
		auth: { account: 'none', actor: 'none' },
		reads_credential: true,
		description:
			'Serve content-addressed fact bytes through a named referencing cell. 404 unless the cell admits the caller to view it AND references the hash (per-reference, never union-of-referrers).',
		params: cell_fact_params_schema,
		input: literal(null),
		// The body is the fact's bytes; no JSON output schema applies.
		output: literal(null),
		handler: async (route) => {
			const { cell_id, hash } = route.params;

			// Resolve the named cell with the caller's level on it, in one
			// read. Per-reference view check — scoped to *this* cell only. It
			// runs before the edge check, so a cell the caller can't view does
			// the same work, and answers the same 404 as a missing or
			// soft-deleted one, whether or not it references the hash — the
			// edge stays unobservable to a non-viewer.
			const req_ctx = await build_public_request_context(route);
			const read = await query_cell_for_caller({ db: route.db }, req_ctx, cell_id);
			if (!read || read.access === 'none') {
				return route_raw({ status: 404 });
			}
			const cell = read.cell;

			// The cell→fact edge: the cell must actually reference the hash.
			// `cell.refs` is auto-derived from `data` on every write, so this is
			// the authoritative "does this cell reference these bytes" check.
			if (!cell.refs?.includes(hash)) {
				return route_raw({ status: 404 });
			}

			return serve_fact_bytes(route, hash, config);
		}
	});
};

/**
 * Build the admin-only bare-hash `GET /api/facts/:hash` `RouteSpec`.
 *
 * It serves any stored fact, including one no cell references. An anonymous
 * caller is refused with 401, and a scope-narrowed API token or an actor that
 * isn't a global admin with 403, before the handler. An account with several
 * actors picks one with `?acting=`, and gets a 400 without it. A missing fact is
 * a 404.
 */
export const create_serve_fact_route_spec = (
	options: CreateServeFactRouteSpecOptions
): RouteSpec => {
	const { facts_dir, x_accel, log } = options;
	const config: ServeFactConfig = { facts_dir, x_accel, log };
	return define_route({
		method: 'GET',
		path: '/api/facts/:hash',
		auth: {
			account: 'required',
			actor: 'required',
			roles: [ROLE_ADMIN],
			// a narrowed token gets no bare-hash read: this route serves any
			// stored fact, with no per-cell check
			required_scope: 'surface:fact_bare'
		},
		description:
			'Serve content-addressed fact bytes by bare hash — admin only. Non-admin reads go through GET /api/cells/:cell_id/facts/:hash (per-reference).',
		params: bare_hash_params_schema,
		// `actor: 'required'` (implied by the admin role gate) needs the
		// authorization phase to resolve an acting actor — registry-time
		// invariant 2 requires the `acting?` slot. On a GET it lives on
		// `query` (a multi-actor admin disambiguates via `?acting=<actor>`).
		query: object({ acting: ActingActor }),
		input: literal(null),
		// The body is the fact's bytes; no JSON output schema applies.
		output: literal(null),
		handler: async (route) => {
			const { hash } = route.params;

			// Defense-in-depth: the auth phase already gated this on the admin
			// role, but re-check the resolved context so a mounting/auth-shape
			// regression fails closed instead of serving by bare hash. Global
			// grant only — a scoped `admin` row must not read every fact. It
			// fires only on such a regression, so it fails loud as well.
			if (!has_scoped_role(route.auth, ROLE_ADMIN, null)) {
				log.error(
					'bare-hash fact read reached the handler without a global admin grant — the auth gate did not run'
				);
				return route_raw({ status: 404 });
			}

			return serve_fact_bytes(route, hash, config);
		}
	});
};
