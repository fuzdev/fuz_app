/**
 * The context passed to a server's route, RPC and WebSocket endpoint factories.
 *
 * It is apart from `server/app_server.ts`, which loads `hono`, so that code that shares
 * those factories without running the TS server can import the type with no `hono`
 * installed. Keep this module's imports type-only.
 *
 * @module
 */

import type { AppDeps } from '../auth/deps.ts';
import type { AppBackend } from './app_backend.ts';
import type { BootstrapStatus } from '../auth/bootstrap_routes.ts';
import type { RateLimiter } from '../rate_limiter.ts';
import type { AuditLogSse } from '../realtime/audit_log_sse.ts';
import type { InboundBytesBudget } from '../http/inbound_budget.ts';

/**
 * What `create_app_server` passes to the `create_route_specs`, `rpc_endpoints` and
 * `ws_endpoints` factories.
 *
 * Each limiter is what the server resolved from the `AppServerOptions` field of the
 * same name: the instance passed, a default one, or `null` when disabled. The RPC and
 * WebSocket endpoints and the bootstrap route already have theirs. The login, password
 * and signup limiters apply only to routes that `create_route_specs` hands them to.
 */
export interface AppServerContext {
	deps: AppDeps;
	backend: AppBackend;
	bootstrap_status: BootstrapStatus;
	session_cookie_name: string;
	login_ip_rate_limiter: RateLimiter | null;
	signup_ip_rate_limiter: RateLimiter | null;
	bootstrap_ip_rate_limiter: RateLimiter | null;
	login_account_rate_limiter: RateLimiter | null;
	login_success_rate_limiter: RateLimiter | null;
	signup_account_rate_limiter: RateLimiter | null;
	action_ip_rate_limiter: RateLimiter | null;
	action_account_rate_limiter: RateLimiter | null;
	action_mutation_rate_limiter: RateLimiter | null;
	/**
	 * The budgets resolved from `AppServerOptions.action_method_rate_limits`, by method.
	 * Under `rate_limiters: 'disabled_for_testing'` it holds only those given as
	 * instances.
	 */
	action_method_rate_limiters: ReadonlyMap<string, RateLimiter>;
	/**
	 * The audit log's SSE stream, `null` unless `AppServerOptions.audit_log_sse` is set.
	 * `require_audit_sse` narrows it.
	 */
	audit_sse: AuditLogSse | null;
	/**
	 * The server's in-flight budget on inbound JSON (`http/inbound_budget.ts`), shared by
	 * every route and WebSocket endpoint it mounts. A route that reads its body with
	 * `RouteContext.read_json_body` is already charged to it.
	 */
	inbound_budget: InboundBytesBudget;
}
