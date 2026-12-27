/**
 * The types an action and its handler are written against: `Action`, `RpcAction`, the
 * handler context `ActionContext`, and `rpc_action`, which pairs a spec with a handler.
 *
 * Everything here but `rpc_action` is a type, so a module the frontend loads, such as
 * `actions/heartbeat.ts`, can import it without pulling in the dispatchers.
 *
 * @module
 */

import type { Logger } from '@fuzdev/fuz_util/log.ts';
import type { Infer } from '@fuzdev/fuz_schema/schema.ts';

import type { ActionSpecUnion, RequestResponseActionSpec } from './action_spec.ts';
import type { Uuid } from '../primitive_schemas.ts';
import type {
	RequestActorContext,
	RequestContext,
	RequestContextForAuth
} from '../auth/request_context.ts';
import type { BuiltinCredentialType } from '../auth/credential_type_schema.ts';
import type { Db } from '../db/db.ts';
import type { JsonrpcRequestId } from '../http/jsonrpc.ts';
import type { RequestClient } from './peer_request.ts';
import type { NotificationSender } from './notification_sender.ts';

/**
 * An action spec with an optional handler, the unit `register_action_ws` takes.
 *
 * Only a `request_response` with a handler is dispatched. Any other entry is registered
 * and not served: a request that names it answers `method_not_found`, and an inbound
 * notification is dropped. `cancel` is the exception, which the WebSocket dispatcher acts
 * on itself.
 */
export interface Action<TSpec extends ActionSpecUnion = ActionSpecUnion> {
	spec: TSpec;
	handler?: ActionHandler;
}

/**
 * What an action's handler gets beside its input, the same over HTTP RPC and WebSocket.
 * `perform_action` builds one for each call.
 *
 * It carries no domain deps: an action factory closes over those
 * (`auth/standard_rpc_actions.ts`).
 */
export interface ActionContext {
	/**
	 * The caller's account and acting actor. `null` on a public action, even for a caller
	 * with a credential, and for an anonymous caller where `auth.account` is `'optional'`.
	 * `rpc_action` narrows it by the spec.
	 */
	auth: RequestContext | null;
	request_id: JsonrpcRequestId;
	/**
	 * The id of the WebSocket connection the call came on, the same for every call on it,
	 * to key per-connection state by. `undefined` on HTTP RPC.
	 */
	connection_id?: Uuid;
	/**
	 * Initiate a JSON-RPC request to the originating client and await its typed
	 * reply — the server→client direction of ActionPeer. Present only on the
	 * WebSocket transport (it targets the originating socket); `undefined` on
	 * HTTP RPC, where there is no return socket, and for a `side_effects: true`
	 * action, whose transaction would stay open while the client is silent.
	 * Handlers that depend on it must handle its absence — e.g. `peer/ping`
	 * surfaces `peer_no_transport`.
	 */
	request_client?: RequestClient;
	/**
	 * The call's transaction when `spec.side_effects` is `true`, which a throw rolls back.
	 * Otherwise the pool.
	 */
	db: Db;
	/**
	 * Writes already in flight outside the call's transaction, which survive its
	 * rollback. Push the promise of one so that shutdown waits for it
	 * (`http/pending_effects.ts`).
	 */
	pending_effects: Array<Promise<void>>;
	/**
	 * Work to run after the call's transaction commits. Queue it with
	 * `emit_after_commit`, or `emit_revocation` for a revocation, not by pushing here.
	 */
	post_commit_effects: Array<() => void | Promise<void>>;
	/**
	 * The client IP the trusted-proxy middleware resolved, or `'unknown'` when it isn't
	 * mounted or couldn't. On a WebSocket it is the IP read at the upgrade. Pass it to
	 * `deps.audit.emit` as `ip`.
	 */
	client_ip: string;
	/**
	 * The type of the credential the request authenticated with, or `null` for an
	 * anonymous request. Set on a public action too, where `auth` is `null`.
	 */
	credential_type: BuiltinCredentialType | null;
	/**
	 * Blake3 hash of the session token the request authenticated with — the
	 * `auth_session.id` of the caller's own session — or `null` for any other
	 * credential and for anonymous requests.
	 */
	session_hash: string | null;
	log: Logger;
	/**
	 * Send a request-scoped JSON-RPC notification to the originator.
	 *
	 * On a WebSocket it goes to the originating connection only. On HTTP RPC it is
	 * dropped, with a warning under DEV. It never throws: an error in sending is logged,
	 * and nothing is sent once the connection has closed. The spec's `streams` names the
	 * method a handler sends this way.
	 */
	notify: (method: string, params: unknown) => void;
	/**
	 * Sends a notification to every live WebSocket connection of the account it is given,
	 * from a handler on either transport, where `notify` reaches only the originating
	 * connection. With no WebSocket endpoint mounted it reaches no one.
	 *
	 * Queue a send after the commit (`emit_after_commit`, or `queue_offer_notification`
	 * for the role-grant notifications), never inline.
	 */
	notification_sender: NotificationSender;
	/**
	 * AbortSignal that fires when the originating request is cancelled
	 * (client disconnect on HTTP, socket close or per-request cancel
	 * notification on WebSocket). Streaming handlers should check this
	 * for early termination.
	 */
	signal: AbortSignal;
}

/**
 * An action's handler: validated input in, output or a promise of it out. To refuse a
 * call, throw a `jsonrpc_errors` error.
 */
export type ActionHandler<TInput = any, TOutput = any> = (
	input: TInput,
	ctx: ActionContext
) => TOutput | Promise<TOutput>;

/**
 * `ActionContext` with a non-null `auth`, for an action with `auth.account: 'required'`
 * whose actor isn't required. `auth.actor` is always `null` when the spec's actor is
 * `'none'`, and may be when it is `'optional'`.
 */
export interface ActionAuthContext extends Omit<ActionContext, 'auth'> {
	auth: RequestContext;
}

/** The handler of an action that requires an account but not an actor (`ActionAuthContext`). */
export type AuthActionHandler<TInput = any, TOutput = any> = (
	input: TInput,
	ctx: ActionAuthContext
) => TOutput | Promise<TOutput>;

/** `ActionContext` with a non-null `auth.actor`, for an action with `auth.actor: 'required'`. */
export interface ActionActorContext extends Omit<ActionContext, 'auth'> {
	auth: RequestActorContext;
}

/** The handler of an action that requires an actor (`ActionActorContext`). */
export type ActorActionHandler<TInput = any, TOutput = any> = (
	input: TInput,
	ctx: ActionActorContext
) => TOutput | Promise<TOutput>;

/**
 * An action the dispatchers can run: a `request_response` spec and its handler. Build one
 * with `rpc_action`, which checks the handler against the spec. An object literal skips
 * that check, and its handler gets the widest `ctx.auth`.
 */
export interface RpcAction {
	spec: RequestResponseActionSpec;
	handler: ActionHandler;
}

/**
 * The handler for a narrowed `auth` (`RequestContextForAuth`):
 * `ActorActionHandler` for an acting actor, `AuthActionHandler` for an
 * account, `ActionHandler` otherwise.
 */
type HandlerForAuth<TAuth extends RequestContext | null, TInput, TOutput> = [TAuth] extends [
	RequestActorContext
]
	? ActorActionHandler<TInput, TOutput>
	: [TAuth] extends [RequestContext]
		? AuthActionHandler<TInput, TOutput>
		: ActionHandler<TInput, TOutput>;

/**
 * The handler `rpc_action` takes for a spec, with the narrowest `ctx.auth` its `auth`
 * guarantees (`RequestContextForAuth`, which REST route handlers share):
 *
 * - `actor: 'required'` → `ActorActionHandler`, with a non-null `ctx.auth.actor`
 * - `account: 'required'` with any other `actor` → `AuthActionHandler`, with a non-null
 *   `ctx.auth`
 * - anything else, a spec whose literals were widened included → `ActionHandler`
 */
export type HandlerForSpec<TSpec extends RequestResponseActionSpec> = HandlerForAuth<
	RequestContextForAuth<TSpec['auth']>,
	Infer<TSpec['input']>,
	Infer<TSpec['output']>
>;

/**
 * Pairs a spec with a handler, checking the handler's input and output types against the
 * spec's schemas and narrowing `ctx.auth` by its `auth` (`HandlerForSpec`).
 *
 * Declare the spec with `satisfies RequestResponseActionSpec`. One annotated
 * `: RequestResponseActionSpec` loses its literals, so its handler gets the widest
 * `ctx.auth` and unchecked input and output.
 *
 * @example
 * ```ts
 * // `auth: {account: 'required', actor: 'none'}`, so `ctx.auth` isn't null
 * rpc_action(account_verify_action_spec, async (_input, ctx) => {
 *   const account = await query_account_summary(ctx, ctx.auth.account.id);
 *   if (!account) {
 *     const refusal = unauthenticated_error();
 *     throw new ThrownJsonrpcError(refusal.code, refusal.message, refusal.data);
 *   }
 *   return account;
 * });
 * ```
 */
export const rpc_action = <TSpec extends RequestResponseActionSpec>(
	spec: TSpec,
	handler: HandlerForSpec<TSpec>
): RpcAction => ({
	spec,
	handler: handler as ActionHandler
});
