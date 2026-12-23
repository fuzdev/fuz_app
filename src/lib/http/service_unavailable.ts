/**
 * Two kinds of caught error that mean the server can't serve a request for now: the
 * database is unavailable (`is_db_unavailable_error`), or a capability is at capacity
 * (`ServiceUnavailableError`).
 *
 * Thrown in a REST route or in middleware, either is answered with the flat 503
 * `{"error": "service_unavailable"}` and no `message`, as the Rust spine's
 * `fuz_http::db_unavailable_response` answers. Thrown in an action, it is the
 * JSON-RPC `service_unavailable` error, which has a `message`
 * (`to_thrown_jsonrpc_error`).
 *
 * @module
 */

import type { Logger } from '@fuzdev/fuz_util/log.ts';

import { is_db_unavailable_error } from '../db/pg_error.ts';

/**
 * The brand recognizing a `ServiceUnavailableError`, realm-global so a second
 * resolved copy of fuz_app in one process is recognized too (as
 * `ThrownJsonrpcError`'s is).
 */
const SERVICE_UNAVAILABLE_BRAND: unique symbol = Symbol.for(
	'@fuzdev/fuz_app/ServiceUnavailableError'
);

/**
 * Thrown by a capability that refuses work because it is at capacity, such as the
 * Argon2 gate (`auth/password_argon2.ts`). The refused work never ran, though the
 * request may have done other work before it.
 *
 * Keep internals out of the `message`: an action's caller receives it.
 */
export class ServiceUnavailableError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'ServiceUnavailableError';
	}
}
Object.defineProperty(ServiceUnavailableError.prototype, SERVICE_UNAVAILABLE_BRAND, {
	value: true
});

/**
 * Whether a caught error is one of two kinds: the database is unavailable
 * (`is_db_unavailable_error`), or a capability is at capacity
 * (`ServiceUnavailableError`).
 */
export const is_service_unavailable_error = (error: unknown): boolean =>
	is_db_unavailable_error(error) ||
	(error instanceof Error &&
		(error as { [SERVICE_UNAVAILABLE_BRAND]?: unknown })[SERVICE_UNAVAILABLE_BRAND] === true);

/**
 * Log a 503's cause as each kind deserves: the database unavailable is an
 * error (an operator needs it), a capability at capacity a warning (load, no
 * fault).
 *
 * @param error - the caught error, one `is_service_unavailable_error` accepts
 * @param context - the line's lead; defaults to `database unavailable:` or `service unavailable:` by kind
 */
export const log_service_unavailable = (
	log: Pick<Logger, 'error' | 'warn'>,
	error: unknown,
	context?: string
): void => {
	if (is_db_unavailable_error(error)) log.error(context ?? 'database unavailable:', error);
	else log.warn(context ?? 'service unavailable:', error);
};
