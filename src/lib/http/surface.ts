/**
 * The app surface: a JSON-serializable description of what an app declares — its
 * middleware, routes, RPC and WebSocket endpoints, env vars, and SSE events —
 * generated from their specs.
 *
 * @module
 */

import { get_schema_entries, get_schema_fields } from '@fuzdev/fuz_schema/introspect.ts';
import { object, parse, type AnySchema } from '@fuzdev/fuz_schema/schema.ts';

import type { EventSpec } from '../realtime/sse.ts';
import type { MiddlewareSpec } from './middleware_spec.ts';
import type { RouteSpec } from './route_spec.ts';
import type { RouteAuth } from './auth_shape.ts';
import { to_error_schemas } from './error_schemas.ts';
import type { RateLimitKey } from '../rate_limiter.ts';
import type { RpcAction } from '../actions/action_types.ts';
import type { ActionKind } from '../actions/action_spec.ts';
import type { ResolvedWsEndpointSpec } from '../actions/ws_endpoint_spec.ts';
import {
	schema_to_surface,
	middleware_spec_applies,
	is_null_schema,
	is_strict_object_schema
} from './schema_helpers.ts';
import {
	get_route_error_map,
	resolve_app_route_error_maps,
	type RouteErrorMap
} from './route_errors.ts';
import { format_route_key } from './surface_query.ts';
import { find_schema_sensitivity, type Sensitivity } from '../sensitivity.ts';

// --- Surface types ---

export interface AppSurfaceRoute {
	method: string;
	path: string;
	auth: RouteAuth;
	applicable_middleware: Array<string>;
	description: string;
	/** Whether this route mutates state (POST, PUT, DELETE, PATCH). */
	is_mutation: boolean;
	/** Whether this route's handler runs inside a database transaction. */
	transaction: boolean;
	/**
	 * Whether this route carries raw bytes / a streaming protocol rather than
	 * JSON (see `RouteSpec.raw_body`). When `true`, a `null` `input_schema` or
	 * `output_schema` can mean raw bytes rather than no body.
	 */
	raw_body: boolean;
	/** Rate limit key type declared on the route spec. `null` when not rate-limited. */
	rate_limit_key: RateLimitKey | null;
	/** JSON Schema representation of the URL path params schema. `null` when no params. */
	params_schema: unknown;
	/** JSON Schema representation of the URL query params schema. `null` when no query schema. */
	query_schema: unknown;
	/** JSON Schema representation of the request body schema. `null` for no-body routes. */
	input_schema: unknown;
	/** JSON Schema representation of the success response schema. `null` for a null or void output. */
	output_schema: unknown;
	/** JSON Schema representations of error responses, keyed by HTTP status code. `null` when none. */
	error_schemas: Record<string, unknown> | null;
	/** The headers every answer of the route carries (`RouteSpec.response_headers`). Absent when none. */
	response_headers?: Record<string, string>;
}

export interface AppSurfaceMiddleware {
	name: string;
	path: string;
	/** JSON Schema representations of error responses, keyed by HTTP status code. `null` when none. */
	error_schemas: Record<string, unknown> | null;
	/** Paths under `path` the layer does not run on, each with its reason. Absent when none. */
	carve_outs?: Array<{ path: string; reason: string }>;
}

export interface AppSurfaceEnv {
	name: string;
	description: string;
	/** Sensitivity level from `meta(schema, {sensitivity})`. `null` when not sensitive. */
	sensitivity: Sensitivity | null;
	/** Whether a parse without the entry gives it a value other than `undefined`. */
	has_default: boolean;
	/** Whether an env without the entry parses, as it does with a default too. */
	optional: boolean;
}

export interface AppSurfaceEvent {
	method: string;
	description: string;
	/** The channel the event broadcasts on. `null` for a cross-channel event. */
	channel: string | null;
	params_schema: unknown;
}

export interface AppSurfaceRpcMethod {
	name: string;
	auth: RouteAuth;
	/** JSON Schema representation of the input schema. `null` when the method takes no params. */
	input_schema: unknown;
	/** JSON Schema representation of the output schema. `null` for a null or void output. */
	output_schema: unknown;
	side_effects: boolean;
	description: string;
	/** Rate limit key declared on the action spec. `null` when not rate-limited. */
	rate_limit_key: RateLimitKey | null;
}

export interface AppSurfaceRpcEndpoint {
	path: string;
	methods: Array<AppSurfaceRpcMethod>;
}

export interface AppSurfaceWsMethod {
	name: string;
	/** `request_response` or `remote_notification`, never `local_call`. */
	kind: ActionKind;
	/** The action's auth. `null` for a `remote_notification`, which no per-action auth check covers. */
	auth: RouteAuth | null;
	/** JSON Schema of the input schema. `null` for nullary inputs. */
	input_schema: unknown;
	/** JSON Schema of the output schema. `null` for a null or void output. */
	output_schema: unknown;
	description: string;
	side_effects: boolean;
	/** Rate limit key declared on the action spec. `null` when not rate-limited. */
	rate_limit_key: RateLimitKey | null;
}

export interface AppSurfaceWsEndpoint {
	path: string;
	/**
	 * Upgrade-time origin allowlist — the spec's own `allowed_origins`, or the
	 * server's when it declares none — one entry per regex, stringified via
	 * `RegExp.prototype.toString()` (`'/<source>/<flags>'`).
	 */
	allowed_origins: ReadonlyArray<string>;
	/**
	 * The roles that may upgrade: any one of them, held as a global grant. Empty when
	 * the upgrade needs no role. Each method's `auth` still applies per message.
	 */
	required_roles: ReadonlyArray<string>;
	methods: Array<AppSurfaceWsMethod>;
}

/** Assembly-time diagnostic collected during surface generation or server assembly. */
export interface AppSurfaceDiagnostic {
	level: 'warning' | 'info';
	category: string;
	message: string;
	source?: string;
}

/** Generated attack surface — JSON-serializable. */
export interface AppSurface {
	middleware: Array<AppSurfaceMiddleware>;
	routes: Array<AppSurfaceRoute>;
	rpc_endpoints: Array<AppSurfaceRpcEndpoint>;
	ws_endpoints: Array<AppSurfaceWsEndpoint>;
	env: Array<AppSurfaceEnv>;
	events: Array<AppSurfaceEvent>;
	diagnostics: Array<AppSurfaceDiagnostic>;
}

/**
 * The surface bundled with the source specs that produced it. Runtime-only, as
 * the specs hold handlers and schemas: `surface` alone is JSON-serializable.
 */
export interface AppSurfaceSpec {
	surface: AppSurface;
	route_specs: Array<RouteSpec>;
	middleware_specs: Array<MiddlewareSpec>;
	/**
	 * Each route's error map (`resolve_route_error_map` against `middleware_specs`),
	 * keyed `METHOD path` (`format_route_key`).
	 */
	route_error_maps: ReadonlyMap<string, RouteErrorMap>;
	rpc_endpoints: Array<RpcEndpointSpec>;
	ws_endpoints: Array<ResolvedWsEndpointSpec>;
}

export interface RpcEndpointSpec {
	path: string;
	actions: Array<RpcAction>;
}

export interface GenerateAppSurfaceOptions {
	route_specs: Array<RouteSpec>;
	middleware_specs: Array<MiddlewareSpec>;
	/** A `@fuzdev/fuz_schema` object schema of the app's env vars, such as `BaseServerEnv`. */
	env_schema?: AnySchema;
	event_specs?: ReadonlyArray<EventSpec>;
	rpc_endpoints?: Array<RpcEndpointSpec>;
	/**
	 * The WS endpoints, each with the `allowed_origins` and `actions` it is mounted
	 * with: `resolve_ws_endpoints` fills in what a spec omits. A `local_call`
	 * action is left out of the surface, as it is never dispatched over WS.
	 */
	ws_endpoints?: ReadonlyArray<ResolvedWsEndpointSpec>;
	/**
	 * Each route's error map, keyed `METHOD path`, when the caller has built
	 * it (`resolve_app_route_error_maps` over the same routes and middleware);
	 * resolved here otherwise. Every route needs an entry.
	 */
	route_error_maps?: ReadonlyMap<string, RouteErrorMap>;
}

// --- Surface generation ---

/**
 * Convert a `@fuzdev/fuz_schema` env schema to surface entries, one per
 * entry in order. The description comes from the field's `meta`, on any of its
 * layers (`get_schema_fields`), and is empty without one. The sensitivity is the
 * strongest it declares (`find_schema_sensitivity`).
 *
 * @param schema - an object schema, under any wrappers
 * @throws TypeError if `schema` is not an object schema
 */
export const env_schema_to_surface = (schema: AnySchema): Array<AppSurfaceEnv> => {
	if (!get_schema_entries(schema)) {
		throw new TypeError(`env_schema must be an object schema, got '${schema.kind}'`);
	}
	return get_schema_fields(schema).map((field) => {
		// the entry left out, as `load_env` leaves an unset var, not given as `undefined`
		const env: Record<string, AnySchema> = { entry: field.schema };
		const unset = parse(object(env), {});
		return {
			name: field.name,
			description: field.description ?? '',
			sensitivity: find_schema_sensitivity(field.schema) ?? null,
			has_default: unset.ok && unset.value.entry !== undefined,
			optional: unset.ok
		};
	});
};

/**
 * Convert SSE event specs to surface entries, each event's `params` written
 * as the output side (`schema_to_surface`) — the server sends them.
 *
 * @param diagnostics - receives one `info` diagnostic for each event whose params JSON Schema can only partly say
 * @throws Error naming the event when its params schema can't be written
 */
export const events_to_surface = (
	event_specs: ReadonlyArray<EventSpec>,
	diagnostics?: Array<AppSurfaceDiagnostic>
): Array<AppSurfaceEvent> => {
	const to_surface = create_to_surface(diagnostics);
	return event_specs.map((spec) => ({
		method: spec.method,
		description: spec.description,
		channel: spec.channel ?? null,
		params_schema: to_surface(spec.params, 'output', `event ${spec.method} params`)
	}));
};

/**
 * `schema_to_surface` with its source named, recording a schema that JSON Schema
 * can only partly say as one `info` diagnostic. A transform's output or a `check`
 * is ordinary, so it's recorded on the surface, not warned at startup.
 */
const create_to_surface =
	(diagnostics: Array<AppSurfaceDiagnostic> | undefined) =>
	(schema: AnySchema, io: 'input' | 'output', source: string): unknown =>
		schema_to_surface(schema, {
			io,
			source,
			on_unrepresentable: diagnostics
				? (message) =>
						diagnostics.push({
							level: 'info',
							category: 'schema',
							message: `Part of the schema has no JSON Schema form and is left out or written as {} there: ${message}`,
							source
						})
				: undefined
		});

/**
 * The warning for a route input that is not a strict `object`. A `strip_object`
 * drops unknown keys and a `loose_object` keeps them, so the text names neither.
 */
const NOT_STRICT_INPUT_MESSAGE =
	'Input schema is not a strict object (@fuzdev/fuz_schema `object`) — unknown keys may not be refused';

/**
 * Generate the JSON-serializable attack surface of an app from its specs.
 *
 * `diagnostics` gets a `warning` for each route whose `input` is neither null
 * (`is_null_schema`) nor a strict object (`is_strict_object_schema`), and an `info`
 * for each schema it writes that JSON Schema can only partly say (`env_schema` gets
 * none). The strictness of `params`, `query`, and RPC and WebSocket inputs isn't
 * checked.
 *
 * @throws Error when a schema can't be written (`schema_to_surface`), when `env_schema` is no object schema, or when `route_error_maps` has no entry for a route
 */
export const generate_app_surface = (options: GenerateAppSurfaceOptions): AppSurface => {
	const { route_specs, middleware_specs, env_schema, event_specs, rpc_endpoints, ws_endpoints } =
		options;
	const route_error_maps =
		options.route_error_maps ?? resolve_app_route_error_maps(route_specs, middleware_specs);
	const diagnostics: Array<AppSurfaceDiagnostic> = [];
	const to_surface = create_to_surface(diagnostics);

	// Spec-level diagnostics: check for non-strict input schemas
	for (const r of route_specs) {
		if (!is_null_schema(r.input) && !is_strict_object_schema(r.input)) {
			diagnostics.push({
				level: 'warning',
				category: 'schema',
				message: NOT_STRICT_INPUT_MESSAGE,
				source: `${r.method} ${r.path} input`
			});
		}
	}

	return {
		diagnostics,
		middleware: middleware_specs.map((m) => {
			let mw_error_schemas: Record<string, unknown> | null = null;
			if (m.errors) {
				const schemas: Record<string, unknown> = {};
				for (const [status, schema] of Object.entries(to_error_schemas(m.errors))) {
					const json_schema = to_surface(schema, 'output', `middleware ${m.name} errors.${status}`);
					if (json_schema !== null) {
						schemas[status] = json_schema;
					}
				}
				if (Object.keys(schemas).length > 0) {
					mw_error_schemas = schemas;
				}
			}
			return {
				name: m.name,
				path: m.path,
				error_schemas: mw_error_schemas,
				...(m.carve_outs?.length && {
					carve_outs: m.carve_outs.map(({ path, reason }) => ({ path, reason }))
				})
			};
		}),
		routes: route_specs.map((r) => {
			const applicable_middleware = middleware_specs
				.filter((m) => middleware_spec_applies(m, r.path))
				.map((m) => m.name);

			const route = format_route_key(r);

			// the route's error map: derived, middleware, and explicit, unioned
			let error_schemas: Record<string, unknown> | null = null;
			const schemas: Record<string, unknown> = {};
			for (const [status, schema] of Object.entries(
				get_route_error_map(route_error_maps, r).schemas
			)) {
				const json_schema = to_surface(schema, 'output', `${route} errors.${status}`);
				if (json_schema !== null) {
					schemas[status] = json_schema;
				}
			}
			if (Object.keys(schemas).length > 0) {
				error_schemas = schemas;
			}

			return {
				method: r.method,
				path: r.path,
				auth: r.auth,
				applicable_middleware,
				description: r.description,
				is_mutation: r.method !== 'GET',
				transaction: r.transaction ?? r.method !== 'GET',
				raw_body: r.raw_body ?? false,
				rate_limit_key: r.rate_limit ?? null,
				params_schema: r.params ? to_surface(r.params, 'input', `${route} params`) : null,
				query_schema: r.query ? to_surface(r.query, 'input', `${route} query`) : null,
				input_schema: to_surface(r.input, 'input', `${route} input`),
				output_schema: to_surface(r.output, 'output', `${route} output`),
				error_schemas,
				...(r.response_headers && Object.keys(r.response_headers).length > 0
					? { response_headers: { ...r.response_headers } }
					: {})
			};
		}),
		rpc_endpoints: rpc_endpoints?.length
			? rpc_endpoints.map((ep) => ({
					path: ep.path,
					methods: ep.actions.map((a) => ({
						name: a.spec.method,
						auth: a.spec.auth,
						input_schema: to_surface(a.spec.input, 'input', `${ep.path} ${a.spec.method} input`),
						output_schema: to_surface(
							a.spec.output,
							'output',
							`${ep.path} ${a.spec.method} output`
						),
						side_effects: a.spec.side_effects,
						description: a.spec.description,
						rate_limit_key: a.spec.rate_limit ?? null
					}))
				}))
			: [],
		ws_endpoints: ws_endpoints?.length
			? ws_endpoints.map((ep) => ({
					path: ep.path,
					allowed_origins: ep.allowed_origins.map((re) => re.toString()),
					required_roles: ep.required_roles ?? [],
					methods: ep.actions
						.filter((a) => a.spec.kind !== 'local_call')
						.map((a) => ({
							name: a.spec.method,
							kind: a.spec.kind,
							auth: a.spec.auth,
							input_schema: to_surface(a.spec.input, 'input', `${ep.path} ${a.spec.method} input`),
							output_schema: to_surface(
								a.spec.output,
								'output',
								`${ep.path} ${a.spec.method} output`
							),
							description: a.spec.description,
							side_effects: a.spec.side_effects,
							rate_limit_key:
								a.spec.kind === 'request_response' ? (a.spec.rate_limit ?? null) : null
						}))
				}))
			: [],
		env: env_schema ? env_schema_to_surface(env_schema) : [],
		events: event_specs?.length ? events_to_surface(event_specs, diagnostics) : []
	};
};

/**
 * Create an `AppSurfaceSpec`: the surface (`generate_app_surface`) bundled with its
 * source specs and each route's error map.
 */
export const create_app_surface_spec = (options: GenerateAppSurfaceOptions): AppSurfaceSpec => {
	const route_error_maps =
		options.route_error_maps ??
		resolve_app_route_error_maps(options.route_specs, options.middleware_specs);
	const surface = generate_app_surface({ ...options, route_error_maps });
	return {
		surface,
		route_specs: options.route_specs,
		middleware_specs: options.middleware_specs,
		route_error_maps,
		rpc_endpoints: options.rpc_endpoints ?? [],
		ws_endpoints: options.ws_endpoints ? [...options.ws_endpoints] : []
	};
};
