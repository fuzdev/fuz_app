import '../assert_dev_env.ts';

/**
 * The RPC **action manifest**: a normalized, JSON-serializable dump of a
 * backend's live RPC method set, an entry per method with its input shape,
 * auth, side-effect flag, rate-limit class and declared id access.
 *
 * Each spine serves its own over the daemon-token `_testing_action_manifest`
 * action, and `action_manifest_parity.ts` diffs two, so a method or a
 * declaration only one of them has fails. It is to the RPC registry what
 * `SchemaSnapshot` (`schema_introspect.ts`) is to the database.
 *
 * **Scope: domain and testing methods, not the wire protocol.** Each spine
 * leaves the protocol actions (`heartbeat`, `cancel`, `peer/ping`) out of its
 * dump.
 *
 * **WebSocket-only domain methods are listed** (the room and presence verbs),
 * marked `transport: 'ws'`.
 *
 * @module
 */

import {
	array,
	boolean,
	literal,
	nullable,
	object,
	literals,
	optional,
	record,
	string,
	type Infer,
	type AnySchema
} from '@fuzdev/fuz_schema/schema.ts';

import { AuthAxisState, type RouteAuth } from '../../http/auth_shape.ts';
import { RateLimitKey } from '../../rate_limiter.ts';
import { id_access_column, IdAccessToken } from '../../id_access.ts';
import { is_void_schema } from '../../http/schema_helpers.ts';
import type { ActionSpecUnion, RequestResponseActionSpec } from '../../actions/action_spec.ts';
import { is_protocol_action_method } from '../../actions/action_codegen.ts';
import { all_room_action_specs } from '../../actions/room_action_specs.ts';
import { all_presence_action_specs } from '../../actions/presence_action_specs.ts';

/**
 * One method's RPC metadata, normalized so that two backends' entries compare.
 * Every key but `transport` is always present.
 */
export const ActionManifestEntry = object({
	method: string,
	/**
	 * `'void'` when the input is a void schema (`is_void_schema`: `s.void`, a
	 * parameterless method), else `'object'` — the Rust spine's declared
	 * `InputShape`, which its dispatcher enforces. An `object({})` input is
	 * `'object'`.
	 */
	input: literals(['void', 'object']),
	/** `true` when the action declares `side_effects` (mutation; POST-only on the RPC transport). */
	side_effects: boolean,
	account: AuthAxisState,
	actor: AuthAxisState,
	/** Required roles (any-of), sorted; `[]` when the action declares no role gate. */
	roles: array(string),
	/** Permitted credential channels, sorted; `[]` when ungated (any credential). */
	credential_types: array(string),
	/** Per-action rate-limit class, or `null` when the action declares none. */
	rate_limit: nullable(RateLimitKey),
	/**
	 * `'ws'` for a method served on the WebSocket transport only, absent for
	 * any other. `diff_action_manifests` doesn't compare it.
	 */
	transport: optional(literal('ws')),
	/**
	 * The id access the input's fields declare, field path → token
	 * (`id_access_token`), keys in byte order; `{}` when it declares none.
	 * On the TS spine it is derived from the input schema (`id_access_column`),
	 * on the Rust spine from the spec's declarations.
	 * An override a mounting passes to the id-access census never enters it.
	 */
	id_access: record(IdAccessToken)
});
export type ActionManifestEntry = Infer<typeof ActionManifestEntry>;

/** The full action manifest — every entry, sorted by `method`. */
export const ActionManifest = object({
	methods: array(ActionManifestEntry)
});
export type ActionManifest = Infer<typeof ActionManifest>;

/** Sorted copy of a readonly string list (stable cross-impl ordering). */
const sorted_strings = (xs: ReadonlyArray<string> | undefined): Array<string> =>
	[...(xs ?? [])].sort();

/** The spec fields a manifest entry reads. */
export type ActionManifestSpec = Pick<
	RequestResponseActionSpec,
	'method' | 'input' | 'auth' | 'side_effects' | 'rate_limit'
>;

/**
 * Normalize one spec into a manifest entry.
 *
 * @param ws_only - marks the entry `transport: 'ws'`
 */
export const action_manifest_entry = (
	spec: {
		readonly method: string;
		readonly input: AnySchema;
		readonly auth: RouteAuth;
		readonly side_effects: boolean;
		readonly rate_limit?: RateLimitKey;
	},
	ws_only = false
): ActionManifestEntry => ({
	method: spec.method,
	input: is_void_schema(spec.input) ? 'void' : 'object',
	side_effects: spec.side_effects,
	account: spec.auth.account,
	actor: spec.auth.actor,
	roles: sorted_strings(spec.auth.roles),
	credential_types: sorted_strings(spec.auth.credential_types),
	rate_limit: spec.rate_limit ?? null,
	...(ws_only && { transport: 'ws' as const }),
	id_access: id_access_column(spec.input)
});

/** Deterministic byte-lexicographic method order — matches the Rust `str::cmp` the stub sorts by. */
const compare_method = (a: ActionManifestEntry, b: ActionManifestEntry): number =>
	a.method < b.method ? -1 : a.method > b.method ? 1 : 0;

/**
 * Build the normalized `ActionManifest` from request-response specs, sorted
 * by `method`, so mount order doesn't show. It lists every spec given: the
 * caller leaves out the protocol actions (module doc, "Scope").
 *
 * @param specs - the methods the backend's RPC endpoint serves
 * @param ws_only_specs - the methods only its WebSocket endpoint serves,
 *   marked `transport: 'ws'`
 */
export const build_action_manifest = (
	specs: ReadonlyArray<ActionManifestSpec>,
	ws_only_specs: ReadonlyArray<ActionManifestSpec> = []
): ActionManifest => ({
	methods: [
		...specs.map((spec) => action_manifest_entry(spec)),
		...ws_only_specs.map((spec) => action_manifest_entry(spec, true))
	].sort(compare_method)
});

/** The spine's WebSocket-only requests: the room verbs and the presence verbs. */
export const SPINE_WS_ONLY_METHODS: ReadonlyArray<string> = Object.freeze(
	[...all_room_action_specs, ...all_presence_action_specs].map((spec) => spec.method)
);

/**
 * The manifest a frontend's specs declare: the requests the server answers
 * (`request_response`, not backend-initiated, not a protocol action), each
 * `ws_only_methods` one marked `transport: 'ws'`. The declared side of
 * `assert_frontend_specs_registered`.
 *
 * @param specs - the specs a frontend registers, notifications and all
 */
export const build_frontend_action_manifest = (
	specs: ReadonlyArray<ActionSpecUnion>,
	ws_only_methods: ReadonlyArray<string> = SPINE_WS_ONLY_METHODS
): ActionManifest => {
	const ws_only = new Set(ws_only_methods);
	const requests = specs.filter(
		(spec): spec is RequestResponseActionSpec =>
			spec.kind === 'request_response' &&
			spec.initiator !== 'backend' &&
			!is_protocol_action_method(spec.method)
	);
	return build_action_manifest(
		requests.filter((spec) => !ws_only.has(spec.method)),
		requests.filter((spec) => ws_only.has(spec.method))
	);
};
