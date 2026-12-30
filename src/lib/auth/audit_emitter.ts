/**
 * The bound audit-emit capability, `AppDeps.audit`.
 *
 * `AuditEmitter` closes over the pool-level `Db`, its registered listeners, and
 * the `AuditLogConfig`. The consumer's `audit_factory` callback on
 * `CreateAppBackendOptions` builds it, and `create_app_backend` invokes that
 * factory once with its constructed `{db, log}`. A request handler calls
 * `await deps.audit.emit(ctx, input)`, and the emitter picks where the row is
 * written.
 *
 * ## Where a row is written
 *
 * The routing reads the row's outcome, and for a success row whether `ctx.db`
 * is a transaction (`Db.in_transaction`).
 *
 * - A **success** row is written **in the request's transaction** — an action
 *   with `side_effects`, a route with `transaction: true`, or the transaction a
 *   `transaction: false` route opens around just its writes (such as `/login`
 *   and `/password`, through `transaction_with_post_commit_rollback`). The
 *   change and the row that reports it commit together or not at all.
 * - A **failure** row is written on the pool, outside the request's
 *   transaction, so it survives the rollback that usually follows it — the
 *   forensic record of a refused attempt. No response waits for it, unless
 *   `await_pending_effects` is on; `AppServer.close` does, bounded
 *   (`drain_inflight`).
 *
 * A pool write is fail-open: a refused INSERT is counted
 * (`get_audit_write_failures`) and logged as one `error` line carrying the
 * whole row, secret metadata masked (`to_dropped_audit_row`), and the request
 * goes on. Its checkout waits the backend's audit bound
 * (`FUZ_DB_AUDIT_CHECKOUT_TIMEOUT_MS`, 30 s by default — `create_app_backend`
 * hands the factory its pool `Db` through `Db.with_checkout_timeout`), longer
 * than a request's, so a pool saturated enough to shed requests with a 503
 * does not also drop the failure rows recording them.
 *
 * Twin of `fuz_auth`'s `route_audit_emit`.
 *
 * ## When listeners hear about a row
 *
 * - A **failure** row is announced as soon as it is written. It records an
 *   attempt, which happened whether or not the request's transaction commits.
 * - A **success** row is announced only after the request's transaction
 *   commits, and never when it rolls back: the fan-out is queued on
 *   `ctx.post_commit_effects`, discarded on a rollback. A success row reports a
 *   state change, and the listeners act on it — the revocation guard closes
 *   connections, the audit stream broadcasts it. Announced before the commit, a
 *   close could run while the revoked credential still reads as valid, and a
 *   rolled-back revocation would close connections anyway.
 *
 * @module
 */

import type { Logger } from '@fuzdev/fuz_util/log.ts';
import { to_error_message } from '@fuzdev/fuz_util/error.ts';
import type { Uuid } from '../primitive_schemas.ts';

import type { Db } from '../db/db.ts';
import type { QueryDeps } from '../db/query_deps.ts';
import { MASKED_VALUE } from '../env/mask.ts';
import type { AnySchema } from '@fuzdev/fuz_schema/schema.ts';
import { get_schema_entries } from '@fuzdev/fuz_schema/introspect.ts';
import { find_schema_sensitivity } from '../sensitivity.ts';
import { emit_after_commit, type EmitAfterCommitContext } from '../http/pending_effects.ts';
import type { RequestActorContext } from './request_context.ts';
import { query_audit_log } from './audit_log_queries.ts';
import {
	builtin_audit_log_config,
	type AuditLogConfig,
	type AuditLogEvent,
	type AuditLogInput
} from './audit_log_schema.ts';

/**
 * What `AuditEmitter.emit` needs of a request: its `db` and its two side-effect
 * queues. `RouteContext`, `ActionContext`, and the context
 * `transaction_with_post_commit_rollback` hands its callback all satisfy it.
 *
 * `db` is where a success row is written, and must be a transaction
 * (`db.in_transaction`), or `emit` refuses the row.
 *
 * Never pass one from a post-commit thunk: its transaction has ended.
 */
export interface AuditEmitterContext extends EmitAfterCommitContext, QueryDeps {
	pending_effects: Array<Promise<void>>;
}

/**
 * The context of `AuditEmitter.emit_role_grant_target`, whose `client_ip`
 * becomes the row's `ip`.
 */
export interface AuditEmitRoleGrantContext extends AuditEmitterContext {
	/** Resolved client IP from the trusted-proxy middleware — `'unknown'` if not resolved. */
	client_ip: string;
}

/**
 * The event fields of `AuditEmitter.emit_role_grant_target`. It takes
 * `actor_id`, `account_id`, and `ip` from the auth and request contexts.
 */
export interface AuditEmitRoleGrantInput<T extends string> {
	event_type: T;
	target_account_id: Uuid | null;
	target_actor_id: Uuid | null;
	metadata: AuditLogInput<T>['metadata'];
	/** @default 'success' */
	outcome?: 'success' | 'failure';
}

/**
 * The bound audit-emit capability, built once at backend assembly
 * (`create_audit_emitter`). It lives on `AppDeps.audit`, so factories never see
 * the pool.
 */
export interface AuditEmitter {
	/**
	 * Write an audit row for a request, routed by outcome (module doc, "Where a
	 * row is written").
	 *
	 * Always `await` it. A success row is inserted in the request's
	 * transaction, and a rejection fails the handler, so the change rolls back
	 * with its row. For a failure row the promise resolves at once, and a
	 * refused INSERT is logged and counted, not thrown.
	 *
	 * Listeners hear a failure row once it is written, and a success row after
	 * the commit.
	 *
	 * Twin of the Rust `ctx.audit_emit(db, input).await?`.
	 *
	 * @mutates `audit_log` table - inserts the row in `ctx.db`'s transaction or
	 *   via the captured pool
	 * @mutates `ctx.pending_effects` - appends a failure row's in-flight write,
	 *   which a test with `await_pending_effects: true` waits on
	 * @mutates `ctx.post_commit_effects` - appends a success row's listener
	 *   fan-out
	 * @throws Error when an in-transaction INSERT fails, or a success row is
	 *   emitted with no transaction open
	 */
	emit<T extends string>(ctx: AuditEmitterContext, input: AuditLogInput<T>): Promise<void>;
	/**
	 * `emit` with the row's `actor_id`, `account_id`, and `ip` taken from
	 * `auth` and `ctx`. For role-grant and offer events.
	 */
	emit_role_grant_target<T extends string>(
		ctx: AuditEmitRoleGrantContext,
		auth: RequestActorContext,
		input: AuditEmitRoleGrantInput<T>
	): Promise<void>;
	/**
	 * Write a row on the pool, then notify the listeners, for code without a
	 * request such as a maintenance script. Await it to sequence writes: a
	 * refused INSERT is logged and counted, and the promise still resolves.
	 *
	 * Not for a success row paired with a state mutation: the pool write can't
	 * roll back with the state, and a lost row leaves the mutation unaudited.
	 * Write those in the mutation's transaction — `emit` with a transaction
	 * context, or `query_audit_log` against the tx and `notify` after the
	 * commit, as `auth/cleanup.ts`'s offer sweep does. A success row written
	 * here is counted for `install_audit_drift_guard`
	 * (`get_audit_success_outside_transaction`).
	 *
	 * @mutates `audit_log` table - inserts the row via the captured pool
	 */
	emit_pool<T extends string>(input: AuditLogInput<T>): Promise<void>;
	/**
	 * Fan out an already-written audit row to the registered listeners.
	 *
	 * Only for a row inserted without this emitter, by a query that returned
	 * its `AuditLogEvent` (`query_accept_offer`'s `audit_events`), and only
	 * after its transaction commits. A listener that throws is logged, and the
	 * rest still run.
	 */
	notify(event: AuditLogEvent): void;
	/**
	 * Register an audit-event listener. Listeners fire in registration order
	 * for every row `emit` or `emit_pool` announces, and on every `notify`.
	 *
	 * Each call is its own registration: the same function registered twice
	 * fires twice, and each remover takes out only the registration it was
	 * returned for. A `notify` already in progress still runs a listener
	 * removed during its fan-out — it iterates a snapshot — and the next one
	 * does not.
	 *
	 * `create_app_server` registers the audit-log SSE listener and the
	 * revocation guard (`create_revocation_guard`) here, and removes them when
	 * its assembly fails or the server closes. A setup without it registers its
	 * own. The `on_audit_event` passed at construction has no remover.
	 *
	 * Twin of the Rust `fuz_auth` `AuditEmitter::add_listener` in what
	 * registration means — firing order, snapshot-at-notify.
	 *
	 * @returns a remover for this registration, a no-op when called again
	 */
	add_listener(listener: (event: AuditLogEvent) => void): () => void;
	/**
	 * Count of registered listeners, the construction-time `on_audit_event`
	 * included — introspection for tests and diagnostics.
	 */
	listener_count(): number;
	/**
	 * Await every pool write in flight — `emit`'s failure rows and every
	 * `emit_pool`. `AppServer.close` waits on it, bounded, before the database
	 * closes, so a row a request just started is not lost to the shutdown.
	 *
	 * A write that starts while the drain is waiting is awaited too.
	 *
	 * A success row `emit` writes is not covered: its request awaits the
	 * INSERT. Nor is its listener fan-out, so an SSE broadcast or a guard's
	 * close driven by one isn't guaranteed done when the drain resolves.
	 *
	 * Twin of the Rust `fuz_auth` `AuditEmitter::drain_inflight`.
	 */
	drain_inflight(): Promise<void>;
	/**
	 * How many pool writes are in flight now — what a shutdown that gives up
	 * on `drain_inflight` at its bound reports as lost. Twin of the Rust
	 * `fuz_auth` `AuditEmitter::inflight_count`.
	 */
	inflight_count(): number;
}

/** The signature of `AuditEmitter.emit`, what an `EmitDecorator` takes and returns. */
export type AuditEmitFn = <T extends string>(
	ctx: AuditEmitterContext,
	input: AuditLogInput<T>
) => Promise<void>;

/**
 * Wraps `emit` at construction, for test instrumentation: the emitter is
 * frozen, so its slots can't be patched afterward. `emit_role_grant_target`
 * calls the wrapped function too, so the decorator sees every `emit`.
 * Production never sets one.
 */
export type EmitDecorator = (inner: AuditEmitFn) => AuditEmitFn;

export interface CreateAuditEmitterOptions {
	/**
	 * The pool-level `Db`, where failure rows and `emit_pool` write. A success
	 * row goes to `ctx.db`.
	 */
	db: Db;
	/** Logger for write + listener-callback failures. */
	log: Logger;
	/**
	 * The first listener. Omit it for a backend that registers its listeners
	 * after assembly (`AuditEmitter.add_listener`).
	 */
	on_audit_event?: ((event: AuditLogEvent) => void) | null;
	/**
	 * The event types and metadata schemas rows are checked against. A mismatch
	 * is logged and counted, and the row is written anyway. Pass the result of
	 * `create_audit_log_config` to register the consumer's own events.
	 *
	 * @default builtin_audit_log_config
	 */
	audit_log_config?: AuditLogConfig;
	/** Test-only wrapper for `emit` (`EmitDecorator`). Leave unset in production. */
	emit_decorator?: EmitDecorator;
}

/**
 * Audit rows an emitter failed to write on the pool since process start. Such a
 * write is fail-open, so a lost row is otherwise visible only in the log. An
 * in-transaction write is not counted: its failure rejects `emit`.
 * `install_audit_drift_guard` asserts this zero per test, as it does the drift
 * counters in `auth/audit_log_queries.ts`.
 */
let audit_write_failures = 0;

/**
 * Whether `key` is a top-level field of the object metadata schema `schema`
 * marked `sensitivity: 'secret'`.
 */
const is_secret_field = (schema: AnySchema, key: string): boolean => {
	const entries = get_schema_entries(schema);
	return (
		entries !== undefined &&
		Object.hasOwn(entries, key) &&
		find_schema_sensitivity(entries[key]!) === 'secret'
	);
};

/**
 * The row a failed pool write would have inserted, as the object its
 * `audit row dropped` log line carries. `MASKED_VALUE` replaces each metadata
 * field whose schema in `config` is marked `sensitivity: 'secret'`. No builtin
 * event declares a secret field, so a builtin row logs whole, as the Rust
 * twin's `fuz_auth::dropped_row_json` does.
 *
 * Only a mark on a top-level field of an object metadata schema masks: a nested
 * secret, a field of a union metadata schema, and a `sensitivity: 'personal'`
 * field are logged in clear. Keep secrets out of audit metadata, since they
 * would land in `audit_log` too.
 */
export const to_dropped_audit_row = <T extends string>(
	input: AuditLogInput<T>,
	config: AuditLogConfig
): Record<string, unknown> => {
	let metadata: unknown = input.metadata ?? null;
	const schema = config.metadata_schemas[input.event_type];
	if (schema && metadata !== null && typeof metadata === 'object' && !Array.isArray(metadata)) {
		metadata = Object.fromEntries(
			Object.entries(metadata).map(([key, value]) => [
				key,
				is_secret_field(schema, key) ? MASKED_VALUE : value
			])
		);
	}
	return {
		event_type: input.event_type,
		outcome: input.outcome ?? 'success',
		actor_id: input.actor_id ?? null,
		account_id: input.account_id ?? null,
		target_account_id: input.target_account_id ?? null,
		target_actor_id: input.target_actor_id ?? null,
		ip: input.ip ?? null,
		metadata
	};
};

/**
 * What doesn't print, or prints as a gap other than the plain space: the set the
 * Rust twin escapes (`fuz_sys::text::needs_escape`), so the two halfwidth sound
 * marks are out. A code point is unassigned by the runtime's own Unicode version,
 * so the twins can differ on one added lately.
 */
const UNPRINTABLE =
	/(?![ \uff9e\uff9f])[\p{C}\p{Z}\p{Grapheme_Extend}\p{Default_Ignorable_Code_Point}\u2800]/gu;

/**
 * `text` with each unprintable character as JSON's `\uXXXX`, so JSON in it stays
 * the same JSON. `JSON.stringify` alone leaves DEL, the C1 controls and the bidi
 * characters as they are.
 */
const escape_unprintable = (text: string): string =>
	text.replace(UNPRINTABLE, (c) => {
		let escaped = '';
		for (let i = 0; i < c.length; i++) {
			escaped += '\\u' + c.charCodeAt(i).toString(16).padStart(4, '0');
		}
		return escaped;
	});

/**
 * Success rows emitted outside a transaction since process start: an `emit` of
 * one with no transaction open (which throws as well), and every `emit_pool` of
 * one. `install_audit_drift_guard` asserts this zero per test, so such a row
 * fails its test even when its caller swallowed the throw.
 */
let audit_success_outside_transaction = 0;

/** Number of success rows emitted outside a transaction since process start. */
export const get_audit_success_outside_transaction = (): number =>
	audit_success_outside_transaction;

/** Reset the counter — for tests only. */
export const reset_audit_success_outside_transaction = (): void => {
	audit_success_outside_transaction = 0;
};

/** Number of audit rows an emitter failed to write on the pool since process start. */
export const get_audit_write_failures = (): number => audit_write_failures;

/** Reset the counter — for tests only. */
export const reset_audit_write_failures = (): void => {
	audit_write_failures = 0;
};

/**
 * Build a bound `AuditEmitter`, frozen, typically in the consumer's
 * `audit_factory` callback on `CreateAppBackendOptions`.
 */
export const create_audit_emitter = (options: CreateAuditEmitterOptions): AuditEmitter => {
	const { db, log, audit_log_config = builtin_audit_log_config, emit_decorator } = options;
	// Closure-private listener list — no mutable array is exposed on the
	// returned (frozen) emitter; registration goes through `add_listener`.
	// One entry object per registration, so a remover takes out its own
	// registration even when the same function is registered twice.
	const listeners: Array<{ listener: (event: AuditLogEvent) => void }> = [];
	if (options.on_audit_event) listeners.push({ listener: options.on_audit_event });

	const notify = (event: AuditLogEvent): void => {
		// Snapshot-at-notify: iterate a copy so a listener that registers
		// another listener mid-fan-out doesn't have the newcomer fire for the
		// in-flight event (it fires on the next `notify`), and one removed
		// mid-fan-out still hears the in-flight event. Converges with the Rust
		// twin, which clones the listener vec before iterating.
		for (const { listener } of [...listeners]) {
			try {
				listener(event);
			} catch (err) {
				log.error('Audit log listener failed:', err);
			}
		}
	};

	/**
	 * The pool write. A refused INSERT is counted and logged with the whole row,
	 * and resolves `null`, so there is no row to announce.
	 */
	const write = async <T extends string>(
		input: AuditLogInput<T>
	): Promise<AuditLogEvent | null> => {
		try {
			return await query_audit_log({ db, log }, input, audit_log_config);
		} catch (err) {
			audit_write_failures++;
			// TODO: metadata `JSON.stringify` refuses (a bigint, a cycle) throws again
			// here, so this rejects with the row not logged
			log.error(
				escape_unprintable(
					`audit row dropped: ${JSON.stringify(to_dropped_audit_row(input, audit_log_config))} error: ${to_error_message(err)}`
				)
			);
			return null;
		}
	};

	const write_and_notify = async <T extends string>(input: AuditLogInput<T>): Promise<void> => {
		const event = await write(input);
		if (event) notify(event);
	};

	// Pool writes in flight — each removed as it settles, so the set is empty
	// exactly when nothing is outstanding.
	const inflight: Set<Promise<unknown>> = new Set();
	const track = <T>(promise: Promise<T>): Promise<T> => {
		inflight.add(promise);
		const remove = (): void => {
			inflight.delete(promise);
		};
		void promise.then(remove, remove);
		return promise;
	};

	const drain_inflight = async (): Promise<void> => {
		// Wait for zero, not for a snapshot: a write started while waiting —
		// an emit from a post-commit thunk — joins the set and is awaited on
		// the next pass. The removal reactions were registered before these,
		// so a settled write is gone from the set by the time a pass resumes.
		while (inflight.size > 0) {
			await Promise.allSettled(inflight);
		}
	};

	const inflight_count = (): number => inflight.size;

	const emit_pool = <T extends string>(input: AuditLogInput<T>): Promise<void> => {
		if (input.outcome !== 'failure') audit_success_outside_transaction++;
		return track(write_and_notify(input));
	};
	/** The routed failure write, which is not counted in `audit_success_outside_transaction`. */
	const emit_failure_pool = <T extends string>(input: AuditLogInput<T>): Promise<void> =>
		track(write_and_notify(input));

	/** The routing (module doc, "Where a row is written"). */
	const base_emit: AuditEmitFn = async (ctx, input) => {
		if (input.outcome === 'failure') {
			// an attempt happened whether or not the transaction commits
			ctx.pending_effects.push(emit_failure_pool(input));
			return;
		}
		if (!ctx.db.in_transaction) {
			audit_success_outside_transaction++;
			throw new Error(
				`audit: a '${input.event_type}' success row was emitted with no transaction open — write it in the transaction of the change it reports`
			);
		}
		const event = await query_audit_log({ db: ctx.db, log }, input, audit_log_config);
		emit_after_commit(ctx, () => notify(event));
	};
	// `emit_role_grant_target` calls this one too, so a decorator sees both.
	const emit: AuditEmitFn = emit_decorator ? emit_decorator(base_emit) : base_emit;

	const emit_role_grant_target = <T extends string>(
		ctx: AuditEmitRoleGrantContext,
		auth: RequestActorContext,
		input: AuditEmitRoleGrantInput<T>
	): Promise<void> =>
		emit<T>(ctx, {
			event_type: input.event_type,
			actor_id: auth.actor.id,
			account_id: auth.account.id,
			outcome: input.outcome,
			target_account_id: input.target_account_id,
			target_actor_id: input.target_actor_id,
			ip: ctx.client_ip,
			metadata: input.metadata
		});

	const add_listener = (listener: (event: AuditLogEvent) => void): (() => void) => {
		const entry = { listener };
		listeners.push(entry);
		return () => {
			const index = listeners.indexOf(entry);
			if (index !== -1) listeners.splice(index, 1);
		};
	};
	const listener_count = (): number => listeners.length;

	return Object.freeze({
		emit,
		emit_role_grant_target,
		emit_pool,
		notify,
		add_listener,
		listener_count,
		drain_inflight,
		inflight_count
	});
};
