import type { MiddlewareSpec } from './middleware_spec.ts';
import { REST_INVALID_CONTENT_LENGTH, REST_PAYLOAD_TOO_LARGE } from './error_schemas.ts';

/**
 * The body limit's middleware spec minus its handler, for a surface builder that
 * never mounts the limit and shouldn't import `hono/body-limit`. A live app mounts
 * `create_body_limit_middleware_spec` (`http/body_limit.ts`), which adds one.
 */
export const body_limit_middleware_shape = {
	name: 'body_limit',
	path: '*',
	errors: [REST_PAYLOAD_TOO_LARGE, REST_INVALID_CONTENT_LENGTH]
} as const satisfies Omit<MiddlewareSpec, 'handler'>;
