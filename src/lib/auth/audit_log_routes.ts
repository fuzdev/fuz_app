/**
 * The optional audit log SSE stream route, `GET /audit/stream`.
 *
 * It is REST because a stream is no action kind. The audit log's list and
 * history reads and the admin session listing are RPC actions
 * (`auth/admin_actions.ts`). The stream's events are declared as
 * `audit_log_event_specs`, one `EventSpec` per builtin audit event type, in
 * `realtime/audit_log_sse.ts`.
 *
 * @module
 */

import type { Logger } from '@fuzdev/fuz_util/log.ts';
import { UnreachableError } from '@fuzdev/fuz_util/error.ts';

import { attach_route_handler, type RouteSpec } from '../http/route_spec.ts';
import { route_fail, route_sse } from '../http/route_result.ts';
import {
	REST_AUTHENTICATION_REQUIRED,
	REST_INSUFFICIENT_PERMISSIONS
} from '../http/error_schemas.ts';
import {
	create_audit_log_route_shape,
	DEFAULT_AUDIT_STREAM_ROLE
} from './audit_log_route_schema.ts';
import type { SseNotification } from '../realtime/sse.ts';
import { validate_sse_keep_alive_ms } from '../realtime/sse_constants.ts';
import type { SseRegistry } from '../realtime/sse_registry.ts';
import {
	recheck_admission,
	resolved_auth_api_token_id,
	resolved_auth_session_hash
} from './resolved_auth.ts';
import { schedule_credential_deadline } from './credential_deadline.ts';
import { AUDIT_LOG_CHANNEL } from '../realtime/audit_log_sse.ts';

export interface AuditLogRouteOptions {
	/**
	 * The role required to open the stream. Revoking it closes the account's open ones.
	 *
	 * @default DEFAULT_AUDIT_STREAM_ROLE
	 */
	required_role?: string;
	/**
	 * When provided, includes an SSE route at `/audit/stream` for realtime audit
	 * events. The route registers each stream on `registry` under the
	 * subscriber's session hash (`scope`) and account id (`groups`, with the
	 * API token id beside it for a bearer) and `required_role` — what a
	 * revocation's close matches on. An
	 * `AuditLogSse` (`create_audit_log_sse`, or `AppServerContext.audit_sse`)
	 * satisfies it.
	 */
	stream?: {
		registry: SseRegistry<SseNotification>;
		log: Logger;
		/**
		 * Each stream's keep-alive interval (`SseStreamOptions.keep_alive_ms`)
		 * — a test server shortens it. Validated here, at route creation.
		 *
		 * @default SSE_KEEP_ALIVE_INTERVAL_MS
		 */
		keep_alive_ms?: number | null;
	};
}

/**
 * The audit-log SSE route spec, alone in its array, which is empty when
 * `options.stream` is not set.
 *
 * ## Admission
 *
 * A stream is authorized once, so a revocation that lands while the request is
 * in flight must not leave one open. The handler registers the stream
 * **pending** (`SseRegistry.subscribe_pending`), re-reads the credential, the
 * acting actor, and its role grants (`recheck_admission`), and then admits it
 * (`SseRegistry.admit`). `docs/security.md` §Connection Admission has the
 * reasoning. What the handler answers when it doesn't admit:
 *
 * - `401 authentication_required`: the credential is dead, or the acting actor
 *   deleted.
 * - `403 insufficient_permissions`: the role is lost.
 * - `500` or `503`: the re-read failed, and the server isn't shutting down.
 * - `200` with the connect comment alone as its body: no re-read refused it,
 *   but a revocation's close or the shutdown had ended the registration. An
 *   `EventSource` sees a stream closed as it opened, and reconnects.
 *
 * Twin of the Rust spine's `audit_stream_router`.
 *
 * ## Credential deadline
 *
 * An admitted stream is closed when its credential expires
 * (`ResolvedAuth.credential_deadline`), which no audit row announces. The body
 * ends with no final frame, and the client's reconnect meets the gates.
 */
export const create_audit_log_route_specs = (options?: AuditLogRouteOptions): Array<RouteSpec> => {
	if (!options?.stream) return [];

	const { registry, log, keep_alive_ms } = options.stream;
	validate_sse_keep_alive_ms(keep_alive_ms);
	const required_role = options.required_role ?? DEFAULT_AUDIT_STREAM_ROLE;
	return [
		attach_route_handler(create_audit_log_route_shape(required_role), async (route) => {
			// Rule 3 is declared on the route shape's `auth.required_scope`,
			// so a narrowed token is refused ahead of the role gate rather
			// than here.
			const ctx = route.auth;
			// scope = session hash (capped → tabs-per-session limit and
			// session-specific `session_revoke` close). groups = [account_id]
			// (uncapped → coarse close on role_grant_revoke / session_revoke_all
			// / password_change / account delete). The route shape admits
			// sessions only, so `api_token_id` is null here; it is registered
			// when present so that a consumer widening the credential gate
			// still has a revoked token's stream closed by `token_revoke`.
			// Both come off the resolved credential, which carries each only
			// for its own credential type.
			const resolved = route.credential;
			const session_hash = resolved_auth_session_hash(resolved);
			const api_token_id = resolved_auth_api_token_id(resolved);

			// Register pending first: from here every revocation finds the
			// stream (TSDoc, "Admission").
			const pending = registry.subscribe_pending({
				channels: [AUDIT_LOG_CHANNEL],
				scope: session_hash ?? undefined,
				groups: api_token_id === null ? [ctx.account.id] : [ctx.account.id, api_token_id],
				required_roles: [required_role]
			});
			// The pending registration is released on every path that does not
			// admit it — a refusal, a failed re-read, a throw while building the
			// response — so none of them can leak an entry nothing delivers to.
			let admitted = false;
			try {
				// Re-read what the gates read, now that the stream is registered:
				// a revocation that closed before the registration is committed,
				// so these see it. A throw here fails closed — no stream opens
				// unchecked. Skipped under the test-preset escape hatch, whose
				// pre-baked context has no rows behind it to re-read, and for a
				// registration born closed by the shutdown, which admission
				// refuses whatever they answer.
				if (!route.has_test_context_preset && !registry.closing) {
					const reread = async () => {
						// Global grants only, like the `require_role` gate that ran in
						// the pipeline — a scoped grant must not open the instance-wide
						// stream.
						const recheck =
							resolved === null
								? 'credential_revoked'
								: await recheck_admission(route, {
										resolved,
										request_context: ctx,
										required_roles: [required_role]
									});
						switch (recheck) {
							case 'admitted':
								return null;
							case 'credential_revoked':
								log.info('audit stream: credential revoked during the request', ctx.account.id);
								return route_fail(REST_AUTHENTICATION_REQUIRED);
							case 'actor_inactive':
								log.info('audit stream: acting actor deleted during the request', ctx.account.id);
								return route_fail(REST_AUTHENTICATION_REQUIRED);
							case 'role_revoked':
								log.info('audit stream: role revoked during the request', ctx.account.id);
								return route_fail(REST_INSUFFICIENT_PERMISSIONS, {
									required_roles: [required_role]
								});
							default:
								throw new UnreachableError(recheck);
						}
					};
					const refusal = await reread().catch((error: unknown) => {
						// a shutdown that gave up on this request at its drain bound may
						// have closed the database under the re-read: the answer is the
						// shutdown's — admission
						// below refuses, since a closing registry admits nothing —
						// not a failure
						if (registry.closing) {
							log.info('audit stream: re-read ended by the shutdown', ctx.account.id, error);
							return null;
						}
						throw error;
					});
					if (refusal) return refusal;
				}

				// Admit — the cap's eviction happens here, after every gate. A
				// registration a revocation or the shutdown closed while it was
				// pending, or one born closed, is not admitted: the stream is
				// closed at once, so the body is the
				// connect comment and nothing else, and the client reconnects
				// into the gates. The close listener goes on first: a client that
				// left during the re-reads gets a stream that is already closed,
				// whose listener runs at once and removes the registration, so
				// `admit` refuses it rather than evicting a live stream for it.
				const stream = route.open_sse<SseNotification>({
					account_id: ctx.account.id,
					keep_alive_ms,
					log
				});
				stream.on_close(pending.unsubscribe);
				admitted = registry.admit(pending, stream);
				if (!admitted) {
					log.info('audit stream: closed before admission', ctx.account.id);
					stream.close();
				} else {
					// The stream ends when the credential it opened on expires —
					// closed as a revocation closes it (TSDoc, "Credential
					// deadline").
					stream.on_close(
						schedule_credential_deadline(resolved?.credential_deadline ?? null, () => {
							log.info('audit stream: credential expired', ctx.account.id);
							stream.close();
						})
					);
				}
				return route_sse(stream);
			} finally {
				if (!admitted) pending.unsubscribe();
			}
		})
	];
};
