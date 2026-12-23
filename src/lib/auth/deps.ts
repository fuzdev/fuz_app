/**
 * The dependency bundles of a fuz_app backend: `AppDeps`, and the slices of it
 * that route and action factories take.
 *
 * @module
 */

import type { Logger } from '@fuzdev/fuz_util/log.ts';
import type { HeldFactStore } from '../db/fact_store.ts';

import type { Keyring } from './keyring.ts';
import type { PasswordHashDeps } from './password.ts';
import type { Db } from '../db/db.ts';
import type { AuditEmitter } from './audit_emitter.ts';
import type { ConnectionCloser, RealtimeCloser } from '../actions/connection_closer.ts';
import type { RealtimeNotificationSender } from '../actions/notification_sender.ts';
import type { RequestTracker } from '../http/pending_effects.ts';

/**
 * The capabilities a fuz_app backend runs on, swappable per environment
 * (production vs test). Config (static values) and app runtime state (mutable
 * refs like `bootstrap_status`) don't belong here.
 */
export interface AppDeps {
	/** HMAC-SHA256 cookie signing keyring. */
	keyring: Keyring;
	/** Password hashing operations. Use `argon2_password_deps` in production. */
	password: PasswordHashDeps;
	/** The pool-level database. */
	db: Db;
	log: Logger;
	/**
	 * Bound audit emitter. Closes over the pool, its registered listeners,
	 * and the optional `AuditLogConfig`. Built once at backend assembly via
	 * `create_audit_emitter`. `emit` writes a success row in the open
	 * transaction and throws when none is open. It writes a failure row on the
	 * pool, so the row survives a rollback (`auth/audit_emitter.ts`, "Where a
	 * row is written").
	 */
	audit: AuditEmitter;
	/**
	 * Closes live connections — WebSocket and SSE — when a credential or a
	 * global role grant is revoked. It must reach every registry of the
	 * backend: `create_app_backend` creates it empty unless it is passed one,
	 * and `create_app_server` adds each WebSocket registry it mounts and its
	 * audit stream registry. A registry mounted by hand is added through the
	 * `connection_closer` option of `register_action_ws` /
	 * `create_audit_log_sse`.
	 */
	connection_closer: RealtimeCloser;
	/**
	 * Sends server-initiated notifications to an account's live WebSocket
	 * connections. The action dispatchers put it on every handler context
	 * (`ActionContext.notification_sender`), so it must reach every
	 * WebSocket registry of the backend: `create_app_backend` creates it
	 * empty, and `create_app_server` adds each registry it mounts. With no
	 * WebSocket endpoint mounted it reaches no one.
	 */
	notification_sender: RealtimeNotificationSender;
	/**
	 * Holds every request accepted — an HTTP request, a WS message — until
	 * its handler has returned and its effect flush settled. `AppServer.close`
	 * waits for them, within a bound, before the database closes.
	 * `create_app_backend` creates it;
	 * `create_app_server` holds its HTTP requests and every WS endpoint it
	 * mounts on it, and a WebSocket endpoint mounted by hand takes it through
	 * `register_action_ws`'s `request_tracker`.
	 */
	request_tracker: RequestTracker;
	/**
	 * Optional content-addressed byte store. Present only on backends that
	 * serve binary content (facts) — minimal consumers leave it unset. The
	 * consumer constructs a `PgFactStore` (`db/fact_store.ts`) over its facts
	 * directory (`disk_root` + `fs`) at its own backend assembly and assigns it
	 * here; `create_app_backend` stays facts-agnostic. Typed `HeldFactStore`, not
	 * the `@fuzdev/fuz_util` `FactStore`: its puts name a holder
	 * (`HeldFactPutOptions.holder`), the possession record cell ref admission
	 * reads.
	 */
	fact_store?: HeldFactStore;
}

/**
 * Capabilities for route spec factories.
 *
 * `AppDeps` without `db` — route handlers receive database connections
 * via `RouteContext`, so factories don't capture a pool-level `Db`.
 */
export type RouteFactoryDeps = Omit<AppDeps, 'db'>;

/**
 * Capabilities for the action factories that write audit rows. `AppDeps` and
 * `RouteFactoryDeps` satisfy it structurally, so a consumer passes its fuller
 * bundle straight through.
 */
export interface ActionFactoryDeps {
	log: Logger;
	/** The bound audit emitter (`AppDeps.audit`). */
	audit: AuditEmitter;
}

/**
 * `ActionFactoryDeps` plus the closer, for the action factories whose handlers
 * end credentials or revoke global role grants. `AppDeps` and `RouteFactoryDeps`
 * satisfy it structurally.
 */
export interface RevokingActionFactoryDeps extends ActionFactoryDeps {
	/**
	 * Closes the live connections of a revoked credential or global role grant,
	 * after the revocation commits. Required rather than optional: a revocation
	 * that closes nothing leaves an open WebSocket or SSE stream running. A backend
	 * with no live-connection surface passes `noop_connection_closer`.
	 */
	connection_closer: ConnectionCloser;
}
