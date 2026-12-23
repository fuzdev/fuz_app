/**
 * The audit log's SSE stream: its registry, its broadcaster, and the adapter that lets
 * a revocation close its streams.
 *
 * Once a stream is admitted, nothing re-reads its credential or its role, so a
 * revocation has to close it. `create_sse_connection_closer` adapts an `SseRegistry`
 * to `ConnectionCloser`, and one added to the backend's `deps.connection_closer` gets the
 * closes that revocations in this process make (`actions/connection_closer.ts`). A
 * credential that expires is revoked by nothing: the audit stream route closes its stream
 * at the credential's deadline (`auth/audit_log_routes.ts`).
 *
 * @module
 */

import type { Logger } from '@fuzdev/fuz_util/log.ts';
import { UnreachableError } from '@fuzdev/fuz_util/error.ts';

import {
	AUDIT_EVENT_TYPES,
	AuditLogEventJson,
	type AuditLogEvent
} from '../auth/audit_log_schema.ts';
import type { ConnectionCloser, RealtimeCloser } from '../actions/connection_closer.ts';
import { SseRegistry } from './sse_registry.ts';
import type { SseNotification, EventSpec } from './sse.ts';
import { validate_sse_keep_alive_ms } from './sse_constants.ts';

/** The SSE channel audit rows are broadcast on. */
export const AUDIT_LOG_CHANNEL = 'audit_log';

/**
 * Adapt an `SseRegistry` to `ConnectionCloser`, so a revocation reaches its streams.
 *
 * A `session`, `token` or `account` target closes the streams registered under its id,
 * as their `scope` or in their `groups`, pending registrations included. So a route
 * that admits bearer tokens has to register the API token id for a `token` target to
 * reach it. A `role` target closes the account's streams when its role is
 * `required_role`, and nothing otherwise.
 *
 * Twin of the Rust spine's `ConnectionCloser` impl on `SseRegistry`
 * (`fuz_realtime/src/sse.rs`), where each stream carries its own roles.
 *
 * @param required_role - the role every stream of `registry` was gated on, or `null`
 *   when they are not role-gated
 */
export const create_sse_connection_closer = <T>(
	registry: SseRegistry<T>,
	required_role: string | null
): ConnectionCloser => ({
	close_connections: (target) => {
		switch (target.kind) {
			case 'session':
				return registry.close_by_identity(target.session_hash);
			case 'token':
				return registry.close_by_identity(target.api_token_id);
			case 'account':
				return registry.close_by_identity(target.account_id);
			case 'role':
				return required_role !== null && target.role === required_role
					? registry.close_by_identity(target.account_id)
					: 0;
			default:
				throw new UnreachableError(target);
		}
	},
	close_all_connections: () => registry.close_all()
});

/** What `create_audit_log_sse` builds. Satisfies `AuditLogRouteOptions['stream']`. */
export interface AuditLogSse {
	/** The registry the audit stream route registers each stream on. */
	registry: SseRegistry<SseNotification>;
	log: Logger;
	/**
	 * Broadcasts an audit row to the open streams. It closes nothing, even on a
	 * revocation's row. `create_app_server`'s `audit_log_sse` option registers it on the
	 * audit emitter, and a hand wiring registers it itself.
	 */
	on_audit_event: (event: AuditLogEvent) => void;
	/**
	 * The role whose revocation closes the account's streams, for a caller that adapts
	 * `registry` with `create_sse_connection_closer`.
	 */
	required_role: string;
	/**
	 * Each stream's keep-alive interval (`SseStreamOptions.keep_alive_ms`), read by the
	 * audit stream route.
	 */
	keep_alive_ms?: number | null;
}

/**
 * The SSE event specs of the builtin audit event types, one each.
 *
 * `create_app_server` adds them to its surface when `audit_log_sse` is set. Pass them as
 * its `event_specs` only when wiring the stream by hand, or the surface lists each twice.
 */
export const audit_log_event_specs: Array<EventSpec> = AUDIT_EVENT_TYPES.map(
	(event_type): EventSpec => ({
		method: event_type,
		params: AuditLogEventJson,
		description: `Audit log: ${event_type.replaceAll('_', ' ')}`,
		channel: AUDIT_LOG_CHANNEL
	})
);

/**
 * The default cap on the audit log's open streams per session: ten tabs.
 *
 * An account's total is bounded only by its session cap times this one, so with
 * `max_sessions: null` it isn't bounded. A stream with no session hash, such as a bearer
 * token's on a route widened to admit one, isn't capped.
 */
export const AUDIT_LOG_SSE_MAX_PER_SCOPE = 10;

/**
 * Create the audit log stream's registry and its broadcaster, and add the registry to
 * `connection_closer`.
 *
 * With `create_app_server`, set its `audit_log_sse` option instead: it wires the closer
 * and the audit listeners, and exposes the result as `AppServerContext.audit_sse` for
 * `create_audit_log_route_specs`. A hand wiring also registers `on_audit_event` and a
 * `create_revocation_guard` on the audit emitter, as the example does.
 *
 * @throws Error when `max_per_scope` is neither `null` nor a positive integer, or
 *   `keep_alive_ms` is out of range (`validate_sse_keep_alive_ms`)
 *
 * @example
 * ```ts
 * const connection_closer = create_realtime_closer();
 * const audit_sse = create_audit_log_sse({log, connection_closer});
 *
 * // On CreateAppBackendOptions — the same closer, and the listeners inside
 * // the audit_factory body:
 * connection_closer,
 * audit_factory: ({db, log}) => {
 *   const guard = create_revocation_guard(connection_closer, log);
 *   return create_audit_emitter({
 *     db,
 *     log,
 *     on_audit_event: (event) => {
 *       audit_sse.on_audit_event(event);
 *       guard(event);
 *     },
 *   });
 * },
 *
 * // In create_route_specs:
 * create_audit_log_route_specs({stream: audit_sse});
 *
 * // In create_app_server options:
 * event_specs: audit_log_event_specs,
 * ```
 */
export const create_audit_log_sse = (options: {
	/**
	 * The role the stream's route is gated on. Revoking it closes the account's streams.
	 *
	 * Pass the route the same one, as `AuditLogRouteOptions.required_role`. It isn't read
	 * from here.
	 *
	 * @default 'admin'
	 */
	role?: string;
	log: Logger;
	/**
	 * The backend's `deps.connection_closer`. The new registry is added to it for good.
	 *
	 * With `null` no revocation closes these streams until the caller adds
	 * `create_sse_connection_closer(registry, required_role)` itself, which is how to keep
	 * the remover `add` returns.
	 */
	connection_closer: RealtimeCloser | null;
	/**
	 * The most open streams per session. Past it, the session's oldest is closed. `null`
	 * removes the cap.
	 *
	 * @default AUDIT_LOG_SSE_MAX_PER_SCOPE
	 */
	max_per_scope?: number | null;
	/**
	 * Each stream's keep-alive interval (`SseStreamOptions.keep_alive_ms`), in ms. `null`
	 * turns keep-alives off.
	 *
	 * @default SSE_KEEP_ALIVE_INTERVAL_MS
	 */
	keep_alive_ms?: number | null;
}): AuditLogSse => {
	validate_sse_keep_alive_ms(options.keep_alive_ms);
	const role = options.role ?? 'admin';
	const max_per_scope =
		options.max_per_scope === undefined ? AUDIT_LOG_SSE_MAX_PER_SCOPE : options.max_per_scope;
	const registry = new SseRegistry<SseNotification>({ max_per_scope, log: options.log });
	options.connection_closer?.add(create_sse_connection_closer(registry, role));

	return {
		log: options.log,
		required_role: role,
		keep_alive_ms: options.keep_alive_ms,
		on_audit_event: (event: AuditLogEvent): void => {
			registry.broadcast(AUDIT_LOG_CHANNEL, { method: event.event_type, params: event });
		},
		registry
	};
};
