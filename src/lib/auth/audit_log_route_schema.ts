/**
 * The wire schemas and route shape of the audit-log SSE stream, apart from the
 * handler, so a cross-process test suite can build the route surface without
 * importing it. `auth/audit_log_routes.ts` attaches the handler.
 *
 * @module
 */

import { literal, object, type Infer, type Schema } from '@fuzdev/fuz_schema/schema.ts';

import { define_route_shape, type RouteShape } from '../http/route_spec.ts';
import { ActingActor } from '../primitive_schemas.ts';
import type { BuiltinCredentialType } from './credential_type_schema.ts';
import { ROLE_ADMIN } from './role_schema.ts';

/**
 * Query schema for the audit-log SSE route. It refuses unknown keys, and
 * multi-actor admins pass `?acting=<uuid>`.
 */
export const AuditStreamQuery = object({ acting: ActingActor });
export type AuditStreamQuery = Infer<typeof AuditStreamQuery>;

/** Default role required to access the audit-log SSE route. */
export const DEFAULT_AUDIT_STREAM_ROLE = ROLE_ADMIN;

/**
 * The audit stream's `auth`. Its type decides which gate errors the route's
 * handler may answer (`RouteHandlerResult`).
 */
export interface AuditStreamAuth {
	account: 'required';
	actor: 'required';
	roles: ReadonlyArray<string>;
	credential_types: ReadonlyArray<BuiltinCredentialType>;
	required_scope: 'surface:audit_stream';
}

/**
 * The `GET /audit/stream` SSE route shape minus its handler, free of Hono.
 * `create_audit_log_route_specs` attaches the live SSE handler to it
 * (`attach_route_handler`); cross-process surface builders attach a stub.
 *
 * @param required_role - the role gating the stream, held as a global grant
 */
export const create_audit_log_route_shape = (
	required_role: string = DEFAULT_AUDIT_STREAM_ROLE
): RouteShape<
	[],
	Schema<null, null, 'literal', null>,
	AuditStreamAuth,
	undefined,
	Schema<null, null, 'literal', null>,
	undefined,
	typeof AuditStreamQuery
> =>
	define_route_shape({
		method: 'GET',
		path: '/audit/stream',
		auth: {
			account: 'required',
			actor: 'required',
			roles: [required_role],
			// The stream is a session channel: a long-lived, instance-wide admin
			// feed is not handed to a credential channel the deployment never
			// chose. Widening the gate loses no close — the handler registers a
			// bearer's stream under its API token id, and a token revocation closes
			// by that id (`create_sse_connection_closer`, which the handlers and the
			// `token` scope of `create_revocation_guard` both close through) — so
			// widening is a consumer's explicit
			// choice about the channel, not a hole in revocation.
			credential_types: ['session'],
			// Rule 3 — a narrowed token holds no audit feed. Same reasoning as the
			// WS upgrade: this is a long-lived server→client stream whose contents
			// are decided by the account's role, not by any per-message scope
			// check, so there is no point after open at which a narrowing could
			// apply. Unreachable behind the credential gate above on the default
			// mount, and kept deliberately: it is the rule-3 declaration the
			// surface census matches on, and it still governs a consumer that
			// widens the channel gate.
			required_scope: 'surface:audit_stream'
		},
		description: 'Subscribe to realtime audit log events',
		query: AuditStreamQuery,
		input: literal(null),
		output: literal(null) // SSE — no JSON response
	});
