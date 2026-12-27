import '../assert_dev_env.ts';

/**
 * Conformance rows generated from each RPC method's declared `RouteAuth`, so that
 * `describe_conformance_table_tests` checks the declared gates live, on every
 * backend.
 *
 * Rows per method:
 *
 * - **account or actor required** — `anonymous` → 401 `authentication_required`,
 *   all in one equivalence group, so the answer can't tell one method from
 *   another.
 * - **credential-gated** (`credential_types`) — the keeper on each builtin channel
 *   the gate refuses → 403 `credential_type_required`.
 * - **role-gated** (`roles`) and admitting a session — `fresh_non_admin` → 403
 *   `insufficient_permissions`. Where the method resolves an actor, a second row
 *   sends a malformed `acting` and must get the same 403: it reads as omitted
 *   (`parse_acting`), and the role gate answers ahead of validation. A role gate
 *   behind a credential gate that refuses sessions gets no row.
 * - **public or identity-optional** — no rows.
 *
 * One more row goes to the first method that requires an actor and admits a
 * session: the keeper naming an `acting` that isn't on its account → 400
 * `actor_not_on_account`.
 *
 * Both spines resolve the acting actor before the credential gate, so a keeper
 * with a second actor would get 400 `actor_required` in place of the gate's
 * refusal. The credential and role rows of an actor-bound method therefore bind
 * `acting` to the principal's own actor, except the malformed row. The anonymous
 * rows send none, since the 401 comes first.
 *
 * The protocol actions get no rows (`PROTOCOL_ACTION_METHODS`): fuz_app's shared
 * specs fix their auth.
 *
 * @module
 */
import type { AnySchema } from '@fuzdev/fuz_schema/schema.ts';

import type { AppSurfaceSpec, RpcEndpointSpec } from '../../http/surface.ts';
import type { RouteAuth } from '../../http/auth_shape.ts';
import {
	ERROR_ACTOR_NOT_ON_ACCOUNT,
	ERROR_AUTHENTICATION_REQUIRED,
	ERROR_CREDENTIAL_TYPE_REQUIRED,
	ERROR_INSUFFICIENT_PERMISSIONS
} from '../../http/error_schemas.ts';
import {
	CREDENTIAL_TYPE_API_TOKEN,
	CREDENTIAL_TYPE_DAEMON_TOKEN,
	CREDENTIAL_TYPE_SESSION,
	type BuiltinCredentialType
} from '../../auth/credential_type_schema.ts';
import { PROTOCOL_ACTION_METHODS } from '../../actions/action_codegen.ts';
import { generate_valid_body } from '../schema_generators.ts';
import { assert_skip_entries_known } from '../integration_helpers.ts';
import type { ConformanceCase, ConformancePrincipal } from './conformance_case.ts';

/**
 * The equivalence group of every generated anonymous 401 row. A hand-written row
 * can join it to be held to the same answer.
 */
export const RPC_AUTH_ANONYMOUS_EQUIVALENCE_GROUP = 'generated_rpc_auth_anonymous_401';

/** The keeper on each builtin credential channel. */
const CREDENTIAL_PRINCIPALS: ReadonlyArray<{
	readonly as: ConformancePrincipal;
	readonly credential_type: BuiltinCredentialType;
}> = [
	{ as: 'keeper', credential_type: CREDENTIAL_TYPE_SESSION },
	{ as: 'token', credential_type: CREDENTIAL_TYPE_API_TOKEN },
	{ as: 'daemon', credential_type: CREDENTIAL_TYPE_DAEMON_TOKEN }
];

/** A well-formed actor id that names no actor. */
const FOREIGN_ACTOR_ID = '11111111-1111-4111-8111-111111111111';

const PROTOCOL_METHODS: ReadonlySet<string> = new Set(PROTOCOL_ACTION_METHODS);

export interface RpcAuthConformanceOptions {
	/** The declared surface, read for its `rpc_endpoints`. */
	readonly surface_source: AppSurfaceSpec;
	/**
	 * The endpoints the backend live-mounts, for rows on the methods the declared
	 * surface lacks. Omitted, only declared methods get rows. Resolve a factory
	 * form first (`resolve_rpc_endpoints_for_setup`).
	 *
	 * Pass them to the table runner's `live_rpc_endpoints` too, or it can't find
	 * the methods.
	 */
	readonly live_rpc_endpoints?: ReadonlyArray<RpcEndpointSpec>;
	/** Methods to leave out, beyond the protocol actions. */
	readonly skip_methods?: ReadonlyArray<string>;
}

/**
 * Schema-valid params for a method's input, without `acting`, so that a backend
 * missing the gate reaches its handler and not a 400.
 *
 * A generated `acting` is dropped. It is read ahead of the gates, so a made-up id
 * would answer `actor_not_on_account`. `undefined` when the input takes no params
 * or the generator can't satisfy it. The row then still pins the gate, which runs
 * before validation.
 */
const to_gate_params = (input: AnySchema): Record<string, unknown> | undefined => {
	let body: Record<string, unknown> | undefined;
	try {
		body = generate_valid_body(input);
	} catch {
		return undefined;
	}
	if (!body) return undefined;
	const { acting: _acting, ...rest } = body;
	return rest;
};

const format_auth = (auth: RouteAuth): string => JSON.stringify(auth);

/**
 * The auth rows of every declared RPC method, then of every live-mounted one the
 * declared surface lacks, in order. A method on both takes its declared spec. The
 * module comment lists the rows.
 *
 * The rows hold for a keeper with one actor or several.
 *
 * @throws Error on a `skip_methods` entry naming no declared or live method
 */
export const generate_rpc_auth_conformance_cases = (
	options: RpcAuthConformanceOptions
): Array<ConformanceCase> => {
	const endpoints = [
		...options.surface_source.rpc_endpoints,
		...(options.live_rpc_endpoints ?? [])
	];
	assert_skip_entries_known(
		'generate_rpc_auth_conformance_cases',
		'skip_methods',
		options.skip_methods,
		new Set(endpoints.flatMap((e) => e.actions.map((a) => a.spec.method))),
		'a method on the declared or live RPC endpoints'
	);
	const skip = new Set(options.skip_methods);
	const seen: Set<string> = new Set();
	const cases: Array<ConformanceCase> = [];
	let foreign_acting_sent = false;
	for (const endpoint of endpoints) {
		for (const action of endpoint.actions) {
			const { method, auth, input } = action.spec;
			// a live mount repeats the declared methods; the first spec wins
			if (seen.has(method)) continue;
			seen.add(method);
			if (PROTOCOL_METHODS.has(method)) continue;
			if (skip.has(method)) continue;
			const authenticated = auth.account === 'required' || auth.actor === 'required';
			if (!authenticated) continue; // public or identity-optional: no gate refuses a caller
			const params = to_gate_params(input);
			const declared = `declared auth ${format_auth(auth)}`;
			const acting = auth.actor !== 'none' ? ({ acting: 'principal' } as const) : undefined;

			cases.push({
				name: `generated: anonymous → ${method} → 401`,
				request: { method, as: 'anonymous', ...(params && { params }) },
				expect: {
					status: 401,
					error_reason: ERROR_AUTHENTICATION_REQUIRED,
					equivalence_group: RPC_AUTH_ANONYMOUS_EQUIVALENCE_GROUP
				},
				note: `${declared}; the pre-authorization 401 precedes every other gate`
			});

			const credential_types = auth.credential_types;
			if (credential_types?.length) {
				for (const principal of CREDENTIAL_PRINCIPALS) {
					if (credential_types.includes(principal.credential_type)) continue;
					cases.push({
						name: `generated: ${principal.credential_type} → ${method} → 403 credential_type_required`,
						request: { method, as: principal.as, ...acting, ...(params && { params }) },
						expect: {
							status: 403,
							error_reason: ERROR_CREDENTIAL_TYPE_REQUIRED,
							fields: { required_credential_types: [...credential_types] }
						},
						note: `${declared}; the keeper on another channel${acting ? ', acting as its own actor,' : ''} meets the credential gate first`
					});
				}
			}

			const roles = auth.roles;
			const session_admitted = !credential_types?.length
				? true
				: credential_types.includes(CREDENTIAL_TYPE_SESSION);
			if (roles?.length && session_admitted) {
				cases.push({
					name: `generated: fresh non-admin → ${method} → 403 insufficient_permissions`,
					request: { method, as: 'fresh_non_admin', ...acting, ...(params && { params }) },
					expect: {
						status: 403,
						error_reason: ERROR_INSUFFICIENT_PERMISSIONS,
						fields: { required_roles: [...roles] }
					},
					note: `${declared}; a session with no roles clears the credential gate and meets the role gate`
				});
				if (acting) {
					cases.push({
						name: `generated: fresh non-admin, malformed acting → ${method} → 403 insufficient_permissions`,
						request: {
							method,
							as: 'fresh_non_admin',
							params: { ...params, acting: 'not-a-uuid' }
						},
						expect: {
							status: 403,
							error_reason: ERROR_INSUFFICIENT_PERMISSIONS,
							fields: { required_roles: [...roles] }
						},
						note: `${declared}; a malformed acting reads as omitted, so the role gate answers ahead of validation`
					});
				}
			}
			if (!foreign_acting_sent && auth.actor === 'required' && session_admitted) {
				foreign_acting_sent = true;
				cases.push({
					name: `generated: keeper, foreign acting → ${method} → 400 actor_not_on_account`,
					request: { method, as: 'keeper', params: { ...params, acting: FOREIGN_ACTOR_ID } },
					expect: { status: 400, error_reason: ERROR_ACTOR_NOT_ON_ACCOUNT },
					note: `${declared}; a supplied acting must name an actor on the authenticated account`
				});
			}
		}
	}
	return cases;
};
