/**
 * Closing live connections, WebSocket and SSE, when the credential or global role grant
 * behind them is revoked.
 *
 * **Why this exists.** A WebSocket's or an SSE stream's credential is checked as it opens
 * and not again, so revoking it does nothing to an open connection unless something closes
 * it. A role is similar: `perform_action` reloads the actor's grants for each WebSocket
 * request that needs an actor, but once a connection is open, fuz_app doesn't check its
 * role again for what it *receives*: broadcasts, notifications, and the audit stream's rows.
 *
 * Every revocation handler holds a `ConnectionCloser` for this. So does the auth cleanup,
 * which closes the connections of the expired sessions it deletes
 * (`AuthCleanupDeps.connection_closer`).
 *
 * ## Closing after commit
 *
 * A revocation must not close a connection until its transaction commits, so a revocation
 * that rolled back closes nothing. A handler inside a transaction queues the close
 * (`queue_connection_close`). One that opens its own around just its writes (`/login`,
 * `/password`) closes straight after that commit (`close_connections_after_commit`).
 *
 * When the commit step itself fails, the close runs anyway: the commit may have landed,
 * and a close for one that didn't only drops connections that can reconnect on a
 * credential still good.
 *
 * Two things rest on that order. A client told "revoked" rechecks its session
 * straight away, and before the commit the row it probes is still there. And
 * connection admission registers a connection and then re-reads its
 * credential (`revalidate_resolved_auth`): a close that missed the
 * registration must belong to a revocation the re-read can see, which holds
 * only if the close came after the commit.
 *
 * ## Two closes
 *
 * The handler's own close is the one that counts. An audit listener
 * (`create_revocation_guard`) repeats it when the revocation's audit row is announced,
 * which covers a revocation by code that holds no closer. Closing is idempotent.
 *
 * Both go through one closer over every transport, the `RealtimeCloser` on
 * `AppDeps.connection_closer`.
 *
 * Twin of the Rust spine's `fuz_auth/src/connection_closer.rs`,
 * `fuz_auth/src/revocation_guard.rs`, and `fuz_realtime/src/realtime_closer.rs`.
 *
 * @module
 */

import type { Uuid } from '../primitive_schemas.ts';
import { UnreachableError } from '@fuzdev/fuz_util/error.ts';
import type { Logger } from '@fuzdev/fuz_util/log.ts';

import { emit_revocation, type EmitAfterCommitContext } from '../http/pending_effects.ts';
import {
	to_global_role_revocation,
	to_revocation_scope,
	type AuditLogEvent
} from '../auth/audit_log_schema.ts';

/**
 * Closes live connections by identity, or all of them. `ConnectionRegistry` is one, and
 * `create_sse_connection_closer` adapts an `SseRegistry`.
 *
 * Each method is synchronous and returns how many connections it closed. A connection
 * already gone isn't counted, so closing twice is safe.
 *
 * One connection that fails to close must not spare the rest: an
 * implementation attempts every matching connection, then throws the first
 * error it met.
 */
export interface ConnectionCloser {
	/**
	 * Close every connection `target` names, pending admission or admitted.
	 *
	 * A revocation handler calls `queue_connection_close` or
	 * `close_connections_after_commit` instead, which run this after the commit.
	 */
	close_connections: (target: ConnectionCloseTarget) => number;
	/**
	 * Close every connection, for the shutdown `AppServer.close` runs. A WebSocket gets
	 * `WS_CLOSE_GOING_AWAY`, not a revocation's code, so its client reconnects. A
	 * registration that arrives afterward is refused at once.
	 */
	close_all_connections: () => number;
}

/**
 * Which connections a revocation closes.
 *
 * - `session` — every connection authenticated by the session whose blake3
 *   hash is `session_hash` (`ConnectionIdentity.session_hash`)
 * - `token` — every connection authenticated by the API token `api_token_id`
 * - `account` — every connection of `account_id`, whatever credential opened
 *   it: the close for a revocation that invalidates all of an account's
 *   credentials
 * - `role` — the connections of `account_id` whose endpoint gated them on
 *   `role`: the close for a revoked **global** grant of that role. Never use it for a
 *   scoped grant, which no role gate admits on. A WebSocket gets
 *   `WS_CLOSE_PERMISSION_REVOKED`, since the credential is still good, and
 *   `FrontendWebsocketClient` then stays closed until `connect()`. The close
 *   **over-closes an any-of gate**: a connection whose endpoint listed several roles
 *   closes on the loss of any of them, even when the account still holds another.
 */
export type ConnectionCloseTarget =
	| { kind: 'session'; session_hash: string }
	| { kind: 'token'; api_token_id: string }
	| { kind: 'account'; account_id: Uuid }
	| { kind: 'role'; account_id: Uuid; role: string };

/**
 * The connections a revocation's audit row closes, by the `RevocationScope` its event
 * type declares (`audit_event_revocation_scopes`):
 *
 * - `session` → the session whose hash is `metadata.session_id`
 * - `token` → the token `metadata.token_id`
 * - `account` → the account `target_account_id`, or `account_id` without one
 * - `role` → that role of the target account, for a global grant
 *   (`to_global_role_revocation`)
 *
 * `null` when it closes nothing: the scope is `none`, as for an event type fuz_app doesn't
 * define, the row lacks the key its scope closes by, the revoked grant was scoped, or the
 * outcome isn't `success`. A failure row carries identifiers the caller submitted, so
 * acting on one would let any authenticated caller close another user's connection by
 * naming its session hash or token id.
 */
export const to_connection_close_target = (event: AuditLogEvent): ConnectionCloseTarget | null => {
	if (event.outcome !== 'success') return null;
	const scope = to_revocation_scope(event.event_type);
	switch (scope) {
		case 'none':
			return null;
		case 'session': {
			const session_id = event.metadata?.session_id;
			if (typeof session_id !== 'string' || session_id.length === 0) return null;
			return { kind: 'session', session_hash: session_id };
		}
		case 'token': {
			const token_id = event.metadata?.token_id;
			if (typeof token_id !== 'string' || token_id.length === 0) return null;
			return { kind: 'token', api_token_id: token_id };
		}
		case 'account': {
			const account_id = event.target_account_id ?? event.account_id;
			if (!account_id) return null;
			return { kind: 'account', account_id };
		}
		case 'role': {
			// global grants only — a role gate never admitted on a scoped one
			const revoked = to_global_role_revocation(event);
			if (!revoked) return null;
			return { kind: 'role', account_id: revoked.account_id, role: revoked.role };
		}
		default:
			throw new UnreachableError(scope);
	}
};

/** The log text for a close target, such as `session <hash>`. */
const format_connection_close_target = (target: ConnectionCloseTarget): string => {
	switch (target.kind) {
		case 'session':
			return `session ${target.session_hash}`;
		case 'token':
			return `token ${target.api_token_id}`;
		case 'account':
			return `account ${target.account_id}`;
		case 'role':
			return `role ${target.role} of account ${target.account_id}`;
		default:
			throw new UnreachableError(target);
	}
};

/**
 * Close the connections `target` names, now. A handler with no route transaction calls it
 * straight after its own commit, or when that commit's step fails
 * (`is_transaction_commit_error`).
 *
 * A close that throws is logged, not thrown: a throw would fail a request whose
 * revocation stands, and skip the work after the close.
 *
 * @param closer - `deps.connection_closer` in a handler
 */
export const close_connections_after_commit = (
	closer: ConnectionCloser,
	target: ConnectionCloseTarget,
	log: Logger
): void => {
	try {
		closer.close_connections(target);
	} catch (err) {
		log.error('connection close after commit failed:', err);
	}
};

/**
 * Close the connections `target` names once the request's transaction commits. It is how a
 * revocation handler in a wrapping transaction closes connections.
 *
 * The close is dropped when the handler throws or its transaction rolls back, which a
 * route's returned `route_fail` does too. It still runs when the commit step itself fails
 * (`emit_revocation`).
 *
 * With no wrapping transaction, call `close_connections_after_commit` instead: a throw
 * later in the handler would drop a queued close whose revocation had committed.
 *
 * @param closer - `deps.connection_closer` in a handler
 * @mutates `ctx.post_commit_effects` - appends the close
 */
export const queue_connection_close = (
	ctx: EmitAfterCommitContext,
	closer: ConnectionCloser,
	target: ConnectionCloseTarget
): void => {
	emit_revocation(ctx, () => {
		closer.close_connections(target);
	});
};

/** A `ConnectionCloser` that closes nothing, for a backend with no live connections. */
export const noop_connection_closer: ConnectionCloser = Object.freeze({
	close_connections: () => 0,
	close_all_connections: () => 0
});

/**
 * One `ConnectionCloser` over every live-connection registry of a backend.
 *
 * Each close reaches every member and returns the sum of what they closed. A member that
 * throws doesn't stop the others: the first error is thrown once all have been called.
 */
export interface RealtimeCloser extends ConnectionCloser {
	/**
	 * Add a transport's closer, returning a remover for this addition.
	 *
	 * Membership is by reference: a closer added twice, by two endpoints sharing one
	 * transport, is one member, and every close reaches it once. It stays a member until
	 * each addition is removed, so one owner releasing a shared transport leaves it
	 * reachable for the others. Calling a remover again is a no-op.
	 *
	 * Add the instance connections are registered on. A closer over a fresh registry
	 * closes nothing.
	 */
	add: (closer: ConnectionCloser) => () => void;
	/** Count of distinct members, for tests and diagnostics. */
	member_count: () => number;
}

/**
 * Create an empty `RealtimeCloser`.
 *
 * `create_app_backend` puts one on `AppDeps.connection_closer`, and
 * `create_app_server` adds each WebSocket connection registry it mounts and its audit
 * stream registry, removing them when its assembly fails or the server
 * closes. A consumer that mounts a connection registry by hand adds it through
 * the `connection_closer` option of `register_action_ws` /
 * `create_audit_log_sse`, or with `add`.
 */
export const create_realtime_closer = (): RealtimeCloser => {
	// member → how many additions hold it; iteration order is first addition
	const members: Map<ConnectionCloser, number> = new Map();
	const fan_out = (close: (member: ConnectionCloser) => number): number => {
		let count = 0;
		let failed = false;
		let first_error: unknown;
		for (const member of members.keys()) {
			try {
				count += close(member);
			} catch (error) {
				// keep going — one transport's failure must not leave another's
				// connections open on a revoked credential
				if (!failed) {
					failed = true;
					first_error = error;
				}
			}
		}
		if (failed) throw first_error;
		return count;
	};
	return Object.freeze({
		add: (closer: ConnectionCloser): (() => void) => {
			members.set(closer, (members.get(closer) ?? 0) + 1);
			let removed = false;
			return () => {
				if (removed) return;
				removed = true;
				const count = members.get(closer);
				if (count === undefined) return;
				if (count <= 1) members.delete(closer);
				else members.set(closer, count - 1);
			};
		},
		member_count: (): number => members.size,
		close_connections: (target: ConnectionCloseTarget): number =>
			fan_out((member) => member.close_connections(target)),
		close_all_connections: (): number => fan_out((member) => member.close_all_connections())
	});
};

/** A listener for announced audit rows, as `AuditEmitter.add_listener` takes. */
export type AuditEventHandler = (event: AuditLogEvent) => void;

/**
 * Create the audit listener that closes the connections a successful revocation row names
 * (`to_connection_close_target`), logging at info when it closed any. It repeats the
 * close the revocation handlers make themselves (the module comment says why).
 *
 * A success row is announced only after its request's transaction commits
 * (`auth/audit_emitter.ts`), so this close comes after the commit too.
 *
 * `create_app_server` registers one on `deps.connection_closer` when it mounts a
 * WebSocket endpoint or the audit stream. A hand wiring passes it to
 * `AuditEmitter.add_listener`, or calls it from the `on_audit_event` it gives
 * `create_audit_emitter`.
 *
 * @param closer - the backend's `deps.connection_closer`, which reaches every registry
 */
export const create_revocation_guard = (
	closer: ConnectionCloser,
	log: Logger
): AuditEventHandler => {
	return (event: AuditLogEvent): void => {
		const target = to_connection_close_target(event);
		if (!target) return;
		const closed = closer.close_connections(target);
		if (closed > 0) {
			log.info(
				`revocation guard: closed ${closed} connection(s) for ${format_connection_close_target(target)} (${event.event_type})`
			);
		}
	};
};
