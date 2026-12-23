/**
 * Transport-agnostic dispatch core shared by HTTP RPC and WebSocket
 * action dispatchers.
 *
 * `perform_action` runs the post-parse pipeline that every action-spec
 * handler must traverse:
 *
 * 1. **Pre-authorization auth (401)** — short-circuits unauthenticated callers
 *    on `'required'` axes.
 * 2. **Authorization phase** — when `auth.actor !== 'none'` (or
 *    `auth.account !== 'none' && actor === 'none'`), resolves the actor
 *    via `apply_authorization_phase` against the resolved credential's account
 *    plus the request's `acting` selector, read off the raw params by
 *    `read_acting`. Failures fold into a JSON-RPC error envelope. The
 *    test-harness escape hatch lives in the caller — pass
 *    `preset.request_context` to skip the live phase and use a pre-baked
 *    context instead.
 * 3. **Post-authorization auth (403)** — gates `auth.credential_types`,
 *    the credential's scope (`resolved_auth_scope`), and `auth.roles` against
 *    the resolved context.
 * 4. **Rate limit (429)** — per-action IP / account throttling, throttle-
 *    requests semantics (every invocation records, regardless of outcome).
 *    Ahead of validation so the budget is charged for malformed params too
 *    — a flood of garbage bodies must cost the sender its quota, not slip
 *    past the limiter on a cheap 400 — and so a throttled caller never pays
 *    for schema work. The account key is the credential's own account
 *    (`request_context.account.id`), settled by authentication, so the gate
 *    sits behind the authority gates by choice rather than necessity: a
 *    caller those gates refuse is answered 403, not 429.
 * 5. **Validate params (400)** — first, one walk of object `params`
 *    (`scan_json_value`) refuses an own `__proto__` key at any depth, with
 *    `data.reason` `params_proto_key` (`ERROR_PARAMS_PROTO_KEY`), then
 *    U+0000 in any string or key, with `params_nul` (`ERROR_PARAMS_NUL`), on
 *    every input schema, before it runs; then
 *    `spec.input` parses the params (`parse`) with
 *    void / `?? {}` rules (`to_input_params`). A refusal is the generic
 *    `invalid params`, with `data.reason` when the first issue's field
 *    declares an `invalid_reason` (`to_invalid_params_error`) and the
 *    issues, as `WireIssue`s, under DEV only. Runs **after** the authority gates: a
 *    400 describing the action's input shape to a caller those gates
 *    refuse would confirm the method exists and describe how to call it,
 *    to a channel that should have learned nothing. Coarse authority
 *    facts before fine ones, and no shape disclosure before authority is
 *    settled — the same argument that puts the credential gate ahead of
 *    the scope gate. The cost: a malformed request from an *authenticated*
 *    caller pays for the authorization phase's actor + role_grant reads
 *    before being rejected, rather than being turned away by validation
 *    first. Not a new DoS lever — the same caller reaches that work anyway
 *    by sending well-formed params — but there is no cheap-rejection path
 *    for buggy clients.
 * 6. **Dispatch + DEV-only output validation + error normalization** —
 *    `spec.side_effects` picks transaction (`deps.db.transaction`) vs
 *    pool. Handler throws roll back the transaction; the catch sits
 *    outside the transaction boundary. Handler outputs are validated
 *    against `spec.output` under DEV (logs an error on mismatch, never
 *    throws, never mutates the result).
 * 7. **Role snapshot reconfirm** — in a transaction, after a handler
 *    returns and before the commit, every grant of the request context is
 *    locked `FOR SHARE` and must still be active, else 403 `role_revoked`
 *    and the transaction rolls back (`confirm_role_grants_active`). That
 *    refusal, or the same one thrown by a handler's own re-read of its
 *    authority (`role_revoked_refusal`), is recorded as the one
 *    `role_snapshot_refused` audit row (`record_role_snapshot_refusal`).
 *
 * The function is pure data — it never touches a Hono context, so HTTP
 * RPC and WS dispatch call into it the same way and bind the discriminated
 * `PerformActionResult` to their wire shape.
 *
 * @module
 */

import { DEV } from 'esm-env';
import type { Logger } from '@fuzdev/fuz_util/log.ts';
import { parse, type SchemaIssue, type AnySchema } from '@fuzdev/fuz_schema/schema.ts';
import type { Uuid } from '../primitive_schemas.ts';

import {
	apply_authorization_phase,
	confirm_role_grants_active,
	has_any_scoped_role,
	type RequestContext
} from '../auth/request_context.ts';
import {
	resolved_auth_scope,
	resolved_auth_session_hash,
	type ResolvedAuth
} from '../auth/resolved_auth.ts';
import type { Db } from '../db/db.ts';
import {
	is_service_unavailable_error,
	log_service_unavailable
} from '../http/service_unavailable.ts';
import { resolve_issues_invalid_reason } from '../schema_meta.ts';
import { to_wire_issues } from '../schema_issues.ts';
import { scan_json_value, to_input_params } from '../http/schema_helpers.ts';
import { rate_limit_ip_key } from '../http/ip_canonical.ts';
import { dispatch_with_post_commit_rollback } from '../http/pending_effects.ts';
import {
	read_role_snapshot_refusal,
	type RoleSnapshotRefusalRecorder
} from '../http/role_snapshot_refusal.ts';
import {
	type JsonrpcRequestId,
	type JsonrpcErrorObject,
	type JsonrpcErrorResponse,
	type JsonrpcResponse
} from '../http/jsonrpc.ts';
import { create_jsonrpc_error_response, create_jsonrpc_response } from '../http/jsonrpc_helpers.ts';
import {
	jsonrpc_error_messages,
	jsonrpc_error_code_to_http_status,
	http_status_to_jsonrpc_error_code,
	JSONRPC_ERROR_CODES,
	dev_only,
	to_thrown_jsonrpc_error
} from '../http/jsonrpc_errors.ts';
import {
	ERROR_AUTHENTICATION_REQUIRED,
	ERROR_INSUFFICIENT_PERMISSIONS,
	ERROR_CREDENTIAL_TYPE_REQUIRED,
	ERROR_PARAMS_NUL,
	ERROR_PARAMS_PROTO_KEY,
	ERROR_TOKEN_SCOPE_REQUIRED
} from '../http/error_schemas.ts';
import type { RateLimiter } from '../rate_limiter.ts';
import { is_public_auth, needs_actor, parse_acting, type RouteAuth } from '../http/auth_shape.ts';
import type { ActionContext, ActionHandler, RpcAction } from './action_types.ts';
import type { RequestClient } from './peer_request.ts';
import type { NotificationSender } from './notification_sender.ts';
import { create_validated_notification_sender } from '../auth/role_grant_offer_notifications.ts';
import { token_scope_admits_method, token_scope_method_capability } from '../auth/token_scope.ts';

/**
 * Per-call inputs to `perform_action`. Each transport assembles this from
 * its wire envelope + connection identity.
 */
export interface PerformActionInput {
	/** The resolved spec + handler (transport does method lookup). */
	action: RpcAction;
	/** Raw params from the wire envelope (validated by `JsonrpcRequest`, pre-`parse(spec.input, …)`). */
	raw_params: unknown;
	/** JSON-RPC request id — echoed onto the response. */
	request_id: JsonrpcRequestId;
	/**
	 * The credential the request authenticated with (`get_resolved_auth`), or
	 * `null` for anonymous. Its account is what the authorization phase
	 * resolves the acting actor against, its type and scope what the
	 * post-authorization gates read, and its type and session hash what the
	 * handler sees on `ActionContext`.
	 */
	credential: ResolvedAuth | null;
	/** Resolved client IP (`'unknown'` if upstream couldn't resolve). */
	client_ip: string;
	/** Per-request abort signal. HTTP: `RouteContext.signal`. WS: `AbortSignal.any([socket, request])`. */
	signal: AbortSignal;
	/** Send a request-scoped notification. HTTP: DEV-warn-and-drop. WS: socket-scoped. */
	notify: (method: string, params: unknown) => void;
	/** Stable per-socket id on WS; `undefined` on HTTP. */
	connection_id?: Uuid;
	/**
	 * Initiate a server→client request on the originating WS socket and await
	 * the typed reply (ActionPeer). Present only on WebSocket dispatch;
	 * `undefined` on HTTP RPC (no return socket). Handlers must handle its
	 * absence — e.g. `peer/ping` surfaces `peer_no_transport`.
	 */
	request_client?: RequestClient;
	/**
	 * Test-harness escape hatch. When set, the live authorization phase is
	 * skipped and `request_context` is used directly for post-authorization
	 * checks + handler dispatch. Production callers leave this `undefined`.
	 */
	preset?: { request_context: RequestContext | null };
}

/**
 * Per-deps inputs to `perform_action`. Each transport supplies its own
 * pool-level `Db` and rate limiters; the dispatcher wraps in a transaction
 * iff `spec.side_effects` is true.
 *
 * Pool-resilient fire-and-forget effects (audit writes) run through
 * `AppDeps.audit.emit` from the action factory's closure — the dispatcher
 * never sees the audit emitter. The bound emitter owns the pool.
 */
export interface PerformActionDeps {
	/** Pool-level DB. The dispatcher wraps in `db.transaction` for `side_effects: true` actions. */
	db: Db;
	/**
	 * Eager fire-and-forget pool-write queue, flushed by the transport's
	 * `try/finally` via `flush_pending_effects`.
	 */
	pending_effects: Array<Promise<void>>;
	/**
	 * Deferred post-commit thunks pushed via `emit_after_commit`, flushed
	 * by the transport's `try/finally` after the handler returns.
	 */
	post_commit_effects: Array<() => void | Promise<void>>;
	/** Logger threaded into `ActionContext.log`. */
	log: Logger;
	/**
	 * Threaded into `ActionContext.notification_sender` — the backend's one
	 * sender on both transports, so a send from an HTTP handler reaches the
	 * WebSocket registries. Under DEV the handler gets it wrapped in
	 * `create_validated_notification_sender`, so every send site is checked
	 * as DEV output validation checks every result.
	 */
	notification_sender: NotificationSender;
	/** Per-IP limiter (shared across transports). `null` disables. */
	action_ip_rate_limiter: RateLimiter | null;
	/** Per-account limiter (shared across transports). `null` disables. */
	action_account_rate_limiter: RateLimiter | null;
	/**
	 * Per-account mutation limiter, the `'mutation'` class's (shared across
	 * transports). `null` disables.
	 */
	action_mutation_rate_limiter: RateLimiter | null;
	/**
	 * Per-method budgets, keyed by `spec.method` (shared across transports),
	 * charged after the class limiters and on the class's key: the client
	 * IP's rate-limit key for an `'ip'` spec, the account id for an
	 * `'account'` or `'mutation'` one. Assembly refuses one on a `'both'`
	 * spec; a direct caller that passes one anyway gets the IP key. Empty
	 * turns every method budget off.
	 */
	action_method_rate_limiters: ReadonlyMap<string, RateLimiter>;
	/**
	 * Records a role snapshot refusal — the pre-commit reconfirm's, or a
	 * handler's own (`role_revoked_refusal`) — as the `role_snapshot_refused`
	 * audit row. `create_app_server` passes the audit
	 * emitter's (`create_role_snapshot_refusal_recorder`) to every endpoint it
	 * mounts; `null` records nothing.
	 */
	record_role_snapshot_refusal: RoleSnapshotRefusalRecorder | null;
}

/**
 * Discriminated result of `perform_action`. Each transport binds this to
 * its wire shape: HTTP RPC folds the error into a JSON-RPC envelope and
 * returns it as a `route_raw` result; WS sends the response
 * over the socket.
 */
export type PerformActionResult =
	{ kind: 'ok'; result: unknown } | { kind: 'error'; error: JsonrpcErrorObject; status: number };

/**
 * The shared dispatch core. Pure data — no Hono context, no socket. Each
 * transport calls into this with pre-parsed inputs and binds the result
 * to its wire shape.
 *
 * Phase order: 401 → authz → 403 → 429 → 400 → handler. On the test-preset path
 * the dispatcher skips the live authorization phase and uses the supplied
 * pre-baked context for post-authorization checks; the 401 still fires when
 * the harness omits `credential`.
 */
export const perform_action = async (
	input: PerformActionInput,
	deps: PerformActionDeps
): Promise<PerformActionResult> => {
	const {
		action,
		raw_params,
		request_id: id,
		credential,
		client_ip,
		signal,
		notify,
		connection_id,
		request_client,
		preset
	} = input;
	const {
		db,
		pending_effects,
		post_commit_effects,
		log,
		notification_sender,
		action_ip_rate_limiter,
		action_account_rate_limiter,
		action_mutation_rate_limiter,
		action_method_rate_limiters,
		record_role_snapshot_refusal
	} = deps;
	const { spec, handler } = action;
	const action_auth = spec.auth;
	const account = credential?.account ?? null;

	// step 1: pre-authorization auth — 401 short-circuit.
	const pre = check_action_auth_pre_authorization(action_auth, account?.id ?? null);
	if (pre) return error_result(pre);

	// step 2: authorization phase. `acting` reads off the raw params rather
	// than a validated field, because validation runs after the authority
	// gates. Per registry-time invariant 2,
	// `auth.actor !== 'none' ⟺ input declares acting?: ActingActor` — so the
	// selector is present on exactly the specs that need it, and step 5 is
	// what rejects a malformed one.
	let request_context: RequestContext | null = null;
	if (preset !== undefined) {
		request_context = preset.request_context;
	} else if (!is_public_auth(action_auth)) {
		// A throw here (a failed checkout or read) answers the JSON-RPC envelope
		// like a handler throw does — never escaping to the transport's REST
		// catch — so the RPC endpoint answers in its own shape, as the Rust
		// dispatcher does.
		let result: Awaited<ReturnType<typeof apply_authorization_phase>>;
		try {
			result = await apply_authorization_phase(
				{ db },
				account,
				action_auth,
				read_acting(action_auth, raw_params)
			);
		} catch (err) {
			return thrown_error_result(err, `authorization phase error: ${spec.method}`, log, signal);
		}
		if (!result.ok) {
			// an account removed since its credential was read: the dead
			// credential's 401, as the pre-authorization gate answers it
			if (result.status === 401) return error_result(unauthenticated_error());
			const { error: reason, ...rest } = result.body;
			const code = http_status_to_jsonrpc_error_code(result.status);
			return {
				kind: 'error',
				status: result.status,
				error: { code, message: reason, data: { reason, ...rest } }
			};
		}
		// `request_context: null` covers public actions and the
		// unauthenticated-optional axis; the handler sees null in either case.
		request_context = result.request_context;
	}

	// step 3: post-authorization auth — credential gate, then scope, then role.
	const post = check_action_auth_post_authorization(
		action_auth,
		request_context,
		credential,
		action.spec.method
	);
	if (post) return error_result(post);

	// step 4: rate limit — throttle-requests semantics (record on every
	// invocation, no success-reset). Same limiters shared with the WS
	// dispatcher so an attacker can't switch transports to bypass the budget.
	// Runs ahead of validation so a flood of malformed params burns the
	// budget it should, and so a throttled caller pays no schema work.
	const rate_limit = spec.rate_limit;
	if (rate_limit) {
		const ip_limiter = rate_limit === 'ip' || rate_limit === 'both' ? action_ip_rate_limiter : null;
		// the account-keyed limiter the class charges: `'mutation'` has its own
		const account_limiter =
			request_context === null
				? null
				: rate_limit === 'account' || rate_limit === 'both'
					? action_account_rate_limiter
					: rate_limit === 'mutation'
						? action_mutation_rate_limiter
						: null;
		// the method's own budget, stacked on the class's and keyed as the class
		// keys — assembly refuses one on a spec with no class or `'both'`; a
		// direct caller that passes one on `'both'` gets the IP bucket, as the
		// Rust twin keys it
		const method_limiter = action_method_rate_limiters.get(spec.method) ?? null;
		const method_ip_limiter = rate_limit === 'ip' || rate_limit === 'both' ? method_limiter : null;
		const method_account_limiter =
			request_context !== null && (rate_limit === 'account' || rate_limit === 'mutation')
				? method_limiter
				: null;
		const account_key = request_context?.account.id ?? '';
		// keyed by the address's rate-limit key (an IPv6 client's /64); the
		// audit trail keeps `client_ip` whole
		const ip_key = ip_limiter || method_ip_limiter ? rate_limit_ip_key(client_ip) : '';
		// every axis is checked before any records, so a refusal charges none:
		// the class IP, the class account, then the method
		if (ip_limiter) {
			const result = ip_limiter.check(ip_key);
			if (!result.allowed) return rate_limited_result(result.retry_after);
		}
		if (account_limiter) {
			const result = account_limiter.check(account_key);
			if (!result.allowed) return rate_limited_result(result.retry_after);
		}
		if (method_ip_limiter) {
			const result = method_ip_limiter.check(ip_key);
			if (!result.allowed) return rate_limited_result(result.retry_after);
		}
		if (method_account_limiter) {
			const result = method_account_limiter.check(account_key);
			if (!result.allowed) return rate_limited_result(result.retry_after);
		}
		if (ip_limiter) ip_limiter.record(ip_key);
		if (account_limiter) account_limiter.record(account_key);
		if (method_ip_limiter) method_ip_limiter.record(ip_key);
		if (method_account_limiter) method_account_limiter.record(account_key);
	}

	// step 5: validate params. JSON-RPC 2.0 §4.2 forbids `params: null`;
	// registration sites reject null-schema inputs. Empty-body convention
	// (`raw_params ?? {}`) lets all-optional-object methods omit `params`;
	// a void input reads every empty shape as the no-arg call — see
	// `to_input_params`.
	//
	// One walk of object params refuses, on every input and ahead of the
	// schema, an own `__proto__` key anywhere (a loose schema passes it
	// through, so a schema alone would store it — a sink for any client that
	// copies the value back with plain assignment), then U+0000 in any string
	// or key (Postgres refuses it in `text` and `jsonb`, so the write would
	// 500). Only an object is walked, so a non-object `params` is the schema's
	// refusal, as the Rust twin's shape check answers it ahead of its walk.
	if (typeof raw_params === 'object' && raw_params !== null && !Array.isArray(raw_params)) {
		const scan = scan_json_value(raw_params);
		if (scan.proto_key) {
			return error_result(
				jsonrpc_error_messages.invalid_params('invalid params', { reason: ERROR_PARAMS_PROTO_KEY })
			);
		}
		if (scan.nul) {
			return error_result(
				jsonrpc_error_messages.invalid_params('invalid params', { reason: ERROR_PARAMS_NUL })
			);
		}
	}
	const params = to_input_params(spec.input, raw_params);
	const parse_result = parse(spec.input, params);
	if (!parse_result.ok) {
		return error_result(to_invalid_params_error(spec.input, parse_result.issues, params));
	}
	const validated_input = parse_result.value;

	// step 6: dispatch — transaction for mutations, pool for reads.
	const use_transaction = spec.side_effects;

	// the reconfirm's own failure, when it is what the dispatch threw
	let reconfirm_failure: object | null = null;
	const execute = async (effective_db: Db): Promise<PerformActionResult> => {
		const action_context: ActionContext = {
			auth: request_context,
			request_id: id,
			connection_id,
			// never beside an open transaction: a silent client would hold its
			// connection and row locks until the request times out
			request_client: use_transaction ? undefined : request_client,
			db: effective_db,
			pending_effects,
			post_commit_effects,
			client_ip,
			credential_type: credential?.credential_type ?? null,
			session_hash: resolved_auth_session_hash(credential),
			log,
			notify,
			notification_sender: create_validated_notification_sender(notification_sender, log),
			signal
		};

		const output = await (handler as ActionHandler)(validated_input, action_context);

		// the role snapshot reconfirmed, last before the commit — a grant
		// the request was authorized on and revoked since refuses, and the throw
		// rolls the handler's writes back (`confirm_role_grants_active`); a test
		// harness's preset context (`preset`) names grants no row backs, so it
		// is not reconfirmed
		if (use_transaction && preset === undefined) {
			try {
				await confirm_role_grants_active({ db: effective_db }, request_context);
			} catch (err) {
				// the read's own failure (a deadlock's victim, a lost connection) is
				// logged under the reconfirm's name, as the Rust spine logs it; a
				// refusal is a JSON-RPC error, answered and not logged
				if (typeof err === 'object' && err !== null) reconfirm_failure = err;
				throw err;
			}
		}

		// DEV-only output validation — logs on mismatch, never throws.
		if (DEV) {
			const output_result = parse(spec.output, output);
			if (!output_result.ok) {
				log.error(`action output schema mismatch: ${spec.method}`, output_result.issues);
			}
		}

		return { kind: 'ok', result: output };
	};

	// Dispatch — transaction for mutations, pool for reads. Wrapped so a thrown
	// handler discards the post-commit effects it queued (`emit_after_commit`):
	// its transaction rolled back, so those effects must not announce state that
	// never committed. The eager `pending_effects` queue survives rollback
	// (attempt audits). A failed commit step keeps the revocation closes it
	// queued. See `dispatch_with_post_commit_rollback` (canonical contract) and
	// docs/security.md §"Post-commit WS fan-out".
	try {
		return await dispatch_with_post_commit_rollback(
			post_commit_effects,
			() => (use_transaction ? db.transaction((tx) => execute(tx)) : execute(db)),
			{ log, label: spec.method }
		);
	} catch (err) {
		// a role snapshot refusal — the reconfirm's above, or a handler's per-site
		// re-read (`role_revoked_refusal`) — recorded on the pool, the one row it
		// leaves: its success rows rolled back with its writes
		const refusal = read_role_snapshot_refusal(err);
		if (refusal) {
			record_role_snapshot_refusal?.(
				{ db, pending_effects, post_commit_effects },
				refusal,
				{ surface: 'action', name: spec.method },
				client_ip
			);
		}
		const context =
			err === reconfirm_failure
				? `role snapshot reconfirm: ${spec.method}`
				: `unhandled action handler error: ${spec.method}`;
		return thrown_error_result(err, context, log, signal);
	}
};

/**
 * The dispatcher's answer to a thrown value: the JSON-RPC error it carries
 * (`to_thrown_jsonrpc_error` — a `ThrownJsonrpcError` from any copy of
 * fuz_app, or an unavailable database's `service_unavailable`); else, once the
 * request's `signal` has aborted, `request_cancelled`, since nobody is waiting
 * on the answer; else a logged, masked `internal_error`.
 *
 * A throw after the abort is logged by what it is. The cancellation itself
 * (`is_cancellation`: the signal's own reason, or an `AbortError`) is the
 * handler bailing as it should, at debug. Any other throw may be a genuine
 * fault that happened to land after the cancel, so it is logged at warn:
 * visible, but not an error line, since its caller has gone. A handler that
 * bails on a cancel throws the cancellation (`ctx.signal.throwIfAborted()`) or
 * `jsonrpc_errors.request_cancelled`.
 *
 * **Twin difference:** the Rust dispatcher answers a handler's `Err` as it is,
 * so a Rust handler that returns `internal_error` after its cancel answers
 * `internal_error`, logged at error where it was built (`actions/CLAUDE.md`
 * §Errors).
 */
const thrown_error_result = (
	err: unknown,
	context: string,
	log: Logger,
	signal: AbortSignal
): PerformActionResult => {
	const thrown = to_thrown_jsonrpc_error(err);
	if (thrown) {
		// the server's to see, though the caller gets the 503
		if (is_service_unavailable_error(err)) log_service_unavailable(log, err, context);
		return {
			kind: 'error',
			status: jsonrpc_error_code_to_http_status(thrown.code),
			error: thrown
		};
	}
	if (signal.aborted) {
		if (is_cancellation(err, signal)) {
			log.debug(`${context}: the request was cancelled`, err);
		} else {
			log.warn(`${context} after its request was cancelled`, err);
		}
		return error_result(jsonrpc_error_messages.request_cancelled());
	}
	log.error(context, err);
	// Raw exception messages can leak internals (paths, SQL, secrets in a
	// message) — surface them only in development; production falls back to
	// the generic `internal_error` default. Same gate as the validation-issue redaction.
	return error_result(
		jsonrpc_error_messages.internal_error(
			dev_only(() => (err instanceof Error ? err.message : undefined))
		)
	);
};

/**
 * The `invalid_params` error an input validation failure answers: the generic
 * `invalid params` message, `data.reason` when the field the first issue lands
 * on declares an `invalid_reason` and no issue sits on the input itself
 * (`resolve_issues_invalid_reason`), and the issues as `WireIssue`s under
 * DEV only (`dev_only`). With no declared reason, production sends no `data` at
 * all.
 *
 * @param input - the action's input schema
 * @param issues - the failed parse's issues, in the parse's order
 * @param params - the value that was parsed
 * @returns the JSON-RPC error object
 */
export const to_invalid_params_error = (
	input: AnySchema,
	issues: ReadonlyArray<SchemaIssue>,
	params: unknown
): JsonrpcErrorObject => {
	const reason = resolve_issues_invalid_reason(input, issues, params);
	const issues_data = dev_only(() => ({ issues: to_wire_issues(issues) }));
	return jsonrpc_error_messages.invalid_params(
		'invalid params',
		reason === undefined ? issues_data : { reason, ...issues_data }
	);
};

/**
 * Whether a throw is the request's cancellation itself: the aborted signal's
 * own reason (what `signal.throwIfAborted()` and a `fetch` given the signal
 * reject with), or any `AbortError` (a `DOMException` from an API that names
 * no reason).
 */
const is_cancellation = (err: unknown, signal: AbortSignal): boolean =>
	err === signal.reason ||
	(typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError');

const error_result = (error: JsonrpcErrorObject): PerformActionResult => ({
	kind: 'error',
	error,
	status: jsonrpc_error_code_to_http_status(error.code)
});

const rate_limited_result = (retry_after: number): PerformActionResult => {
	const error = jsonrpc_error_messages.rate_limited('rate limited', { retry_after });
	return {
		kind: 'error',
		error,
		status: jsonrpc_error_code_to_http_status(JSONRPC_ERROR_CODES.rate_limited)
	};
};

/**
 * Read the `acting` actor selector off the raw params for the authorization
 * phase.
 *
 * Consulted only when the spec declares an actor axis; `parse_acting` owns
 * what counts as a selector and why a malformed one reads as omitted.
 *
 * @param auth - the spec's auth shape; no actor axis means no selector
 * @param raw_params - the request's unvalidated params
 * @returns the actor id, or `undefined` when absent, malformed, or unwanted
 */
const read_acting = (auth: RouteAuth, raw_params: unknown): string | undefined => {
	if (!needs_actor(auth)) return undefined;
	if (typeof raw_params !== 'object' || raw_params === null) return undefined;
	return parse_acting((raw_params as { acting?: unknown }).acting);
};

/**
 * Pre-authorization auth gate — fires before the authorization phase so
 * missing credentials short-circuit with `unauthenticated`.
 *
 * 401 fires when `auth.account === 'required'` (or `auth.actor === 'required'`,
 * since registry-time invariant 3 forbids accountless actors in v1) and
 * no account is on the request. `'optional'` axes pass through — the
 * authorization phase decides based on whatever the credential supports.
 */
const check_action_auth_pre_authorization = (
	auth: RouteAuth,
	account_id: string | null
): JsonrpcErrorObject | null => {
	if (auth.account === 'required' || auth.actor === 'required') {
		if (account_id == null) return unauthenticated_error();
	}
	return null;
};

/**
 * The dead or missing credential's 401. Carries the reason on
 * `error.data.reason` (symmetric with the 403 credential / role gates) so a
 * 401 can be asserted on reason, not just status. The reason is generic — it
 * leaks nothing about whether a credential was present or what the route
 * demanded.
 */
const unauthenticated_error = (): JsonrpcErrorObject =>
	jsonrpc_error_messages.unauthenticated('unauthenticated', {
		reason: ERROR_AUTHENTICATION_REQUIRED
	});

/**
 * The credential-type 403 — one builder, so the dispatcher's gate below and a
 * handler that gates a credential channel on its input (`account_delete`'s
 * self path) emit a byte-identical error. Twin of the Rust
 * `fuz_auth::credential_type_required`.
 *
 * @param required_credential_types - the channels that would be admitted
 * @returns the `forbidden` error object with reason `credential_type_required`
 */
export const credential_type_required_error = (
	required_credential_types: ReadonlyArray<string>
): JsonrpcErrorObject =>
	jsonrpc_error_messages.forbidden('forbidden', {
		reason: ERROR_CREDENTIAL_TYPE_REQUIRED,
		required_credential_types
	});

/**
 * Post-authorization auth gate — fires after the authorization phase
 * resolved the actor + role_grants. Enforces `auth.credential_types` and
 * `auth.roles`.
 *
 * ## Gate order: credential → scope → role
 *
 * **Credential first** because it is the coarser fact ("this channel may never
 * call me" outranks "this token may not"), because it preserves every existing
 * wire assertion — a session-only spec called over bearer keeps returning
 * `ERROR_CREDENTIAL_TYPE_REQUIRED` — and because it leaks less: telling a
 * bearer caller "your token lacks `rpc:X`" on an endpoint no bearer may ever
 * reach confirms the endpoint to a channel that should not learn it.
 *
 * **Scope second**, before the role gate, because scope is a fact about the
 * credential decided without a DB read, while the role gate reads the resolved
 * actor's grants. Coarse → fine, and an under-scoped token learns nothing about
 * the deployment's role structure. The scope is `null` only for the
 * anonymous caller, who has no credential to narrow.
 *
 * **Role gate third**: if the spec declares any roles and the actor doesn't hold
 * one globally, emit `ERROR_INSUFFICIENT_PERMISSIONS` 403 with `required_roles`
 * (the multi-role disjunction).
 */
const check_action_auth_post_authorization = (
	auth: RouteAuth,
	request_context: RequestContext | null,
	credential: ResolvedAuth | null,
	method: string
): JsonrpcErrorObject | null => {
	if (auth.credential_types?.length) {
		if (!credential || !auth.credential_types.includes(credential.credential_type)) {
			return credential_type_required_error(auth.credential_types);
		}
	}
	// Token-scope gate — second of three. See the doc comment for why the order
	// is credential → scope → role.
	const token_scope = resolved_auth_scope(credential);
	if (token_scope !== null && !token_scope_admits_method(token_scope, method)) {
		return jsonrpc_error_messages.forbidden('forbidden', {
			reason: ERROR_TOKEN_SCOPE_REQUIRED,
			required_scope: token_scope_method_capability(method)
		});
	}
	if (auth.roles?.length) {
		if (!has_any_scoped_role(request_context, auth.roles, null)) {
			return jsonrpc_error_messages.forbidden('forbidden', {
				reason: ERROR_INSUFFICIENT_PERMISSIONS,
				required_roles: auth.roles
			});
		}
	}
	return null;
};

/**
 * Build a JSON-RPC response envelope from a `PerformActionResult` for
 * transports that wire over the JSON-RPC 2.0 message shape (HTTP RPC + WS).
 */
const perform_action_result_to_envelope = (
	id: JsonrpcRequestId,
	result: PerformActionResult
): JsonrpcResponse | JsonrpcErrorResponse =>
	result.kind === 'ok'
		? // `undefined` has no JSON form, and would drop the `result` key a success needs
			create_jsonrpc_response(id, result.result ?? null)
		: create_jsonrpc_error_response(id, result.error);

/** A `PerformActionResult` serialized for the wire: the JSON body and its HTTP status. */
export interface SerializedActionResult {
	body: string;
	/** `200` for a result, the error's status otherwise. WS ignores it. */
	status: number;
}

/**
 * Serialize a `PerformActionResult` to its JSON-RPC envelope text — the one
 * step HTTP RPC and WS share after `perform_action` returns.
 *
 * A result that cannot be serialized (a `bigint`, a cycle) answers
 * `internal_error` rather than throwing. By then the action has committed, so
 * a throw would cost its effects: over HTTP the route wrapper reads it as a
 * rollback and discards `post_commit_effects` (a revocation's connection
 * closes among them); over WS the adapter does not await the frame handler, so
 * the rejection is unhandled and the caller gets no reply to a request that
 * did run.
 *
 * @param id - the request id the envelope echoes
 * @param result - what `perform_action` returned
 * @param method - the action method, for the log line
 * @param log - where a serialization failure is logged
 * @returns the envelope text and the HTTP status to send it with
 */
export const serialize_action_result = (
	id: JsonrpcRequestId,
	result: PerformActionResult,
	method: string,
	log: Logger
): SerializedActionResult => {
	const status = result.kind === 'error' ? result.status : 200;
	try {
		return { body: JSON.stringify(perform_action_result_to_envelope(id, result)), status };
	} catch (error) {
		log.error(`action result is not serializable: ${method}`, error);
		return {
			body: JSON.stringify(
				create_jsonrpc_error_response(
					id,
					jsonrpc_error_messages.internal_error(
						dev_only(() => (error instanceof Error ? error.message : undefined))
					)
				)
			),
			status: jsonrpc_error_code_to_http_status(JSONRPC_ERROR_CODES.internal_error)
		};
	}
};
