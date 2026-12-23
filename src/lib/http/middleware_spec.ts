/**
 * Middleware spec type — named middleware layer definition.
 *
 * Separated from `http/route_spec.ts` so middleware modules can import this
 * type without creating an upward dependency on routes.
 *
 * @module
 */

import type { MiddlewareHandler } from 'hono';

import type { RestErrorDef } from './error_schemas.ts';

/**
 * Paths a middleware layer explicitly does not run on, and why — the named
 * exception to a layer that covers every path by default (the origin check).
 */
export interface MiddlewareCarveOut {
	/**
	 * `*`, an exact path, or a `/prefix/*`, which matches `/prefix` too
	 * (`middleware_applies`). Any other pattern matches only as literal text, so
	 * `/x/:id` carves nothing out for `/x/1`.
	 */
	readonly path: string;
	/** Why these paths are safe without the layer — required, so a carve-out is an argument, not an omission. */
	readonly reason: string;
}

/** A named middleware layer. */
export interface MiddlewareSpec {
	name: string;
	/**
	 * The Hono path the layer is mounted on. Use `*`, an exact path, or a
	 * `/prefix/*`: the route error maps read any other pattern as literal text
	 * (`middleware_applies`), so they could miss the layer.
	 */
	path: string;
	handler: MiddlewareHandler;
	/**
	 * The error definitions this layer can answer with. Each joins the error map
	 * (`resolve_route_error_map`) of every route the layer runs on, beside the
	 * route's own, replacing none of them. An empty list says the layer answers
	 * with no error of its own.
	 */
	errors?: ReadonlyArray<RestErrorDef>;
	/**
	 * Paths under `path` the layer does not run on. The handler enforces them
	 * itself (Hono mounts by `path` alone); the field is what keeps the
	 * generated surface from claiming the layer's errors on those routes.
	 */
	carve_outs?: ReadonlyArray<MiddlewareCarveOut>;
}
