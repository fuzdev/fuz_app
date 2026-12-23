import '../assert_dev_env.ts';

/**
 * The conformance case: one request and the response it must get, as data, for
 * the cross-backend behavioral and security suite.
 *
 * `describe_conformance_table_tests` runs the same cases in-process and against
 * a spawned backend. A case names a `method`, and the runner takes the schema
 * its success output must match from the live action spec or `RouteSpec`.
 *
 * The table is for single-request matrices, such as credential gates, privilege
 * gates, IDOR masks and validation. A flow of several steps is written
 * imperatively in its own `describe_*` suite: cases have no setup step, by design.
 *
 * @module
 */

import type { JsonrpcErrorCode } from '../../http/jsonrpc.ts';
import type { XfailMarker } from './xfail.ts';
import type { SessionCookieEffect } from './session_cookie_effect.ts';

/**
 * Who a case's request is sent as. `resolve_conformance_principal` turns each
 * into a transport and headers, so a case never mints a credential itself.
 *
 * A well-shaped daemon or API token is sent with no `Origin`, which would get it
 * discarded as a browser's. `daemon_browser` and `bearer_browser` send one for that.
 *
 * Live accounts:
 *
 * - `keeper` — the per-test keeper (`ROLE_KEEPER` and `ROLE_ADMIN`) by session.
 * - `daemon` — the keeper by daemon token.
 * - `token` — the keeper by API token.
 * - `scoped_token` — the keeper by an API token whose scope admits only
 *   `SCOPED_TOKEN_ADMITTED_METHOD`.
 * - `fresh_non_admin` — a new account with no roles, by session.
 * - `role_holder` — a seeded `extra_accounts` account holding some role, by
 *   session, named in `ConformancePrincipalConfig.role_holder`.
 * - `wrong_role` — the same for an account whose role isn't the one a method
 *   requires, named in `ConformancePrincipalConfig.wrong_role`.
 *
 * A daemon token that is discarded, beside the keeper's live session cookie. The
 * request authenticates by session, so a daemon-only method answers 403
 * `credential_type_required`, not 401:
 *
 * - `invalid_daemon` — a malformed token.
 * - `daemon_browser` — the valid token, with an `Origin`.
 *
 * No usable credential, on a fresh cookie jar, so the request arrives anonymous:
 *
 * - `anonymous` — no credential.
 * - `bearer_browser` — the keeper's valid API token with an `Origin`, so it is
 *   discarded. On a REST row in-process no `Origin` is sent, and the token
 *   authenticates.
 * - `malformed_bearer` — the keeper's API token short of its last character. It
 *   fails the shape check before any database work.
 * - `tampered_cookie` — the keeper's session cookie with a well-shaped but wrong
 *   signature. The response also clears the cookie, so a refusal is
 *   `expect.set_cookie: 'clear'`.
 * - `wrong_daemon` — a well-shaped daemon token that isn't the server's.
 * - `unknown_bearer` — a well-shaped API token that matches no row.
 * - `revoked_session` — a session cookie that verifies, whose row was revoked.
 *   The cookie isn't cleared.
 * - `expired_session` — a session cookie that verifies, whose row has expired.
 * - `revoked_token` — an API token since revoked.
 * - `expired_token` — an API token whose row has expired.
 */
export type ConformancePrincipal =
	| 'keeper'
	| 'daemon'
	| 'invalid_daemon'
	| 'daemon_browser'
	| 'token'
	| 'bearer_browser'
	| 'malformed_bearer'
	| 'scoped_token'
	| 'anonymous'
	| 'fresh_non_admin'
	| 'role_holder'
	| 'wrong_role'
	| 'expired_session'
	| 'tampered_cookie'
	| 'wrong_daemon'
	| 'unknown_bearer'
	| 'revoked_session'
	| 'revoked_token'
	| 'expired_token';

/**
 * The one RPC method the `scoped_token` principal's token admits. A case naming
 * any other method that admits an API token gets the scope refusal, once its
 * actor resolves (`acting`).
 *
 * It has to stay the method `assert_credential_authenticates` sends
 * (`account_verify_action_spec`), or the minted token fails its liveness check.
 */
export const SCOPED_TOKEN_ADMITTED_METHOD = 'account_verify';

/**
 * Which actor's id the runner writes into a case's `params.acting`. The ids exist
 * only once a fixture has seeded them, so a case names the actor by its relation
 * to the fixture:
 *
 * - `principal` — the actor of the account the principal authenticates as: the
 *   keeper's bootstrap actor, or the other account's one actor. A row that binds
 *   it holds whether the keeper has one actor or several. Throws for a principal
 *   that arrives anonymous.
 * - `extra_actor` — the keeper's first seeded extra actor, which holds none of
 *   the keeper's roles. Throws when the setup declares no `extra_actors`.
 * - `keeper_actor` — the keeper's bootstrap actor whatever the principal, so a
 *   principal on another account names a real actor that isn't its own.
 */
export type ConformanceActingBinding = 'principal' | 'extra_actor' | 'keeper_actor';

export interface ConformanceCaseRequest {
	/**
	 * RPC method name (e.g. `admin_account_list`) or a REST auth-route suffix
	 * (e.g. `/login`), told apart by the leading `/`.
	 */
	method: string;
	/**
	 * RPC params, or a REST body, which a `GET` drops. Never checked against the
	 * input schema, so a case can send invalid ones.
	 *
	 * An RPC `null` is sent as omitted. `params_json: 'null'` sends one.
	 */
	params?: unknown;
	/**
	 * RPC params as raw JSON text, sent verbatim in place of `params` — for a
	 * spelling `JSON.stringify` loses (`5.0`, `1e1`, `-0`). Exclusive with
	 * `params` and `acting`; RPC methods only.
	 */
	params_json?: string;
	as: ConformancePrincipal;
	/**
	 * Sets `params.acting` to the id of the named actor when the case runs.
	 * `params` must be an object without `acting`, or omitted.
	 */
	acting?: ConformanceActingBinding;
	/**
	 * The HTTP verb. An RPC method with `side_effects: true` answers `GET` with 400
	 * `invalid_request`.
	 *
	 * @default 'POST'
	 */
	verb?: 'POST' | 'GET';
}

export interface ConformanceCaseExpectation {
	/**
	 * The HTTP status. On the WS leg, the one the HTTP binding would answer for the
	 * frame's outcome (`ConformanceCaseResponse`).
	 */
	status: number;
	/**
	 * The JSON-RPC `error.code` an RPC error must carry. Omitted, it is the one
	 * `http_status_to_jsonrpc_error_code` gives for `status`. Several codes share a
	 * status, so a refusal under another names it here, such as `invalid_request` at
	 * 400 or `method_not_found` at 404. A REST row setting it is refused at collection.
	 */
	error_code?: JsonrpcErrorCode;
	/**
	 * The reason a refusal must carry: an RPC error's `data.reason`, or a REST body's
	 * `error`. Pass the exported `ERROR_*` constant, not a literal. Omitted, it isn't
	 * asserted. On a 2xx row it is ignored.
	 *
	 * `null` means an RPC error with no `data.reason`, such as a handler's bare
	 * `forbidden`. A REST row setting `null` is refused at collection.
	 */
	error_reason?: string | null;
	/**
	 * What the response does to the session cookie, read off its `Set-Cookie` lines.
	 * Omitted means `'none'`, which the HTTP legs assert too. A row naming any other
	 * effect is no WS case (`is_ws_conformance_case`).
	 *
	 * `'set'` and `'clear_then_set'` are refused at collection on a row whose status
	 * isn't 2xx, since no refusal may mint a session cookie.
	 */
	set_cookie?: SessionCookieEffect;
	/**
	 * Fields the response must carry, each deep-equal to the value here. They are
	 * read off an RPC success's `result`, an RPC error's `error.data`, or a REST
	 * body.
	 */
	fields?: Record<string, unknown>;
	/**
	 * Field names that must not appear at any depth of the response body, such as
	 * `password_hash`. An answer with nothing in it passes, a list with no rows
	 * included, so use a request that always answers a row.
	 */
	absent_fields?: Array<string>;
	/**
	 * Headers the response must carry, by case-insensitive name: a string must
	 * equal the value exactly, and `null` means absent. Every HTTP row already
	 * checks that the `FINGERPRINT_HEADERS` are absent. A row naming a string value
	 * is no WS case (`is_ws_conformance_case`).
	 */
	headers?: Record<string, string | null>;
	/**
	 * Names a group of cases a prober must not be able to tell apart, such as a
	 * wrong password and an unknown account. Once the cases have run, every member
	 * must have answered the same status and a deep-equal parsed body. Headers
	 * aren't compared, nor the order of keys.
	 *
	 * A group with fewer than two answers to compare fails. The WS leg first drops
	 * a group with fewer than two cases it can run (`is_ws_conformance_case`).
	 */
	equivalence_group?: string;
}

export interface ConformanceCase {
	/** What the case asserts, used as the test label. */
	name: string;
	request: ConformanceCaseRequest;
	expect: ConformanceCaseExpectation;
	/**
	 * Printed after `name` in the test label. A security case cites the public
	 * fuz_app doc that states the property, and nothing checks the citation.
	 */
	note?: string;
	/**
	 * Marks a gap deferred by design. The case then passes only while it fails the
	 * way the marker says (`xfail_until`). An in-scope gap gets no marker.
	 */
	xfail?: XfailMarker;
}
