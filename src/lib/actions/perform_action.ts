/**
 * The dispatch core that HTTP RPC and WebSocket share: `perform_action` runs one
 * call of an action, and `serialize_action_result` writes its answer. Neither
 * touches a Hono context or a socket.
 *
 * The steps, in order, each of which can end the call with its error:
 *
 * 1. **Pre-authorization auth (401)** — refuses an anonymous caller where the
 *    spec requires an account or an actor.
 * 2. **Authorization phase** — unless the action is public, resolves the request
 *    context: the account and, where the spec has an actor axis, the acting
 *    actor and its role grants (`apply_authorization_phase`). The `acting`
 *    selector is read off the raw params, since validation comes later.
 * 3. **Post-authorization auth (403)** — the credential's type, then its scope,
 *    then the actor's roles.
 * 4. **Rate limit (429)** — the limiters of the spec's `rate_limit` class, then
 *    the method's own budget. A refusal here or in an earlier step charges
 *    nothing. A call that passes is charged whatever its outcome.
 * 5. **Validate params (400)** — object `params` are refused for an own
 *    `__proto__` key (`ERROR_PARAMS_PROTO_KEY`) or U+0000 in a string or key
 *    (`ERROR_PARAMS_NUL`) at any depth, then `spec.input` parses them.
 * 6. **Dispatch** — the handler runs in a transaction when `spec.side_effects`,
 *    else on the pool. A throw rolls the transaction back. Under DEV, an output
 *    that doesn't match `spec.output` is logged as an error and still sent.
 * 7. **Role snapshot reconfirm (403)** — in a transaction, after the handler
 *    returns and before the commit, every grant of the request context must
 *    still stand, else the transaction rolls back (`confirm_role_grants_active`,
 *    which lets the request's own revoke stand).
 *
 * Validation comes after the authority gates, so a caller they refuse never learns
 * the input's shape from a parse error. It comes after the rate limit so that a
 * flood of malformed params is charged, and a throttled caller costs no schema
 * work.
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
	ERROR_NO_ACTORS_ON_ACCOUNT,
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

/** One call's inputs to `perform_action`, which each transport assembles. */
export interface PerformActionInput {
	/** The resolved spec + handler (transport does method lookup). */
	action: RpcAction;
	/** The call's `params`, not yet validated: over an HTTP `GET`, any JSON value. */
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
	/**
	 * Send a request-scoped notification. HTTP drops it, with a warning under DEV.
	 * WS sends it to the call's socket.
	 */
	notify: (method: string, params: unknown) => void;
	/** Stable per-socket id on WS; `undefined` on HTTP. */
	connection_id?: Uuid;
	/**
	 * Initiate a server→client request on the originating WS socket and await
	 * the reply (ActionPeer). `undefined` on HTTP RPC, which has no return socket.
	 * Withheld from the handler of a `side_effects: true` action
	 * (`ActionContext.request_client`).
	 */
	request_client?: RequestClient;
	/**
	 * Test-harness escape hatch, which production callers leave `undefined`. When
	 * set, `request_context` is used as given: the authorization phase and the role
	 * snapshot reconfirm are skipped. Every gate still runs, and the 401,
	 * credential-type and scope ones read `credential`.
	 */
	preset?: { request_context: RequestContext | null };
}

/**
 * What a mount hands to every call it dispatches: the action limiters, the
 * notification sender, and the recorder of role snapshot refusals. Pass every mount
 * of one server the same values, or a caller gets a second budget by switching
 * transports. `create_app_server` does, for the endpoints it mounts.
 *
 * Every field is required, so a mount that throttles, sends or records nothing says so.
 */
export interface ActionDispatchDeps {
	/**
	 * The limiter for actions whose spec has `rate_limit: 'ip'` or `'both'`: one budget
	 * per client address (`rate_limit_ip_key`), which those actions share. `null` turns
	 * it off.
	 */
	action_ip_rate_limiter: RateLimiter | null;
	/**
	 * The limiter for actions whose spec has `rate_limit: 'account'` or `'both'`: one
	 * budget per account id, which those actions and every actor of the account share.
	 * `null` turns it off.
	 */
	action_account_rate_limiter: RateLimiter | null;
	/**
	 * The limiter for actions whose spec has `rate_limit: 'mutation'`, the content
	 * writes: one budget per account id, apart from the `'account'` one. `null` turns
	 * it off.
	 */
	action_mutation_rate_limiter: RateLimiter | null;
	/**
	 * Budgets for single methods, keyed by `spec.method`, each charged after the limiter
	 * its spec's `rate_limit` names and on the same key. A `'both'` spec charges its entry
	 * by client address alone, and a spec with no `rate_limit` never charges one.
	 * `create_app_server` refuses a budget on either. An empty map is none.
	 */
	action_method_rate_limiters: ReadonlyMap<string, RateLimiter>;
	/**
	 * What every handler's `ctx.notification_sender` sends through. Pass the backend's
	 * (`AppDeps.notification_sender`), which reaches every WebSocket registry added to it,
	 * so that a send from an HTTP handler reaches them too. `noop_notification_sender`
	 * sends nothing.
	 */
	notification_sender: NotificationSender;
	/**
	 * Writes the `role_snapshot_refused` audit row of a call refused with
	 * `role_revoked_refusal`, whether the check before the commit threw it
	 * (`confirm_role_grants_active`) or a handler did.
	 * `create_role_snapshot_refusal_recorder` makes the audit emitter's. `null` records
	 * nothing.
	 */
	record_role_snapshot_refusal: RoleSnapshotRefusalRecorder | null;
}

/** What `perform_action` runs a call with: the mount's `ActionDispatchDeps`, the database, and the request's effect queues. */
export interface PerformActionDeps extends ActionDispatchDeps {
	/** Pool-level DB. The dispatcher wraps in `db.transaction` for `side_effects: true` actions. */
	db: Db;
	/**
	 * Writes already in flight outside the call's transaction. The transport
	 * flushes this and `post_commit_effects` once the call is over
	 * (`flush_request_effects`).
	 */
	pending_effects: Array<Promise<void>>;
	/**
	 * Thunks deferred until after the commit (`emit_after_commit`,
	 * `emit_revocation`). What the call queued is dropped when it fails, except
	 * its revocations when the commit step is what failed.
	 */
	post_commit_effects: Array<() => void | Promise<void>>;
	/** Logger threaded into `ActionContext.log`. */
	log: Logger;
}

/**
 * What `perform_action` answers: the handler's output, or the error with its
 * HTTP status. `serialize_action_result` writes it as a JSON-RPC response.
 */
export type PerformActionResult =
	{ kind: 'ok'; result: unknown } | { kind: 'error'; error: JsonrpcErrorObject; status: number };

/**
 * Run one call of an action: 401 → authorization → 403 → 429 → 400 → handler
 * (module doc). A throw by the handler or the database is answered as an error,
 * not rethrown.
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

	// step 2: authorization phase. Per registry-time invariant 2,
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
			if (reason === ERROR_NO_ACTORS_ON_ACCOUNT) {
				log.error('account has no active actors', { account_id: account?.id });
			}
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

	// step 4: rate limit, with no reset on success. Both transports share the
	// limiters, so an attacker can't switch transports to bypass the budget.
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
		// the method's own budget, keyed as the class keys
		// (`action_method_rate_limiters`)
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

		// the role snapshot reconfirmed, last before the commit — a grant the
		// request was authorized on that no longer stands refuses, and the throw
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

	// a handler's throw drops the post-commit effects it queued
	// (`dispatch_with_post_commit_rollback`); `pending_effects` survives it
	// (attempt audits)
	try {
		return await dispatch_with_post_commit_rollback(
			post_commit_effects,
			() => (use_transaction ? db.transaction((tx) => execute(tx)) : execute(db)),
			{ log, label: spec.method }
		);
	} catch (err) {
		// a role snapshot refusal — the reconfirm's above, or a handler's per-site
		// re-read (`role_revoked_refusal`) — recorded on the pool, out of reach of
		// the rollback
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
 * (`to_thrown_jsonrpc_error`), logged for an `internal_error` or a server that is
 * unavailable for now, and for no other code; else, once the request's `signal`
 * has aborted, `request_cancelled`, since nobody is waiting on the answer; else a
 * logged, masked `internal_error`.
 *
 * A throw with no JSON-RPC error, after the abort, is logged by what it is. The cancellation itself
 * (`is_cancellation`) is the handler bailing as it should, at debug. Any other
 * throw may be a genuine fault that happened to land after the cancel, so it is
 * logged at warn: visible, but not an error line, since its caller has gone. A
 * handler that bails on a cancel throws the cancellation
 * (`ctx.signal.throwIfAborted()`) or `jsonrpc_errors.request_cancelled`.
 *
 * **Twin difference:** the Rust dispatcher answers a handler's `Err` as it is,
 * so a Rust handler that returns `internal_error` after its cancel answers
 * `internal_error`, logged at error where it was built. To bail on a cancel, it
 * returns `request_cancelled` itself.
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
		else if (thrown.code === JSONRPC_ERROR_CODES.internal_error) log.error(context, err);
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
 * The `invalid_params` error for a failed input parse. `data.reason` is the
 * `invalid_reason` the input declares for the failure, if any
 * (`resolve_issues_invalid_reason`). Under DEV, `data.issues` holds the issues.
 * With no reason, production sends no `data`.
 *
 * @param input - the action's input schema
 * @param issues - the failed parse's issues, in the parse's order
 * @param params - the value that was parsed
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
 * since registry-time invariant 3 forbids accountless actors) and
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
 * The dead or missing credential's 401 — one builder, so the dispatcher's gate
 * and a handler that finds its caller's account gone emit a byte-identical
 * error. Its `data.reason` lets a 401 be asserted on reason, not just status,
 * and leaks nothing about whether a credential was present or what the route
 * demanded. Twin of the Rust `fuz_http::unauthenticated`.
 *
 * @returns the `unauthenticated` error object with reason `authentication_required`
 */
export const unauthenticated_error = (): JsonrpcErrorObject =>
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
 * Post-authorization auth gate: the credential's type, then its token scope,
 * then the actor's roles, each refusal a 403 with its own `data.reason`. Any one
 * of `auth.roles` passes, held globally.
 *
 * The order runs from coarse to fine: a bearer caller of a session-only method
 * isn't told which scope it lacks, and an under-scoped token isn't told the
 * required roles.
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
 * A result that cannot be serialized (a `bigint`, a cycle, a function) is logged and answers
 * `internal_error` rather than throwing. By then the action has committed. A
 * throw over HTTP would discard its `post_commit_effects` (a revocation's
 * connection closes among them), and over WS would leave the request with no
 * reply.
 *
 * An `undefined` result is sent as `null`.
 */
export const serialize_action_result = (
	id: JsonrpcRequestId,
	result: PerformActionResult,
	method: string,
	log: Logger
): SerializedActionResult => {
	const status = result.kind === 'error' ? result.status : 200;
	try {
		const body = JSON.stringify(perform_action_result_to_envelope(id, result));
		// `JSON.stringify` drops a `result` with no JSON form, such as a function, without throwing
		if (result.kind === 'ok' && body === JSON.stringify(create_jsonrpc_response(id, undefined))) {
			throw new Error('the result has no JSON form');
		}
		return { body, status };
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
