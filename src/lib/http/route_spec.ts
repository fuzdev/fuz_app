/**
 * Route specs for Hono apps. A route is data (its method, path, auth, schemas, and
 * handler), which `apply_route_specs` registers and `generate_app_surface` describes. A raw
 * Hono route isn't in the surface.
 *
 * A spec is made by `define_route`, or by `define_route_shape` and `attach_route_handler`.
 * Both type the handler against the route. The handler takes a `RouteContext`, never the
 * Hono context, and returns a result (`http/route_result.ts`), which `apply_route_specs`
 * turns into the response.
 *
 * Every schema is a `@fuzdev/fuz_schema` schema. A request body's should be a strict
 * `object`, which refuses unknown keys, or `literal(null)` for no body.
 *
 * @module
 */

import type { Context, Handler, Hono, MiddlewareHandler } from 'hono';
import { DEV } from 'esm-env';
import {
	is_schema,
	type AnySchema,
	parse,
	type InferInput,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';
import { get_schema_entries } from '@fuzdev/fuz_schema/introspect.ts';
import type { Logger } from '@fuzdev/fuz_util/log.ts';

import { escape_unprintable } from '../log_text.ts';
import type { Db } from '../db/db.ts';
import { format_route_key } from './surface_query.ts';
import { is_service_unavailable_error, log_service_unavailable } from './service_unavailable.ts';
import {
	type RestErrorDef,
	type REST_AUTHENTICATION_REQUIRED,
	type REST_CREDENTIAL_TYPE_REQUIRED,
	type REST_INSUFFICIENT_PERMISSIONS,
	type REST_INTERNAL_ERROR,
	type REST_RATE_LIMIT_EXCEEDED,
	type REST_SERVICE_UNAVAILABLE,
	type REST_TOKEN_SCOPE_REQUIRED,
	ERROR_INVALID_JSON_BODY,
	ERROR_INVALID_REQUEST_BODY,
	ERROR_INVALID_ROUTE_PARAMS,
	ERROR_INVALID_QUERY_PARAMS,
	ERROR_INTERNAL_ERROR,
	ERROR_SERVICE_UNAVAILABLE,
	ERROR_UNSUPPORTED_CONTENT_TYPE
} from './error_schemas.ts';
import type { RateLimitKey } from '../rate_limiter.ts';
import { read_content_type } from './request_headers.ts';
import { is_post_content_type_refused } from './simple_request.ts';
import {
	JSONRPC_ERROR_CODES,
	jsonrpc_error_code_to_http_status,
	jsonrpc_error_code_to_name,
	jsonrpc_error_http_headers,
	dev_only,
	to_thrown_jsonrpc_error
} from './jsonrpc_errors.ts';
import type { JsonrpcErrorObject } from './jsonrpc.ts';
import { is_null_schema, scan_json_value } from './schema_helpers.ts';
import { is_json_response } from './route_error_check.ts';
import { dispatch_with_post_commit_rollback } from './pending_effects.ts';
import type { MiddlewareSpec } from './middleware_spec.ts';
import {
	ROUTE_RAW_REFUSED_HEADERS,
	type ReadonlyJson,
	type RouteFailOf,
	type RouteOk,
	type RouteRaw,
	type RouteRawBody,
	type RouteResult,
	type RouteSse
} from './route_result.ts';
import type { OpenedSseStream, SseStreamOptions, SseStream } from '../realtime/sse.ts';
import { SSE_RESPONSE_HEADERS } from '../realtime/sse_constants.ts';
import {
	assert_route_auth_acting_biconditional,
	assert_route_auth_invariants,
	type RouteAuth
} from './auth_shape.ts';
import { assert_validation_schema, to_wire_issues } from '../schema_issues.ts';
import { bind_inbound_json_budget, read_json_body, type JsonBodyResult } from './json_text.ts';
import type { InboundBytesBudget } from './inbound_budget.ts';
import { get_client_ip } from './client_ip.ts';
import {
	read_role_snapshot_refusal,
	type RoleSnapshotRefusalRecorder
} from './role_snapshot_refusal.ts';
import { get_header_lines } from './header_lines.ts';
import {
	read_request_query_pairs,
	read_request_route_params,
	to_query_record,
	type QueryPairsRead
} from './request_target.ts';
import { CONNECTION_IP_KEY, has_test_context_preset, RESOLVED_AUTH_KEY } from '../hono_context.ts';
import type { RequestContext, RequestContextForAuth } from '../auth/request_context.ts';
import type { ResolvedAuth } from '../auth/resolved_auth.ts';

/** A route's guards, split by which side of the authorization phase they run on. */
export interface AuthGuards {
	/**
	 * Run before the authorization phase, so they read only what the auth middleware set,
	 * and a caller they refuse costs no actor resolution.
	 */
	pre_authorization: Array<MiddlewareHandler>;
	/**
	 * Run after the authorization phase, so they can read `c.var.request_context`, such as
	 * its `role_grants`.
	 */
	post_authorization: Array<MiddlewareHandler>;
	/**
	 * Reconfirms, under lock, the authority a mutation was admitted on
	 * (`confirm_role_grants_active`). `null` for none.
	 *
	 * Runs in the route's transaction, last before the commit, whatever the handler
	 * returned but a `route_fail`. A throw rolls the route back and answers as a handler's
	 * throw does. On a route with `transaction: false`, the handler gets it as
	 * `RouteContext.before_commit` instead.
	 *
	 * Never run on a `GET`, nor on a test harness's preset context.
	 */
	before_commit: ((db: Db, auth: RequestContext | null) => Promise<void>) | null;
}

/**
 * Maps a route's `auth` to its guards. `apply_route_specs` calls it once per route, at
 * registration. `fuz_auth_guard_resolver` is the standard one.
 */
export type AuthGuardResolver = (auth: RouteAuth) => AuthGuards;

/**
 * The authorization phase of a route: resolves the acting actor and sets the request
 * context, which the post-authorization guards and the handler read.
 * `create_fuz_authorization_handler` makes the standard one.
 *
 * Called on public routes too. It runs ahead of body validation, so an `acting` declared on
 * `input` has to be read off the raw body.
 *
 * @returns the response to refuse with, or nothing to continue
 */
export type AuthorizationHandler = (c: Context, spec: RouteSpec) => Promise<Response | void>;

/** The methods a route spec can have. A `GET` route answers `HEAD` too. */
export type RouteMethod = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';

/**
 * Everything a route handler receives: the request as the pipeline validated it, the
 * per-request deps, and the few effects a handler may ask of the response.
 *
 * The fields it shares with `ActionContext` (`auth`, `client_ip`, `signal`, `db`,
 * `pending_effects`, `post_commit_effects`) have the same names and types there, so a
 * helper typed against a narrow slice, such as `QueryDeps`, `EmitAfterCommitContext`, or
 * `AuditEmitterContext`, takes either.
 */
export interface RouteContext<
	TAuth extends RequestContext | null = RequestContext | null,
	TInput = unknown,
	TParams = unknown,
	TQuery = unknown
> {
	/**
	 * The request context the authorization phase built: the account, and the acting actor
	 * with its role grants. Its `actor` is `null` when none was resolved. The whole context is
	 * `null` on a public route, and for an anonymous caller where the account is optional.
	 *
	 * A handler of a route that requires an account or an actor gets it non-null
	 * (`RequestContextForAuth`).
	 */
	auth: TAuth;
	/**
	 * The credential the auth middleware resolved, `null` for an anonymous caller. A
	 * `reads_credential` route, the RPC endpoint's aside, reads its account through
	 * `get_public_account`, not from here, so that a scope-narrowed API token gets the
	 * anonymous answer.
	 */
	credential: ResolvedAuth | null;
	/** The client IP the trusted-proxy middleware resolved, `'unknown'` without one. */
	client_ip: string;
	/**
	 * The connection's peer address as the trusted-proxy middleware read it
	 * (`ProxyOptions.get_connection_ip`), never a forwarded one. `null` without that
	 * middleware, or when the runtime gave none. For a route that admits only loopback
	 * callers.
	 *
	 * It isn't normalized, unlike `client_ip`: an IPv4-mapped `::ffff:127.0.0.1` stays that.
	 */
	connection_ip: string | null;
	/** Aborts when the client disconnects. */
	signal: AbortSignal;
	/** The validated body — `null` for a route with a `null` input (every `GET`). */
	input: TInput;
	/** The validated path params, `undefined` for a route without a `params` schema. */
	params: TParams;
	/** The validated query, `undefined` for a route without a `query` schema. */
	query: TQuery;
	/**
	 * Whether a test harness pre-built the request context — what
	 * `has_test_context_preset` reads of the Hono context: `auth` then has no
	 * rows behind it, so a handler that re-reads them skips the re-read.
	 * Never set in production.
	 */
	has_test_context_preset: boolean;
	/**
	 * The raw request, for what the pipeline neither validates nor reads, such as a
	 * `raw_body` route's body stream or the undecoded URL. Its body is already used on a route
	 * with a JSON input, and after `read_json_body`, but for a body with no declared length, which
	 * the body limit buffered and the request still carries.
	 */
	request: Request;
	/**
	 * The query string decoded strictly (`read_query_pairs`): every pair in order, or the
	 * refusal when any escape in it doesn't decode. For a parameter the `query` schema
	 * doesn't declare. Read a key with `query_first`, and answer a refusal with
	 * `REST_INVALID_QUERY_PARAMS`.
	 */
	query_pairs: QueryPairsRead;
	/**
	 * The body read as JSON text (`read_json_body`, `http/json_text.ts`), the
	 * one read the authorization phase and input validation share — for a
	 * route that parses its own body.
	 */
	read_json_body: () => Promise<JsonBodyResult>;
	/**
	 * A request header as the lines the client sent, `[]` when absent. A runtime that keeps
	 * no lines, such as Bun, gives one line with the repeats joined (`get_header_lines`).
	 */
	header_lines: (name: string) => Array<string>;
	/**
	 * Answer with `Connection: close`, so the runtime drops the connection rather than read
	 * a request body nothing will read, such as an upload refused before its end.
	 *
	 * It holds for any later answer, the 500 of a throw included. An SSE stream can't be
	 * answered after it: that result is refused with a 500.
	 */
	close_connection: () => void;
	/**
	 * Open the SSE stream this request answers with (`route_sse(stream)`).
	 *
	 * The stream works from the moment this returns, so the handler can register it before
	 * it answers. A stream the handler opens and doesn't answer with is closed, whether it
	 * answers something else or throws.
	 *
	 * @throws Error when `apply_route_specs` was given no `open_sse`
	 */
	open_sse: <T = unknown>(options?: RouteOpenSseOptions) => SseStream<T>;
	/**
	 * The route's transaction, or the pool on a route that runs in none
	 * (`RouteSpec.transaction`). There, a handler opens its own around its writes with
	 * `transaction_with_post_commit_rollback`.
	 */
	db: Db;
	/**
	 * The guards' pre-commit check (`AuthGuards.before_commit`), for a transaction the
	 * handler opens itself. `transaction_with_post_commit_rollback` runs it. A handler that
	 * opens one any other way has to call it last before the commit.
	 *
	 * Set on a mutation with `transaction: false` whose guards declare one, and `null`
	 * otherwise. It is `null` under a test preset too.
	 */
	before_commit: ((db: Db) => Promise<void>) | null;
	/**
	 * Pool writes already started, such as a failure audit row, pushed so that shutdown can
	 * wait for them. A rollback doesn't undo them (`http/pending_effects.ts`).
	 */
	pending_effects: Array<Promise<void>>;
	/**
	 * Work to run after the commit, dropped when the handler throws or its transaction
	 * rolls back. A revocation still runs when the commit step itself failed. Never push to
	 * it directly: queue through `emit_after_commit`, or `emit_revocation` for a revocation.
	 */
	post_commit_effects: Array<() => void | Promise<void>>;
}

export interface RouteOpenSseOptions extends SseStreamOptions {
	/**
	 * Logger for the stream's serialization and `on_close` listener errors and
	 * its outbound-overflow warning.
	 *
	 * @default the `log` given `apply_route_specs`
	 */
	log?: Logger;
}

/**
 * What opens an SSE stream on a request without building its response: the
 * stream and its body, the shape of `create_sse_stream` (`realtime/sse.ts`),
 * which `create_app_server` passes. Injected, so this module stays free of
 * `hono/streaming`.
 */
export type RouteSseOpener = <T>(
	c: Context,
	log: Logger,
	options?: SseStreamOptions
) => OpenedSseStream<T>;

/**
 * Route handler function — receives the `RouteContext` and returns a result
 * (`route_ok`, `route_fail`, `route_raw`, `route_sse` in
 * `http/route_result.ts`) that `apply_route_specs` turns into the response.
 *
 * The type a `RouteSpec` stores, any result: `define_route` and
 * `attach_route_handler` check a handler against its route
 * (`TypedRouteHandler`) before it is stored.
 */
export type RouteHandler = (route: RouteContext) => RouteResult | Promise<RouteResult>;

/** Marks a `RouteSpec` made by `define_route` or `attach_route_handler`; no runtime property. */
declare const ROUTE_SPEC_BRAND: unique symbol;

/** A single route definition, made by `define_route` or `attach_route_handler`. */
export interface RouteSpec {
	method: RouteMethod;
	path: string;
	auth: RouteAuth;
	handler: RouteHandler;
	description: string;
	/**
	 * URL path params schema: an `object` with a string field for each `:param` segment.
	 * One that isn't an object schema under its wrappers throws at registration
	 * (`get_schema_entries`).
	 */
	params?: AnySchema;
	/**
	 * URL query schema: an `object` with string fields, held to the same rule as `params`.
	 * A repeated name is read as its first value.
	 */
	query?: AnySchema;
	/**
	 * Request body schema, `literal(null)` for no body. A `GET` takes only `literal(null)`,
	 * and its fields go on `query`. Anything but a JSON object is refused before the schema
	 * runs, so an array schema never matches.
	 */
	input: AnySchema;
	/**
	 * Success response body schema. A mismatch is at most logged, in DEV, and the value is
	 * sent as given, undeclared keys included.
	 */
	output: AnySchema;
	/**
	 * Marks a route whose request or response is raw bytes or a streaming protocol rather
	 * than JSON, such as a binary upload or git over HTTP. It tells a `literal(null)` input
	 * that means raw bytes from one that means no body, for the surface (`AppSurfaceRoute`)
	 * and for the round-trip test suite, which skips these routes.
	 *
	 * It also changes which `Content-Type` a `POST` takes: any well-formed one that a
	 * browser can't send cross-origin without a preflight. Every other `POST` route
	 * requires `application/json`, bodyless or not. A refused type gets a 415
	 * (`http/simple_request.ts`).
	 */
	raw_body?: boolean;
	/**
	 * The handler answers JSON-RPC 2.0 envelopes, its refusals included, not REST bodies,
	 * as the routes of `create_rpc_endpoint` do. What the pipeline answers around the
	 * handler, such as the 415, is still a REST body.
	 *
	 * The DEV error check and `assert_response_matches_spec` pass over a JSON-RPC error
	 * envelope from such a route. On any other route they check one like any error body.
	 */
	jsonrpc?: boolean;
	/**
	 * Marks a route that issues a credential — a session cookie — while
	 * declaring no auth itself: login, signup, bootstrap. A forged cross-site
	 * request to one is login CSRF, so it must take the origin check, and
	 * assembly refuses it outside the auth middleware's scope, where no origin
	 * carve-out can reach (`assert_credential_routes_in_auth_scope`). A route
	 * that reads a credential (`auth.account` not `'none'`) is held there
	 * without the mark.
	 */
	mints_credential?: boolean;
	/**
	 * Marks a route that reads the resolved credential in its handler while declaring no
	 * auth gate. It answers an anonymous caller itself instead of getting the 401, as the
	 * account status route does.
	 *
	 * Outside the auth middleware's scope every caller would look anonymous, so assembly
	 * refuses the route there (`assert_credential_routes_in_auth_scope`), as it does one
	 * whose `auth.account` isn't `'none'`.
	 *
	 * Outside the RPC endpoint, the handler has to apply the token-scope rule a gate would:
	 * read the account through `get_public_account`, which answers a scope-narrowed API token
	 * as the anonymous caller.
	 */
	reads_credential?: boolean;
	/**
	 * What this route's rate limiter is keyed on. It derives the 429 `rate_limit_exceeded`
	 * and shows on the surface, but limits nothing: the handler has to call its own
	 * `RateLimiter`.
	 */
	rate_limit?: RateLimitKey;
	/**
	 * The handler's own error definitions (`rest_error`), one per code it answers with,
	 * such as a 404 for a missing row.
	 *
	 * What the framework answers is derived (`derive_route_errors`), and middleware
	 * declares its own. The route's error map is the union of all three
	 * (`resolve_route_error_map`), so a definition here replaces none of theirs.
	 */
	errors?: ReadonlyArray<RestErrorDef>;
	/**
	 * Headers every answer of the route carries: its validation and gate refusals, the
	 * handler's result, and the 500 or 503 of a throw. A refusal by middleware ahead of the
	 * route, such as the origin check, has none. For a header true of every answer, such as
	 * `Cache-Control: no-store` on a per-caller read. One of a single answer goes on the
	 * result.
	 *
	 * A handler's result that sets one of these names itself is refused with a 500, not
	 * merged. A thrown `rate_limited` error's `Retry-After` replaces a declared one.
	 *
	 * Registration throws on an empty or invalid value, a name repeated in another case,
	 * and a name in `ROUTE_RAW_REFUSED_HEADERS`, `Content-Type`, or `Content-Length`.
	 */
	response_headers?: Readonly<Record<string, string>>;
	/**
	 * Whether the handler runs in a database transaction. `false` for a route that opens
	 * its own, such as signup.
	 *
	 * It commits on a `route_ok`, `route_raw`, or `route_sse`, and rolls back on a
	 * `route_fail` or a throw.
	 *
	 * @default false for a GET, true for any other method
	 */
	transaction?: boolean;
	/**
	 * Present only in the types: a spec whose handler was checked against its
	 * route, which only `define_route` and `attach_route_handler` make. A spread
	 * of a spec keeps it, and is not checked again.
	 */
	readonly [ROUTE_SPEC_BRAND]: true;
}

/** The catch layers' answers, which a handler may also give on any route (`ALWAYS_ACCEPTED_ERRORS`). */
export type RouteAlwaysErrors = typeof REST_INTERNAL_ERROR | typeof REST_SERVICE_UNAVAILABLE;

/**
 * The derived definitions a handler may answer with itself, read off its route's `auth` and
 * `rate_limit` types: the 401 and the guards' 403s (token scope, credential type, role), for
 * a handler that re-checks admission, and the 429 of a rate-limited route. The others
 * `derive_route_errors` lists, such as the input 400s, the 415, and `role_revoked`, are left
 * out.
 */
export type RouteHandlerDerivedErrors<TAuth extends RouteAuth, TRateLimit> =
	| (TAuth['account'] extends 'required'
			? typeof REST_AUTHENTICATION_REQUIRED
			: TAuth['actor'] extends 'required'
				? typeof REST_AUTHENTICATION_REQUIRED
				: never)
	| (TAuth['required_scope'] extends string ? typeof REST_TOKEN_SCOPE_REQUIRED : never)
	| (TAuth['credential_types'] extends ReadonlyArray<string>
			? typeof REST_CREDENTIAL_TYPE_REQUIRED
			: never)
	| (TAuth['roles'] extends ReadonlyArray<string> ? typeof REST_INSUFFICIENT_PERMISSIONS : never)
	| (TRateLimit extends RateLimitKey ? typeof REST_RATE_LIMIT_EXCEEDED : never);

/**
 * What a handler of a route may return: a success typed by the input side of
 * its `output`, a raw answer, an SSE stream, or a failure of a definition the
 * route allows — its `errors`, the derived ones a handler may give
 * (`RouteHandlerDerivedErrors`), and the catch layers' (`RouteAlwaysErrors`).
 */
export type RouteHandlerResult<
	TErrors extends ReadonlyArray<RestErrorDef>,
	TOutput extends AnySchema,
	TAuth extends RouteAuth,
	TRateLimit
> =
	| RouteOk<ReadonlyJson<InferInput<TOutput>>>
	| RouteRaw
	| RouteSse
	| RouteFailOf<TErrors[number] | RouteAlwaysErrors | RouteHandlerDerivedErrors<TAuth, TRateLimit>>;

/** A `params` or `query` slot's validated value: `undefined` when the route declares no schema. */
export type RouteSlotValue<TSchema extends AnySchema | undefined> = TSchema extends AnySchema
	? Infer<TSchema>
	: undefined;

/**
 * The `RouteContext` a route's handler receives, typed from its spec: `auth`
 * narrowed by `RequestContextForAuth`, and the validated `input`, `params`,
 * and `query` by their schemas.
 */
export type TypedRouteContext<
	TAuth extends RouteAuth,
	TInput extends AnySchema,
	TParams extends AnySchema | undefined,
	TQuery extends AnySchema | undefined
> = RouteContext<
	RequestContextForAuth<TAuth>,
	Infer<TInput>,
	RouteSlotValue<TParams>,
	RouteSlotValue<TQuery>
>;

/** A route handler checked against its route; see `RouteHandlerResult` and `TypedRouteContext`. */
export type TypedRouteHandler<
	TErrors extends ReadonlyArray<RestErrorDef>,
	TOutput extends AnySchema,
	TAuth extends RouteAuth,
	TRateLimit,
	TInput extends AnySchema = AnySchema,
	TParams extends AnySchema | undefined = undefined,
	TQuery extends AnySchema | undefined = undefined
> = (
	route: TypedRouteContext<TAuth, TInput, TParams, TQuery>
) =>
	| RouteHandlerResult<TErrors, TOutput, TAuth, TRateLimit>
	| Promise<RouteHandlerResult<TErrors, TOutput, TAuth, TRateLimit>>;

/** The fields of a route that carry no type parameter. */
type RouteShapePlain = Omit<
	RouteSpec,
	| 'handler'
	| 'errors'
	| 'output'
	| 'auth'
	| 'rate_limit'
	| 'input'
	| 'params'
	| 'query'
	| typeof ROUTE_SPEC_BRAND
>;

/**
 * A route minus its handler, with the types its handler is checked against
 * kept: what `define_route_shape` returns and `attach_route_handler` takes,
 * the hono-free half of a route a cross-process suite builds its surface from.
 */
export type RouteShape<
	TErrors extends ReadonlyArray<RestErrorDef> = ReadonlyArray<RestErrorDef>,
	TOutput extends AnySchema = AnySchema,
	TAuth extends RouteAuth = RouteAuth,
	TRateLimit extends RateLimitKey | undefined = RateLimitKey | undefined,
	TInput extends AnySchema = AnySchema,
	TParams extends AnySchema | undefined = AnySchema | undefined,
	TQuery extends AnySchema | undefined = AnySchema | undefined
> = RouteShapePlain & {
	auth: TAuth;
	output: TOutput;
	input: TInput;
	params?: TParams;
	query?: TQuery;
	errors?: TErrors;
	rate_limit?: TRateLimit;
};

/**
 * Refuses an `errors` list whose definitions were erased to `RestErrorDef`
 * (a code typed `string`), which would allow a handler any failure.
 */
export type KnownRouteErrors<TErrors extends ReadonlyArray<RestErrorDef>> =
	string extends TErrors[number]['code'] ? ReadonlyArray<never> : TErrors;

/**
 * Define a route, its handler typed against the route's schemas, `errors`, `auth`, and
 * `rate_limit` (`TypedRouteContext`, `RouteHandlerResult`).
 *
 * A list typed `Array<RestErrorDef>` is a type error as `errors`, since it would allow any
 * failure (`KnownRouteErrors`).
 *
 * On a route that requires an account or an actor, the stored handler throws, for a 500,
 * when the request context lacks one, such as after a spread of the spec rewrote its
 * `auth`, or in a harness that skipped the gate.
 */
// @__NO_SIDE_EFFECTS__
export const define_route = <
	const TErrors extends ReadonlyArray<RestErrorDef> = [],
	TOutput extends AnySchema = AnySchema,
	const TAuth extends RouteAuth = RouteAuth,
	TRateLimit extends RateLimitKey | undefined = undefined,
	TInput extends AnySchema = AnySchema,
	TParams extends AnySchema | undefined = undefined,
	TQuery extends AnySchema | undefined = undefined
>(
	spec: RouteShape<TErrors, TOutput, TAuth, TRateLimit, TInput, TParams, TQuery> & {
		errors?: KnownRouteErrors<TErrors>;
		handler: TypedRouteHandler<TErrors, TOutput, TAuth, TRateLimit, TInput, TParams, TQuery>;
	}
): RouteSpec => {
	const handler = guard_route_auth(spec.auth, spec.handler as unknown as RouteHandler);
	return (handler === (spec.handler as unknown)
		? spec
		: { ...spec, handler }) as unknown as RouteSpec;
};

/**
 * Define a route minus its handler, for a module that must not import the handler's
 * dependencies, such as one a test builds its surface from. `attach_route_handler` adds the
 * handler, checked against the shape.
 */
// @__NO_SIDE_EFFECTS__
export const define_route_shape = <
	const TErrors extends ReadonlyArray<RestErrorDef> = [],
	TOutput extends AnySchema = AnySchema,
	const TAuth extends RouteAuth = RouteAuth,
	TRateLimit extends RateLimitKey | undefined = undefined,
	TInput extends AnySchema = AnySchema,
	TParams extends AnySchema | undefined = undefined,
	TQuery extends AnySchema | undefined = undefined
>(
	shape: RouteShape<TErrors, TOutput, TAuth, TRateLimit, TInput, TParams, TQuery> & {
		errors?: KnownRouteErrors<TErrors>;
	}
): RouteShape<TErrors, TOutput, TAuth, TRateLimit, TInput, TParams, TQuery> => shape;

/**
 * Attach a handler to a route shape (`define_route_shape`), in a new spec. The handler is
 * checked and guarded as `define_route` does.
 */
// @__NO_SIDE_EFFECTS__
export const attach_route_handler = <
	TErrors extends ReadonlyArray<RestErrorDef>,
	TOutput extends AnySchema,
	TAuth extends RouteAuth,
	TRateLimit extends RateLimitKey | undefined,
	TInput extends AnySchema,
	TParams extends AnySchema | undefined,
	TQuery extends AnySchema | undefined
>(
	shape: RouteShape<TErrors, TOutput, TAuth, TRateLimit, TInput, TParams, TQuery> & {
		errors?: KnownRouteErrors<TErrors>;
	},
	handler: TypedRouteHandler<TErrors, TOutput, TAuth, TRateLimit, TInput, TParams, TQuery>
): RouteSpec =>
	({
		...shape,
		handler: guard_route_auth(shape.auth, handler as unknown as RouteHandler)
	}) as unknown as RouteSpec;

/**
 * Wraps a handler to throw when the request context its route requires is missing
 * (`define_route`). Any other route's handler is returned as it is.
 */
const guard_route_auth = (auth: RouteAuth, handler: RouteHandler): RouteHandler => {
	const requires_actor = auth.actor === 'required';
	if (!requires_actor && auth.account !== 'required') return handler;
	return (route) => {
		if (route.auth === null || (requires_actor && route.auth.actor === null)) {
			throw new Error(
				`a route handler typed for ${requires_actor ? 'an acting actor' : 'an account'} ran with ${
					route.auth === null ? 'no request context' : 'no acting actor'
				} — the route's auth gate did not run`
			);
		}
		return handler(route);
	};
};

/**
 * A handler's result made ready to answer, by `prepare_route_response`: what
 * `emit_route_response` builds the response from.
 */
export type PreparedRouteResponse =
	| {
			readonly kind: 'body';
			/**
			 * `undefined` for a success, which answers the context's status: 200 unless a
			 * middleware set one.
			 */
			readonly status: number | undefined;
			readonly body: RouteRawBody;
			/** Absent for a raw answer with no headers. */
			readonly headers: Record<string, string | Array<string>> | undefined;
			/** A success's `Set-Cookie` lines, `[]` for any other result. */
			readonly set_cookie: ReadonlyArray<string>;
	  }
	| {
			readonly kind: 'sse';
			readonly stream: SseStream<never>;
			readonly body: ReadableStream<Uint8Array>;
	  };

/**
 * `SSE_RESPONSE_HEADERS` without `Connection: keep-alive`, for a `HEAD`. With no stream to
 * hold open, that header would keep the connection past a client's `Connection: close`.
 */
const SSE_HEAD_RESPONSE_HEADERS: Readonly<Record<string, string>> = Object.freeze(
	Object.fromEntries(
		Object.entries(SSE_RESPONSE_HEADERS).filter(([name]) => name.toLowerCase() !== 'connection')
	)
);

/** A `Content-Length` value: a decimal integer with no leading zero. */
const CONTENT_LENGTH_PATTERN = /^(0|[1-9]\d*)$/;

/** The statuses a response may not carry a body on. */
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);

/**
 * The statuses a response may not declare a `Content-Length` on: 204 (RFC
 * 9110 §8.6) and 205, whose response has no content (§15.3.6). A 304 may,
 * naming the size the selected representation would have (§8.6, §15.4.5), so
 * it keeps the rules of a null body.
 */
const NO_CONTENT_LENGTH_STATUSES: ReadonlySet<number> = new Set([204, 205]);

const ROUTE_RAW_REFUSED: ReadonlySet<string> = new Set(ROUTE_RAW_REFUSED_HEADERS);

/** A status a `Response` can be built with, 200 to 599. */
const is_route_status = (status: unknown): status is number =>
	typeof status === 'number' && Number.isInteger(status) && status >= 200 && status <= 599;

const is_route_raw_body = (body: unknown): body is RouteRawBody =>
	body === null ||
	typeof body === 'string' ||
	body instanceof Uint8Array ||
	body instanceof ReadableStream;

/**
 * Whether a view's resizable buffer shrank below it: such a view reads as
 * empty (`byteLength` 0) and every runtime would answer it as zero bytes, so
 * nothing but this tells it from bytes that are empty. Every method that
 * validates a view (`at` among them) throws on one out of bounds.
 */
const is_view_out_of_bounds = (view: Uint8Array): boolean => {
	if (view.byteLength !== 0) return false;
	try {
		view.at(0);
		return false;
	} catch {
		return true;
	}
};

/**
 * Prepare the response for a handler's result. Every check that can refuse the result is
 * here, inside any transaction the route runs in, so a refusal rolls back and its
 * post-commit effects are discarded. JSON bodies are serialized here for the same reason.
 * Nothing is written on the response.
 *
 * What it refuses, beyond a value that has no result's shape (`undefined` or a `Response`, say):
 *
 * - a success whose value has no JSON text, or with a `set_cookie` line that a `Headers`
 *   refuses or that holds a control character other than a tab inside it
 * - a failure that carries `set_cookie`, whose status is outside 200 to 599, or whose
 *   definition derives `Content-Length`, a header of `ROUTE_RAW_REFUSED_HEADERS`, or a
 *   header `check_header_record` refuses
 * - a raw answer that breaks the rules of `prepare_raw`
 * - an SSE stream this request didn't open, or any after `close_connection`
 * - a header the route declares in `response_headers`, set by a failure, a raw answer, or
 *   `SSE_RESPONSE_HEADERS`
 *
 * @throws TypeError naming the request and what was refused. What `JSON.stringify` throws
 *   on a value, or a definition's `headers` on a body, passes through.
 */
export const prepare_route_response = (
	result: RouteResult,
	options: {
		/** Names the request in a refusal, `METHOD path`. */
		label: string;
		/** The streams `open_sse` opened for this request, each with its body. */
		opened_sse: ReadonlyMap<SseStream<never>, ReadableStream<Uint8Array>>;
		/** The route's `response_headers` names, lowercase. Default none. */
		response_header_names?: ReadonlySet<string>;
		/** Whether the handler called `close_connection`. Default `false`. */
		close_requested?: boolean;
	}
): PreparedRouteResponse => {
	const { label, opened_sse, response_header_names, close_requested = false } = options;
	const refuse = (reason: string): never => {
		throw new TypeError(
			`${label}: a route handler returned ${reason} — return \`route_ok\`, \`route_fail\`, \`route_raw\`, or \`route_sse\``
		);
	};
	const prepared = prepare_result(result, label, opened_sse, refuse);
	if (prepared.kind === 'sse') {
		if (close_requested) {
			return refuse('an SSE stream after asking to close the connection');
		}
		if (response_header_names) {
			for (const name of Object.keys(SSE_RESPONSE_HEADERS)) {
				if (response_header_names.has(name.toLowerCase())) {
					return refuse(`an SSE stream on a route declaring \`${name.toLowerCase()}\``);
				}
			}
		}
	} else if (response_header_names && prepared.headers && result.ok !== true) {
		// a success's only headers are `JSON_HEADERS`, which no declaration may name
		for (const name of Object.keys(prepared.headers)) {
			if (response_header_names.has(name.toLowerCase())) {
				return refuse(
					`a header \`${name.toLowerCase()}\` the route declares in \`response_headers\``
				);
			}
		}
	}
	return prepared;
};

const prepare_result = (
	result: RouteResult,
	label: string,
	opened_sse: ReadonlyMap<SseStream<never>, ReadableStream<Uint8Array>>,
	refuse: (reason: string) => never
): PreparedRouteResponse => {
	if (result instanceof Response) return refuse('a Response');
	if (result?.ok === true) {
		// a function, symbol, or `undefined` is no JSON value: `JSON.stringify`
		// writes nothing for it, which would answer an empty 200
		const text: unknown = JSON.stringify(result.value);
		if (typeof text !== 'string') return refuse('a success without a JSON value');
		const set_cookie = check_header_lines(result.set_cookie, label);
		return { kind: 'body', status: undefined, body: text, headers: JSON_HEADERS, set_cookie };
	}
	if (result?.ok === 'raw') return prepare_raw(result, refuse);
	if (result?.ok === 'sse') {
		const body = opened_sse.get(result.stream);
		if (!body) return refuse('an SSE stream this request did not open');
		return { kind: 'sse', stream: result.stream, body };
	}
	if (result && !result.ok && result.def !== undefined && is_route_status(result.status)) {
		if ('set_cookie' in result) return refuse('a failure carrying a cookie');
		const derived = result.def.headers?.(result.body as never);
		const headers = check_header_record({ ...JSON_HEADERS, ...derived }, refuse);
		for (const name of Object.keys(headers)) {
			const lower = name.toLowerCase();
			// the server writes the length of the body serialized here
			if (lower === 'content-length' || ROUTE_RAW_REFUSED.has(lower)) {
				return refuse(`a failure carrying \`${lower}\``);
			}
		}
		return {
			kind: 'body',
			status: result.status,
			body: JSON.stringify(result.body),
			headers,
			set_cookie: []
		};
	}
	return refuse('a malformed result');
};

/** The headers `c.json` writes, a success's and a failure's. */
const JSON_HEADERS: Readonly<Record<string, string>> = Object.freeze({
	'Content-Type': 'application/json'
});

const prepare_raw = (raw: RouteRaw, refuse: (reason: string) => never): PreparedRouteResponse => {
	const { status, body } = raw;
	if (!is_route_status(status)) return refuse(`a raw answer at status ${String(status)}`);
	if (!is_route_raw_body(body)) return refuse('a raw answer whose body is no `RouteRawBody`');
	// what a `Response` can't be built from, or a runtime can't write
	if (body instanceof ReadableStream && body.locked) {
		return refuse('a raw answer whose stream body is locked');
	}
	if (body instanceof Uint8Array && body.buffer instanceof ArrayBuffer && body.buffer.detached) {
		return refuse('a raw answer whose bytes are detached');
	}
	if (body instanceof Uint8Array && is_view_out_of_bounds(body)) {
		return refuse('a raw answer whose bytes are out of their shrunk buffer');
	}
	if (body !== null && NULL_BODY_STATUSES.has(status)) {
		return refuse(`a raw answer with a body at null-body status ${status}`);
	}
	if (typeof raw.headers !== 'object' || raw.headers === null) {
		return refuse('a raw answer without a headers record');
	}
	const headers = check_header_record(raw.headers, refuse);
	const names = Object.keys(headers).map((name) => name.toLowerCase());
	for (const name of names) {
		if (ROUTE_RAW_REFUSED.has(name)) return refuse(`a raw answer carrying \`${name}\``);
	}
	if (body !== null && !names.includes('content-type')) {
		return refuse('a raw answer with a body and no `Content-Type`');
	}
	const length_name = Object.keys(headers).find((name) => name.toLowerCase() === 'content-length');
	if (length_name !== undefined) {
		if (NO_CONTENT_LENGTH_STATUSES.has(status)) {
			return refuse(`a raw answer with a \`Content-Length\` at status ${status}`);
		}
		const length = headers[length_name];
		if (typeof length !== 'string' || !CONTENT_LENGTH_PATTERN.test(length)) {
			return refuse(
				'a raw answer whose `Content-Length` is not a decimal integer without a leading zero'
			);
		}
		if (!Number.isSafeInteger(Number(length))) {
			return refuse(
				`a raw answer whose \`Content-Length\` ${length} is past the safe integer range`
			);
		}
		// a null or stream body declares a size it does not carry (`HEAD`,
		// `X-Accel-Redirect`); a body in hand must be exactly that size
		const byte_length =
			typeof body === 'string'
				? new TextEncoder().encode(body).byteLength
				: body instanceof Uint8Array
					? body.byteLength
					: null;
		if (byte_length !== null && Number(length) !== byte_length) {
			return refuse(
				`a raw answer whose \`Content-Length\` ${length} is not its body's ${byte_length} bytes`
			);
		}
	}
	return {
		kind: 'body',
		status,
		body,
		headers: names.length === 0 ? undefined : headers,
		set_cookie: []
	};
};

/** A header value a `Headers` reads as empty, stripping the whitespace around it. */
const EMPTY_HEADER_VALUE_PATTERN = /^[\t\n\r ]*$/;

/**
 * A header value without the whitespace around it, as a `Headers` stores it. The lookbehind
 * keeps a long run of whitespace inside a value from taking quadratic time.
 */
const strip_header_value = (value: string): string =>
	value.replace(/^[\t\n\r ]+|(?<![\t\n\r ])[\t\n\r ]+$/g, '');

/**
 * Whether a value a `Headers` accepts holds an ASCII control character other than a tab,
 * once the whitespace around it is stripped. Node's `writeHead` throws on one, after the
 * commit.
 */
const has_header_control_character = (value: string): boolean =>
	/[^\t\x20-\x7e\x80-\xff]/.test(strip_header_value(value));

/**
 * A copy of a header record, each value without the whitespace around it, as a `Headers`
 * stores it: Node's `writeHead` throws on a line break at either end too. Refuses a name
 * given twice in any case, a name or value a `Headers` refuses, and a value that holds a
 * control character other than a tab inside it, is blank, an empty list, or no string or
 * list of strings.
 */
const check_header_record = (
	record: Readonly<Record<string, unknown>>,
	refuse: (reason: string) => never
): Record<string, string | Array<string>> => {
	const copy: Record<string, string | Array<string>> = {};
	const seen: Set<string> = new Set();
	const trial = new Headers();
	for (const [name, value] of Object.entries(record)) {
		const lower = name.toLowerCase();
		if (seen.has(lower)) return refuse(`headers naming \`${lower}\` twice`);
		seen.add(lower);
		const values = typeof value === 'string' ? [value] : value;
		if (!Array.isArray(values) || !values.every((v) => typeof v === 'string')) {
			return refuse(`a header \`${name}\` that is no string or list of strings`);
		}
		if (values.length === 0 || values.some((v) => EMPTY_HEADER_VALUE_PATTERN.test(v))) {
			return refuse(`a header \`${name}\` with an empty value`);
		}
		try {
			for (const v of values) trial.append(name, v);
		} catch {
			return refuse(`a header \`${name}\` a \`Headers\` refuses`);
		}
		if (values.some(has_header_control_character)) {
			return refuse(`a header \`${name}\` holding a control character`);
		}
		copy[name] =
			typeof value === 'string' ? strip_header_value(value) : values.map(strip_header_value);
	}
	return copy;
};

/**
 * A success's `set_cookie` lines, each checked to be a string a `Headers` accepts, with no
 * control character but a tab inside it. The lines are returned as given: a `Headers`
 * strips the whitespace around them.
 */
const check_header_lines = (lines: unknown, label: string): ReadonlyArray<string> => {
	if (!Array.isArray(lines)) {
		throw new TypeError(`${label}: a route success whose \`set_cookie\` is no list`);
	}
	const trial = new Headers();
	for (const line of lines) {
		if (typeof line !== 'string') {
			throw new TypeError(`${label}: a route success whose \`set_cookie\` holds a non-string`);
		}
		try {
			trial.append('set-cookie', line);
		} catch {
			throw new TypeError(
				`${label}: a route success whose \`set_cookie\` holds a line a \`Headers\` refuses`
			);
		}
		if (has_header_control_character(line)) {
			throw new TypeError(
				`${label}: a route success whose \`set_cookie\` holds a line with a control character`
			);
		}
	}
	return lines as ReadonlyArray<string>;
};

/**
 * Build the response from what `prepare_route_response` prepared. Call it only once the
 * route's transaction has ended, so that a commit that fails sends nothing the handler
 * returned.
 *
 * It is built through the Hono context, so it carries the headers the middleware put there.
 * A success's `Set-Cookie` lines follow the middleware's.
 *
 * A `HEAD` gets the status and headers of the `GET`, but an SSE answer's without
 * `Connection`. Hono drops a `HEAD` body without cancelling it, so a stream is released
 * here: an SSE stream is closed, and a raw stream body is cancelled.
 *
 * @throws TypeError when the runtime refuses the body, which the prepare doesn't always
 *   see, such as a stream that was read from and released, on some runtimes
 */
export const emit_route_response = (c: Context, prepared: PreparedRouteResponse): Response => {
	const head = c.req.method === 'HEAD';
	if (prepared.kind === 'sse') {
		if (head) {
			prepared.stream.close();
			cancel_unread(prepared.body);
			return c.body(null, undefined, SSE_HEAD_RESPONSE_HEADERS);
		}
		return c.body(prepared.body as never, undefined, SSE_RESPONSE_HEADERS);
	}
	const { status, headers, set_cookie } = prepared;
	let { body } = prepared;
	if (head && body instanceof ReadableStream) {
		cancel_unread(body);
		body = null;
	}
	const data = body as never;
	if (set_cookie.length === 0) return c.body(data, status as never, headers);
	// the `ResponseInit` form appends its `set-cookie` lines to the context's
	// headers, after the middleware's, where a header record would replace them
	const init: ResponseInit = {
		status,
		headers: set_cookie.map((line): [string, string] => ['set-cookie', line])
	};
	return c.body(data, init as never, headers);
};

/**
 * The header names `RouteSpec.response_headers` may not declare, lowercase:
 * `ROUTE_RAW_REFUSED_HEADERS`, which are the server's or a success's, and the
 * two a body determines.
 */
const RESPONSE_HEADERS_REFUSED: ReadonlySet<string> = new Set([
	...ROUTE_RAW_REFUSED_HEADERS,
	'content-type',
	'content-length'
]);

/**
 * Throws unless every answer can carry `response_headers`: the rules of
 * `check_header_record`, one string per name, and no name in `RESPONSE_HEADERS_REFUSED`.
 */
const assert_response_headers = (
	record: Readonly<Record<string, string>> | undefined,
	route_key: string
): void => {
	if (record === undefined) return;
	const refuse = (reason: string): never => {
		throw new Error(`Route "${route_key}": response_headers holds ${reason}`);
	};
	if (typeof record !== 'object' || record === null || Array.isArray(record)) {
		refuse('no headers record');
	}
	check_header_record(record, refuse);
	for (const [name, value] of Object.entries(record)) {
		if (typeof value !== 'string') refuse(`a header \`${name}\` that is no string`);
		if (RESPONSE_HEADERS_REFUSED.has(name.toLowerCase())) {
			refuse(`\`${name.toLowerCase()}\`, which a route may not declare for every answer`);
		}
	}
};

/**
 * The stage that writes a route's `response_headers` on the context. It runs ahead of every
 * stage that can answer, so each answer built through the context carries them. Empty when
 * the route declares none.
 */
const create_response_headers_entry = (
	record: Readonly<Record<string, string>> | undefined
): Array<MiddlewareHandler> => {
	if (record === undefined) return [];
	const entries = Object.entries(record);
	if (entries.length === 0) return [];
	const write: MiddlewareHandler = async (c, next): Promise<void> => {
		for (const [name, value] of entries) c.header(name, value);
		await next();
	};
	return [write];
};

/**
 * The content-type check of a `POST` route: a 415 when `is_post_content_type_refused`,
 * ahead of every other stage that can answer.
 *
 * Empty for other methods (`http/simple_request.ts`).
 */
const create_content_type_check = (spec: RouteSpec): Array<MiddlewareHandler> => {
	if (spec.method !== 'POST') return [];
	const raw_body = spec.raw_body ?? false;
	const check: MiddlewareHandler = async (c, next): Promise<Response | void> => {
		if (
			is_post_content_type_refused(read_content_type(get_header_lines(c, 'content-type')), raw_body)
		) {
			return c.json({ error: ERROR_UNSUPPORTED_CONTENT_TYPE }, 415);
		}
		await next();
	};
	return [check];
};

/**
 * The input validation of a route: reads the JSON body and parses it with `input_schema`.
 * Empty for a null input, which every `GET` has.
 *
 * It refuses with:
 *
 * - 503 `service_unavailable` when the server's in-flight budget can't hold the body
 * - 400 `invalid_json_body` when `read_json_body` refuses the body any other way
 *   (`JsonTextRefusal`), or when it is JSON but no object
 * - 400 `invalid_request_body` when it holds U+0000 in a string or key, which Postgres
 *   refuses to store, or fails the schema
 *
 * @mutates `c.var.validated_input` - set to the parsed body on success
 */
const create_input_validation = (input_schema: AnySchema): Array<MiddlewareHandler> => {
	if (is_null_schema(input_schema)) return [];

	const validate: MiddlewareHandler = async (c, next): Promise<Response | void> => {
		const read = await read_json_body(c.req);
		if (!read.ok) {
			return read.refusal === 'server_busy'
				? c.json({ error: ERROR_SERVICE_UNAVAILABLE }, 503)
				: c.json({ error: ERROR_INVALID_JSON_BODY }, 400);
		}
		const body = read.value;
		if (typeof body !== 'object' || body === null || Array.isArray(body)) {
			return c.json({ error: ERROR_INVALID_JSON_BODY }, 400);
		}
		// ahead of the schema and without `issues`, as the Rust spine's `parse_json_body`
		// answers it
		if (scan_json_value(body).nul) return c.json({ error: ERROR_INVALID_REQUEST_BODY }, 400);
		const result = parse(input_schema, body);
		if (!result.ok) {
			return c.json(
				{
					error: ERROR_INVALID_REQUEST_BODY,
					issues: dev_only(() => to_wire_issues(result.issues))
				},
				400
			);
		}
		c.set('validated_input', result.value);
		await next();
	};
	return [validate];
};

/**
 * The path params validation of a route, empty without a schema. It refuses with 400
 * `invalid_route_params` when the schema fails, or when an escape in the path doesn't
 * decode, whatever the schema.
 *
 * @mutates `c.var.validated_params` - set to the parsed and validated path params on success
 */
const create_params_validation = (params_schema?: AnySchema): Array<MiddlewareHandler> => {
	if (!params_schema) return [];

	const validate: MiddlewareHandler = async (c, next): Promise<Response | void> => {
		const raw_params = read_request_route_params(c);
		if (!raw_params.ok) return c.json({ error: ERROR_INVALID_ROUTE_PARAMS }, 400);
		const result = parse(params_schema, raw_params.value);
		if (!result.ok) {
			return c.json(
				{
					error: ERROR_INVALID_ROUTE_PARAMS,
					issues: dev_only(() => to_wire_issues(result.issues))
				},
				400
			);
		}
		c.set('validated_params', result.value);
		await next();
	};
	return [validate];
};

/**
 * The query validation of a route, empty without a schema. It parses each name's first
 * value (`to_query_record`). It refuses with 400 `invalid_query_params` when the schema
 * fails, or when any escape in the query doesn't decode.
 *
 * @mutates `c.var.validated_query` - set to the parsed and validated query params on success
 */
const create_query_validation = (query_schema?: AnySchema): Array<MiddlewareHandler> => {
	if (!query_schema) return [];

	const validate: MiddlewareHandler = async (c, next): Promise<Response | void> => {
		const raw_query = read_request_query_pairs(c);
		if (!raw_query.ok) return c.json({ error: ERROR_INVALID_QUERY_PARAMS }, 400);
		const result = parse(query_schema, to_query_record(raw_query.value));
		if (!result.ok) {
			return c.json(
				{
					error: ERROR_INVALID_QUERY_PARAMS,
					issues: dev_only(() => to_wire_issues(result.issues))
				},
				400
			);
		}
		c.set('validated_query', result.value);
		await next();
	};
	return [validate];
};

/**
 * Wrap a handler to check its 2xx JSON responses against the output schema, in DEV only. A
 * mismatch, or a schema that throws, is logged, and the response is returned unchanged. A
 * `literal(null)` output isn't checked. Error responses are checked by
 * `create_dev_route_error_check`.
 */
const wrap_output_validation = (
	handler: Handler,
	output_schema: AnySchema,
	log: Logger
): Handler => {
	if (!DEV) return handler;
	if (is_null_schema(output_schema)) return handler;
	return async (c, next) => {
		const response = await handler(c, next);
		if (!response.ok) return response;
		// Only validate JSON responses — streaming responses (SSE) would hang on .json().
		if (!is_json_response(response)) return response;
		let body: unknown;
		try {
			body = await response.clone().json();
		} catch {
			// clone() or json() failed on a response claiming application/json
			return response;
		}
		const message = `Output schema mismatch: ${c.req.method} ${escape_unprintable(c.req.path)}`;
		let result: ReturnType<typeof parse>;
		try {
			result = parse(output_schema, body);
		} catch (error) {
			// the schema itself threw, such as from a `transform`
			log.error(message, error);
			return response;
		}
		if (!result.ok) log.error(message, result.issues);
		return response;
	};
};

/**
 * Mount middleware specs, in order. One mounted after a route doesn't run on that route, so
 * call it ahead of `apply_route_specs`.
 */
export const apply_middleware_specs = (app: Hono, specs: ReadonlyArray<MiddlewareSpec>): void => {
	for (const spec of specs) {
		app.use(spec.path, spec.handler);
	}
};

/**
 * Wrap a handler so a throw becomes a flat REST error body:
 *
 * - The server can't serve the request for now (`is_service_unavailable_error`): 503
 *   `{error: 'service_unavailable'}`, with no `message`. Logged. The Rust spine's
 *   `db_unavailable_response` answers the same.
 * - A thrown JSON-RPC error (`to_thrown_jsonrpc_error`): the body of
 *   `build_rest_error_body` at the code's HTTP status, with the headers the error derives.
 *   The JSON-RPC code itself isn't sent. An `internal_error` is logged as the last case is,
 *   and no other code is.
 * - Anything else: 500 `{error: 'internal_error'}`, logged with the request's method and
 *   path, with the error's `message` in DEV only.
 */
const wrap_error_catch = (handler: Handler, log: Logger): Handler => {
	return async (c, next) => {
		try {
			return await handler(c, next);
		} catch (err) {
			if (is_service_unavailable_error(err)) {
				log_service_unavailable(log, err);
				return c.json({ error: ERROR_SERVICE_UNAVAILABLE }, 503);
			}
			// recognized by brand, so a second fuz_app copy's error maps too
			const thrown = to_thrown_jsonrpc_error(err);
			if (!thrown || thrown.code === JSONRPC_ERROR_CODES.internal_error) {
				log.error(
					`Unhandled handler error: ${c.req.method} ${escape_unprintable(c.req.path)}`,
					err
				);
			}
			if (thrown) {
				const status = jsonrpc_error_code_to_http_status(thrown.code);
				return c.json(build_rest_error_body(thrown), status, jsonrpc_error_http_headers(thrown));
			}
			// a raw exception message can leak internals, so only DEV sends it
			const body: Record<string, unknown> = {
				error: ERROR_INTERNAL_ERROR,
				message: dev_only(() => (err instanceof Error ? err.message : undefined))
			};
			return c.json(body, 500);
		}
	};
};

/**
 * The REST body of a thrown JSON-RPC error. `error` is `data.reason` when that is a string,
 * and otherwise the code's name (`jsonrpc_error_code_to_name`).
 *
 * The other fields of an object `data` are spread beside it, a `reason` that isn't a string
 * included. An `error` among them never replaces the reason. Any other `data` is dropped.
 * The error's `message` is added, replacing one in `data`, unless it is empty or repeats
 * the reason.
 */
const build_rest_error_body = (err: JsonrpcErrorObject): Record<string, unknown> => {
	let reason: string;
	const rest: Record<string, unknown> = {};
	if (
		err.data !== null &&
		typeof err.data === 'object' &&
		!Array.isArray(err.data) &&
		typeof (err.data as { reason?: unknown }).reason === 'string'
	) {
		const { reason: data_reason, ...other } = err.data as Record<string, unknown> & {
			reason: string;
		};
		reason = data_reason;
		Object.assign(rest, other);
	} else {
		reason = jsonrpc_error_code_to_name(err.code);
		if (err.data !== null && typeof err.data === 'object' && !Array.isArray(err.data)) {
			Object.assign(rest, err.data);
		}
	}
	const body: Record<string, unknown> = { error: reason, ...rest };
	// set again, as `data` can hold an `error` of its own
	body.error = reason;
	if (err.message && err.message !== reason) body.message = err.message;
	return body;
};

/**
 * Wrap a handler so its response goes out with the headers it was built with.
 *
 * When a middleware read `c.res` ahead of the handler, as Hono's `cors()` does, Hono
 * rebuilds the response it is given and lays the context's headers over it, all but
 * `Content-Type`: a login's new cookie would be lost to the clear of a stale one. The
 * response was built through the context and holds those headers already, so its own
 * are put back.
 *
 * It wraps every other handler wrapper, since the error catch's answer needs it too. A request
 * already answered, such as by a timeout, keeps its answer, and the late response's body is
 * cancelled, so a stream releases its source.
 */
const wrap_context_response = (handler: Handler): Handler => {
	return async (c, next) => {
		const response: Response = await handler(c, next);
		if (c.finalized) {
			if (response.body) cancel_unread(response.body);
			return response;
		}
		c.res = response;
		if (c.res !== response) {
			const { headers } = c.res;
			headers.delete('set-cookie');
			for (const [name, value] of response.headers) {
				if (name === 'set-cookie') headers.append(name, value);
				else headers.set(name, value);
			}
		}
		return c.res;
	};
};

/**
 * Register route specs on a Hono app. A request to a route runs these stages, and the first
 * to refuse answers:
 *
 * 1. The content type, on a `POST`: 415.
 * 2. `params`, then `query`: 400. They run ahead of the guards since they address the route,
 *    and the authorization phase can read `acting` off the query.
 * 3. The pre-authorization guards. With `fuz_auth_guard_resolver`: 401, then 403 for the
 *    credential type and the token scope.
 * 4. The authorization phase, `options.authorize`, which can refuse the acting actor.
 * 5. The post-authorization guards. With `fuz_auth_guard_resolver`: 403 for the role.
 * 6. `input`: 400, or 503 when the in-flight budget can't hold the body. It runs last so
 *    that a caller refused earlier learns nothing of the body's shape.
 * 7. The handler, in a transaction when `RouteSpec.transaction` says so.
 *
 * What the handler throws is answered as a REST error:
 *
 * - A thrown JSON-RPC error: its status, with a string `data.reason`, or else its code's
 *   name, as `error`. Its message and the other fields of `data` are sent beside it, with
 *   the exceptions `build_rest_error_body` gives.
 * - A database or capability unavailable for now: 503.
 * - Anything else: 500.
 *
 * What an earlier stage throws goes to the app's `onError`.
 *
 * In DEV, a 2xx JSON body that doesn't match the route's `output` is logged and still sent.
 * A `literal(null)` output isn't checked.
 *
 * @param db - the pool, which the routes' transactions open on
 * @throws Error when two specs share a method and path, or when a spec breaks a rule of its
 *   fields (`RouteSpec`) or of its auth (`RouteAuth`), such as an account and actor both
 *   `'optional'` on a method other than `GET`
 */
export const apply_route_specs = (
	app: Hono,
	specs: Array<RouteSpec>,
	resolve_auth_guards: AuthGuardResolver,
	log: Logger,
	db: Db,
	options: ApplyRouteSpecsOptions
): void => {
	const { authorize, open_sse, inbound_budget, record_role_snapshot_refusal } = options;
	// first on every route: the request's JSON is charged to the server's
	// in-flight budget from its first read, and credited once the response is
	// produced, whichever stage answers. A request `create_app_server` bound
	// keeps that binding
	const bind_inbound_budget: MiddlewareHandler = async (c, next): Promise<void> => {
		const release = bind_inbound_json_budget(c.req.raw, inbound_budget);
		try {
			await next();
		} finally {
			release();
		}
	};
	const registered = new Set<string>();
	for (const spec of specs) {
		const route_key = format_route_key(spec);
		if (registered.has(route_key)) {
			throw new Error(
				`Duplicate route: ${route_key} — each method+path combination must be unique`
			);
		}
		registered.add(route_key);
		assert_schema_slots(spec, route_key);
		assert_get_has_no_input(spec, route_key);
		assert_object_slot(spec.params, 'params', route_key);
		assert_object_slot(spec.query, 'query', route_key);
		assert_response_headers(spec.response_headers, route_key);
		assert_route_auth_invariants(spec.auth, `Route "${route_key}"`);
		assert_identity_optional_is_read(spec, route_key);
		assert_route_auth_acting_biconditional(
			spec.auth,
			{ input: spec.input, query: spec.query },
			`Route "${route_key}"`
		);
		const {
			pre_authorization: pre_authorization_guards,
			post_authorization: post_authorization_guards,
			before_commit
		} = resolve_auth_guards(spec.auth);
		const response_headers_entry = create_response_headers_entry(spec.response_headers);
		const content_type_check = create_content_type_check(spec);
		const params_validation = create_params_validation(spec.params);
		const query_validation = create_query_validation(spec.query);
		const input_validation = create_input_validation(spec.input);
		const authorization: Array<MiddlewareHandler> = authorize
			? [
					async (c, next): Promise<Response | void> => {
						const response = await authorize(c, spec);
						if (response) return response;
						await next();
					}
				]
			: [];
		// adapt RouteHandler → Handler (construct RouteContext, call
		// spec.handler, build the response from its result)
		const use_transaction = spec.transaction ?? spec.method !== 'GET';
		const inner = spec.handler;
		const response_header_names: ReadonlySet<string> = new Set(
			Object.keys(spec.response_headers ?? {}).map((name) => name.toLowerCase())
		);
		const has_input = !is_null_schema(spec.input);
		let handler: Handler = async (c) => {
			const label = `${c.req.method} ${escape_unprintable(c.req.path)}`;
			const opened_sse: Map<SseStream<never>, ReadableStream<Uint8Array>> = new Map();
			// what the handler returned, and the stream body the response took
			let returned: RouteResult | undefined;
			let answered_body: ReadableStream<Uint8Array> | null = null;
			// `close_connection` asks; the header is written once, on whichever
			// answer the route gives — the emitted result or the error catch's
			let close_requested = false;
			const route_context: Omit<RouteContext, 'db'> = {
				auth: c.var.request_context ?? null,
				credential: c.get(RESOLVED_AUTH_KEY) ?? null,
				client_ip: get_client_ip(c),
				connection_ip: c.get(CONNECTION_IP_KEY) ?? null,
				signal: c.req.raw.signal,
				input: has_input ? c.var.validated_input : null,
				params: spec.params ? c.var.validated_params : undefined,
				query: spec.query ? c.var.validated_query : undefined,
				has_test_context_preset: has_test_context_preset(c),
				request: c.req.raw,
				query_pairs: read_request_query_pairs(c),
				read_json_body: () => read_json_body(c.req),
				header_lines: (name) => get_header_lines(c, name),
				close_connection: () => {
					close_requested = true;
				},
				pending_effects: c.var.pending_effects,
				post_commit_effects: c.var.post_commit_effects,
				before_commit:
					before_commit && !use_transaction && spec.method !== 'GET' && !has_test_context_preset(c)
						? (tx_db) => reconfirm(tx_db)
						: null,
				open_sse: <T>(sse_options?: RouteOpenSseOptions): SseStream<T> => {
					if (!open_sse) {
						throw new Error(
							`${label}: the route opened an SSE stream, and \`apply_route_specs\` was given no \`open_sse\``
						);
					}
					const { log: stream_log = log, ...rest } = sse_options ?? {};
					const { stream, body } = open_sse<T>(c, stream_log, rest);
					opened_sse.set(stream, body);
					return stream;
				}
			};
			// the guards' pre-commit check on a transaction about to commit — the
			// route's, or one the handler opened; its refusal is recorded where the
			// dispatch's throw is caught, below
			const reconfirm = async (tx_db: Db): Promise<void> => {
				await before_commit?.(tx_db, route_context.auth);
			};
			// the handler, then the prepare, on the route's `db` — the transaction's
			// when it runs in one
			const run = async (route_db: Db): Promise<PreparedRouteResponse> => {
				returned = await inner({ ...route_context, db: route_db });
				const prepared = prepare_route_response(returned, {
					label,
					opened_sse,
					response_header_names,
					close_requested
				});
				if (use_transaction && returned?.ok === false) {
					// eslint-disable-next-line @typescript-eslint/only-throw-error
					throw new RouteFailRollback(prepared);
				}
				// a `GET` writes nothing, and a test preset's grants have no rows behind
				// them, so neither is reconfirmed
				if (
					before_commit &&
					use_transaction &&
					spec.method !== 'GET' &&
					!route_context.has_test_context_preset
				) {
					await reconfirm(route_db);
				}
				return prepared;
			};
			try {
				let prepared: PreparedRouteResponse;
				try {
					prepared = await dispatch_with_post_commit_rollback(
						c.var.post_commit_effects,
						async () => (use_transaction ? db.transaction(run) : run(db)),
						{ log, label }
					);
				} catch (error) {
					if (!(error instanceof RouteFailRollback)) {
						// a role snapshot refusal — the reconfirm's, or a handler's per-site
						// re-read (`role_revoked_refusal`) — recorded on the pool, the one
						// row it leaves: its success rows rolled back with its writes
						const refusal = read_role_snapshot_refusal(error);
						if (refusal) {
							record_role_snapshot_refusal?.(
								{
									db,
									pending_effects: route_context.pending_effects,
									post_commit_effects: route_context.post_commit_effects
								},
								refusal,
								{ surface: 'route', name: `${spec.method} ${spec.path}` },
								route_context.client_ip
							);
						}
						throw error;
					}
					prepared = error.prepared;
				}
				if (close_requested) c.header('Connection', 'close');
				// after the commit: a failure here answers the error catch's 500 for
				// work that committed, so the error names that
				let response: Response;
				try {
					response = emit_route_response(c, prepared);
				} catch (error) {
					throw new Error(
						`${label}: the response could not be built after the route committed: ${error instanceof Error ? error.message : String(error)}`,
						{ cause: error }
					);
				}
				if (prepared.kind === 'sse' || prepared.body instanceof ReadableStream) {
					answered_body = prepared.body as ReadableStream<Uint8Array>;
				}
				return response;
			} catch (error) {
				// the error catch answers through the context, so it carries the close
				if (close_requested) c.header('Connection', 'close');
				throw error;
			} finally {
				// a body no response took has no reader: an SSE stream opened and not
				// answered with is closed, and a raw stream body refused or rolled
				// back is cancelled, so its source (a file handle, a child process)
				// is released
				for (const [stream, body] of opened_sse) {
					if (body !== answered_body) {
						stream.close();
						cancel_unread(body);
					}
				}
				const raw_body = raw_stream_body(returned);
				if (raw_body && raw_body !== answered_body) cancel_unread(raw_body);
			}
		};
		// error catch layer — a thrown error becomes its REST body here
		handler = wrap_error_catch(handler, log);
		// output validation of a 2xx body
		handler = wrap_output_validation(handler, spec.output, log);
		// the response set on the context, its headers kept
		handler = wrap_context_response(handler);
		app.on(
			spec.method,
			[spec.path],
			bind_inbound_budget,
			...response_headers_entry,
			...content_type_check,
			...params_validation,
			...query_validation,
			...pre_authorization_guards,
			...authorization,
			...post_authorization_guards,
			...input_validation,
			handler
		);
	}
};

/**
 * Thrown out of a transactional route's transaction to roll it back on a
 * `route_fail`, carrying the failure's prepared response to answer with.
 */
class RouteFailRollback {
	readonly prepared: PreparedRouteResponse;
	constructor(prepared: PreparedRouteResponse) {
		this.prepared = prepared;
	}
}

/** The stream body of a raw result, or `null` for any other result. */
const raw_stream_body = (result: unknown): ReadableStream | null => {
	if (typeof result !== 'object' || result === null) return null;
	const { ok, body } = result as { ok?: unknown; body?: unknown };
	return ok === 'raw' && body instanceof ReadableStream ? body : null;
};

/** Cancel a body nothing reads. A locked one is its reader's to end. */
const cancel_unread = (body: ReadableStream): void => {
	if (body.locked) return;
	body.cancel().catch(() => {});
};

export interface ApplyRouteSpecsOptions {
	/**
	 * Writes the `role_snapshot_refused` audit row when a route throws a role snapshot
	 * refusal, from `AuthGuards.before_commit` or from its handler (`role_revoked_refusal`).
	 * `create_role_snapshot_refusal_recorder` makes the standard one. `null` records nothing.
	 */
	record_role_snapshot_refusal: RoleSnapshotRefusalRecorder | null;
	/**
	 * The authorization phase. Without it nothing here sets the request context, so a route
	 * that requires an account or an actor fails unless a harness set one.
	 */
	authorize?: AuthorizationHandler;
	/**
	 * What `RouteContext.open_sse` opens a stream with — `create_sse_stream`
	 * (`realtime/sse.ts`). Without it a route opening a stream throws.
	 */
	open_sse?: RouteSseOpener;
	/**
	 * The server's in-flight budget on inbound JSON (`http/inbound_budget.ts`). Each JSON
	 * text the spine reads off a request, its body or the `?params=` of a `GET /rpc`, is
	 * charged to it before the parse, a body as it arrives, and credited once the response
	 * is produced.
	 *
	 * One per server, since each further one adds to the process's cap. `create_app_server`
	 * passes `AppServerContext.inbound_budget`, and a hand mount beside it passes the same one.
	 */
	inbound_budget: InboundBytesBudget;
}

/**
 * Throws unless every schema slot holds a schema and every `errors` entry has one. `params`
 * and `query` may be absent.
 */
const assert_schema_slots = (spec: RouteSpec, route_key: string): void => {
	const label = `Route "${route_key}"`;
	if (spec.params !== undefined) assert_validation_schema(spec.params, `${label}: params`);
	if (spec.query !== undefined) assert_validation_schema(spec.query, `${label}: query`);
	assert_validation_schema(spec.input, `${label}: input`);
	assert_validation_schema(spec.output, `${label}: output`);
	if (spec.errors !== undefined) {
		if (!Array.isArray(spec.errors)) {
			throw new Error(`${label}: errors is not a list of error definitions (\`rest_error\`)`);
		}
		for (const [i, def] of spec.errors.entries()) {
			if (!is_schema((def as Partial<RestErrorDef> | null)?.schema)) {
				throw new Error(`${label}: errors[${i}] is not an error definition (\`rest_error\`)`);
			}
		}
	}
};

/**
 * Throws when a `GET` declares an input: nothing would validate it, while the handler's
 * `input` and the surface would describe a value that never arrives.
 */
const assert_get_has_no_input = (spec: RouteSpec, route_key: string): void => {
	if (spec.method !== 'GET' || is_null_schema(spec.input)) return;
	throw new Error(
		`Route "${route_key}": input is not \`literal(null)\` — a GET carries no body; declare its fields on \`query\``
	);
};

/**
 * Throws when a method other than `GET` has an account and actor both `'optional'`, since
 * an anonymous caller would reach the write. The twin of `compile_action_registry`'s check
 * on an action with `side_effects: true`.
 */
const assert_identity_optional_is_read = (spec: RouteSpec, route_key: string): void => {
	if (spec.method === 'GET' || spec.auth.account !== 'optional' || spec.auth.actor !== 'optional') {
		return;
	}
	throw new Error(
		`Route "${route_key}" pairs an identity-optional auth (auth.account: 'optional', auth.actor: 'optional') with a ${spec.method} — an identity-optional route must be a GET, or an anonymous caller would reach the write. Require the account, or resolve no actor (auth.actor: 'none') for a deliberate anonymous write.`
	);
};

/**
 * Throws unless a `params` or `query` is an object schema under any wrappers
 * (`get_schema_entries`).
 */
const assert_object_slot = (
	schema: AnySchema | undefined,
	slot: 'params' | 'query',
	route_key: string
): void => {
	if (schema === undefined || get_schema_entries(schema)) return;
	throw new Error(
		`Route "${route_key}": ${slot} is a @fuzdev/fuz_schema '${schema.kind}' schema, not an object schema`
	);
};

/**
 * Prepend a prefix to every spec's path, in new specs. A path of `/` becomes the prefix
 * alone.
 *
 * @param prefix - such as `/api/account`, with no trailing slash
 */
export const prefix_route_specs = (prefix: string, specs: Array<RouteSpec>): Array<RouteSpec> => {
	return specs.map((spec) => ({
		...spec,
		path: spec.path === '/' ? prefix : `${prefix}${spec.path}`
	}));
};
