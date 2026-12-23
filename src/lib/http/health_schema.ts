/**
 * The liveness route's path and response shape — browser-safe, so the server
 * route spec (`http/common_routes.ts`) and the client probe
 * (`ui/backend_probe.svelte.ts`) share one definition.
 *
 * @module
 */

import { literal, object, type Infer } from '@fuzdev/fuz_schema/schema.ts';

/** The path of the public liveness route, which a server opts into (`create_health_route_spec`). */
export const HEALTH_PATH = '/health';

export const HealthResponse = object({ status: literal('ok') });
export type HealthResponse = Infer<typeof HealthResponse>;
