/**
 * A shared resource out of capacity for now — what every surface answers with
 * the flat 503 `{"error": "service_unavailable"}`, no `message`, as it does a
 * database that can't serve the request.
 *
 * `ServiceUnavailableError` is what a capability throws when it refuses work
 * at admission (the Argon2 gate, `auth/password_argon2.ts`), and
 * `is_service_unavailable_error` is the one predicate the 503 sites read:
 * the route catch (`http/route_spec.ts`), the thrown → JSON-RPC conversion
 * (`http/jsonrpc_errors.ts`), and the app's `onError`
 * (`server/app_error_handler.ts`). The Rust spine answers the same body with
 * `fuz_http::db_unavailable_response`.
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
 * Thrown by a capability that refuses work because it is at capacity — no
 * fault, and nothing of the request was attempted. Answered with the flat 503;
 * a route's `finally` releases its rate-limit reservations unsettled, so the
 * refusal charges nothing.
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
 * Whether a caught error is a request the server can't serve for now, which
 * every surface answers with a 503: the database unavailable
 * (`is_db_unavailable_error`) or a capability at capacity
 * (`ServiceUnavailableError`).
 *
 * @param error - the caught error
 * @returns `true` when the request should answer 503
 */
export const is_service_unavailable_error = (error: unknown): boolean =>
	is_db_unavailable_error(error) ||
	(error instanceof Error &&
		(error as { [SERVICE_UNAVAILABLE_BRAND]?: unknown })[SERVICE_UNAVAILABLE_BRAND] === true);

/**
 * Log a 503's cause as each kind deserves: the database unavailable is an
 * error (an operator needs it), a capability at capacity a warning (load, no
 * fault) — the Rust spine's `password_work_busy_response` warns too.
 *
 * @param log - the logger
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
