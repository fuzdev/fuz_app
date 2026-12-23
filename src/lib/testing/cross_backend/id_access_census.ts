import '../assert_dev_env.ts';

/**
 * The id-access census — every id field an action's input takes declares how
 * the handler checks the caller's access to it (`id_access`, `id_access.ts`),
 * or is named in an exemption table with its reason.
 *
 * It reads the input schemas of request-response specs
 * (`find_id_access_fields`), not a live backend. A live backend's declarations
 * are the action-manifest parity gates' job, since the manifest carries them.
 * Twin of the Rust `fuz_testing/src/id_access_census.rs`, which checks that
 * spine's own declarations and emits the shared lines identically.
 *
 * The rules, per id field (`{method}.{path}`):
 *
 * - it declares exactly one kind on every occurrence, or an exemption (own or
 *   inherited) names it with a reason; a declaration on a non-id field or on
 *   the top-level `acting` (`ACTING_ID_ACCESS`) is refused;
 * - `admin:role` needs an admin-gated method — at least one role, every one
 *   `admin` or `keeper` (gates are any-of, so a mixed list admits
 *   non-admins) — and `admin:field` is refused on one;
 * - `bound` names another field of the method that declares a kind, isn't
 *   exempted, and isn't `bound` itself;
 * - a `delegated` field needs an override restating the concrete kind the
 *   mounting's injected predicate gives it. An override replaces the declared
 *   kind here and in the seeded-foreign runner
 *   (`testing/cross_backend/id_seeding.ts`), never in the manifest.
 *
 * A `_testing_*` method and a protocol method are out of scope. Tables are
 * held as the rate census holds its: a reason is required, an entry naming no
 * mounted method or no id field is stale, and an own exemption repeating an
 * inherited one is refused. An inherited entry whose method isn't mounted is
 * fine.
 *
 * A declaration is a claim about the handler: the census checks that each id
 * field makes one, not that the handler keeps it.
 *
 * @module
 */

import { get_schema_entries, resolve_schema_meta } from '@fuzdev/fuz_schema/introspect.ts';

import type { RequestResponseActionSpec } from '../../actions/action_spec.ts';
import { is_protocol_action_method } from '../../actions/action_codegen.ts';
import { ROLE_ADMIN, ROLE_KEEPER } from '../../auth/role_schema.ts';
import {
	find_id_access_fields,
	id_access_field_is_declared,
	id_access_token,
	type IdAccessField,
	type IdAccessOverride
} from '../../id_access.ts';
import { has_reason } from './rate_limit_census.ts';
import { to_rpc_surface_specs, type RpcEndpointsSuiteOption } from '../rpc_helpers.ts';

/**
 * The spine's own id-access exemptions: `method.field` → why it declares no
 * kind. Empty — every spine id field is a reference and declares one.
 */
export const SPINE_ID_ACCESS_EXEMPTIONS: Readonly<Record<string, string>> = {};

/** The method-name prefix of the testing backdoors, which the census skips. Twin of the Rust const. */
export const ID_ACCESS_CENSUS_SKIPPED_PREFIX = '_testing_';

/**
 * The overrides for a mounting that keeps the spine's default role-grant
 * offer predicate: it admits only a global admin, so the spine's
 * `delegated` scope fields restate as admin kinds.
 */
export const DEFAULT_OFFER_AUTHORIZE_ID_ACCESS_OVERRIDES: Readonly<
	Record<string, IdAccessOverride>
> = {
	'role_grant_offer_create.scope_id': {
		access: { kind: 'admin', gate: 'field' },
		reason: 'the default offer predicate admits only a global admin'
	},
	'role_grant_assign.scope_id': {
		access: { kind: 'admin', gate: 'role' },
		reason: 'role_grant_assign is admin-gated and the default predicate adds nothing'
	}
};

/** The spec fields the census reads. */
export type IdAccessCensusSpec = Pick<RequestResponseActionSpec, 'method' | 'input' | 'auth'>;

export interface IdAccessCensusOptions {
	/** `method.field` → non-empty reason; `{}` declares none. */
	readonly exemptions: Readonly<Record<string, string>>;
	/**
	 * `method.field` → `{access, reason}`; `{}` declares none. A mounting that
	 * keeps the spine's default role-grant offer predicate passes
	 * `DEFAULT_OFFER_AUTHORIZE_ID_ACCESS_OVERRIDES`, spread beside its own.
	 */
	readonly overrides: Readonly<Record<string, IdAccessOverride>>;
	/**
	 * Exemptions inherited from the spine, held loosely: an entry whose method
	 * isn't mounted is not stale.
	 *
	 * @default SPINE_ID_ACCESS_EXEMPTIONS
	 */
	readonly inherited_exemptions?: Readonly<Record<string, string>>;
}

const compare_strings = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** A `method.field` key split on its first `.`, or `null` without one or when either side is empty. */
const split_key = (key: string): { method: string; path: string } | null => {
	const dot = key.indexOf('.');
	if (dot <= 0 || dot === key.length - 1) return null;
	return { method: key.slice(0, dot), path: key.slice(dot + 1) };
};

const is_in_scope = (method: string): boolean =>
	!method.startsWith(ID_ACCESS_CENSUS_SKIPPED_PREFIX) && !is_protocol_action_method(method);

const BOUND_PREFIX = 'bound:';

/** A field line, sorted by key then rule. */
interface FieldLine {
	readonly key: string;
	readonly rule: number;
	readonly line: string;
}

/**
 * Checks the id-access rules (module comment) over `specs`. One line per
 * problem, `[]` when there is none, in a deterministic order: table lines in
 * table order, then field lines sorted by key and rule, then stale lines in table
 * order.
 *
 * @param specs - the request-response specs the backend declares
 */
export const check_id_access_census = (
	specs: ReadonlyArray<IdAccessCensusSpec>,
	options: IdAccessCensusOptions
): Array<string> => {
	const { exemptions, overrides, inherited_exemptions = SPINE_ID_ACCESS_EXEMPTIONS } = options;
	const problems: Array<string> = [];

	// table lines
	for (const [key, reason] of Object.entries(exemptions)) {
		if (!has_reason(reason)) problems.push(`exemption without a reason: ${key}`);
		if (split_key(key) === null) {
			problems.push(`malformed exemption key: ${key} — name it 'method.field'`);
		}
		if (Object.hasOwn(inherited_exemptions, key)) {
			problems.push(
				`exemption already inherited: ${key} — the spine's table exempts it, pass only your own`
			);
		}
	}
	for (const [key, reason] of Object.entries(inherited_exemptions)) {
		if (!has_reason(reason)) problems.push(`inherited exemption without a reason: ${key}`);
	}
	for (const [key, override] of Object.entries(overrides)) {
		if (!has_reason(override.reason)) problems.push(`override without a reason: ${key}`);
		if (split_key(key) === null) {
			problems.push(`malformed override key: ${key} — name it 'method.field'`);
		}
		if (override.access.kind === 'delegated') {
			problems.push(`override to delegated: ${key} — restate a concrete kind`);
		}
	}

	// field lines
	const mounted: Map<string, Map<string, IdAccessField>> = new Map();
	const field_lines: Array<FieldLine> = [];
	const exempt = (key: string): boolean =>
		Object.hasOwn(exemptions, key) || Object.hasOwn(inherited_exemptions, key);
	for (const spec of specs) {
		if (!is_in_scope(spec.method) || mounted.has(spec.method)) continue;
		const { method } = spec;
		const fields = find_id_access_fields(spec.input);
		mounted.set(method, new Map(fields.map((f) => [f.path, f])));
		const push = (key: string, rule: number, line: string): void => {
			field_lines.push({ key, rule, line });
		};

		const acting = get_schema_entries(spec.input)?.acting;
		if (acting !== undefined && resolve_schema_meta(acting, 'id_access') !== undefined) {
			push(
				`${method}.acting`,
				6,
				`id_access on acting: ${method}.acting — acting is own:actor on every method, declared once`
			);
		}

		// the effective column: each declared, unexempted field's token, an override applied
		const effective: Map<string, string> = new Map();
		for (const field of fields) {
			const key = `${method}.${field.path}`;
			const override = Object.hasOwn(overrides, key) ? overrides[key] : undefined;
			if (field.detected === null) {
				push(
					key,
					5,
					`id_access on a non-id field: ${key} — no uuid, hash or API token id format, and no id name`
				);
				continue;
			}
			if (field.declared.length > 1) {
				push(
					key,
					3,
					`conflicting id_access declarations: ${key} (${field.declared.join(', ')}) — declare one`
				);
				continue;
			}
			const declared_one = id_access_field_is_declared(field);
			const exempted = exempt(key);
			if (!declared_one && !exempted) {
				push(
					key,
					4,
					`no id access: ${key} (${field.detected}) — declare an id_access or an exemption with its reason`
				);
			}
			if (declared_one && exempted) {
				push(key, 7, `exemption on a declared field: ${key} — it declares ${field.declared[0]}`);
			}
			if (exempted && override !== undefined) push(key, 8, `override on an exempted field: ${key}`);
			if (!declared_one || exempted) continue;
			const declared = field.declared[0]!;
			if (override !== undefined && id_access_token(override.access) === declared) {
				push(key, 9, `override restates the declaration: ${key} — it already declares ${declared}`);
			}
			if (declared === 'delegated' && override === undefined) {
				push(
					key,
					15,
					`delegated without an override: ${key} — the mounting's predicate decides it, restate its concrete kind in an override`
				);
			}
			effective.set(
				field.path,
				override === undefined ? declared : id_access_token(override.access)
			);
		}

		const roles = spec.auth.roles ?? [];
		const admin_gated =
			roles.length > 0 && roles.every((role) => role === ROLE_ADMIN || role === ROLE_KEEPER);
		for (const [path, token] of effective) {
			const key = `${method}.${path}`;
			if (token === 'admin:role' && !admin_gated) {
				push(
					key,
					10,
					`admin:role without an admin role gate: ${key} — the method's roles are not all admin or keeper; a handler-level gate declares admin:field`
				);
			} else if (token === 'admin:field' && admin_gated) {
				push(
					key,
					11,
					`admin:field on an admin-gated method: ${key} — its roles are all admin or keeper, declare admin:role`
				);
			} else if (token.startsWith(BOUND_PREFIX)) {
				const to = token.slice(BOUND_PREFIX.length);
				const target = effective.get(to);
				if (to === path) {
					push(key, 12, `bound to itself: ${key}`);
				} else if (target === undefined) {
					push(key, 13, `bound to an undeclared field: ${key} → ${to}`);
				} else if (target.startsWith(BOUND_PREFIX)) {
					push(
						key,
						14,
						`bound to a bound field: ${key} → ${to} — bind to the field that carries the check`
					);
				}
			}
		}
	}
	field_lines.sort((a, b) => compare_strings(a.key, b.key) || a.rule - b.rule);
	for (const { line } of field_lines) problems.push(line);

	// stale lines
	const has_id_field = (method: string, path: string): boolean =>
		mounted.get(method)?.get(path)?.detected != null;
	const stale = (key: string, noun: string, inherited: boolean): void => {
		const split = split_key(key);
		// an own key has its malformed-key line; an inherited one gets no line
		if (split === null) return;
		const { method, path } = split;
		if (!mounted.has(method)) {
			if (!inherited) problems.push(`stale ${noun}: ${key} — no such method is mounted`);
		} else if (!has_id_field(method, path)) {
			problems.push(`stale ${noun}: ${key} — ${method} has no id field ${path}`);
		}
	};
	for (const key of Object.keys(exemptions)) stale(key, 'exemption', false);
	for (const key of Object.keys(inherited_exemptions)) {
		if (!Object.hasOwn(exemptions, key)) stale(key, 'exemption', true);
	}
	for (const key of Object.keys(overrides)) stale(key, 'override', false);

	return problems;
};

/**
 * Throws when `check_id_access_census` finds a problem.
 *
 * @throws Error `id access census failed:` and one line per offense
 */
export const assert_id_access_census = (
	specs: ReadonlyArray<IdAccessCensusSpec>,
	options: IdAccessCensusOptions
): void => {
	const problems = check_id_access_census(specs, options);
	if (problems.length > 0) {
		throw new Error(`id access census failed:\n  ${problems.join('\n  ')}`);
	}
};

export interface RpcSurfaceIdAccessCensusOptions extends IdAccessCensusOptions {
	/** The declared RPC surface, as the suites take it. */
	readonly rpc_endpoints: RpcEndpointsSuiteOption;
	/** The cookie name a factory is resolved with; the resolved specs don't depend on it. */
	readonly session_cookie_name: string;
	/** The backend's live mount, checked for the methods `rpc_endpoints` leaves out. */
	readonly live_rpc_endpoints?: RpcEndpointsSuiteOption;
	/**
	 * Specs served beside the RPC surface, which a census over its endpoints
	 * can't see — the WebSocket-only room and presence verbs a backend mounts.
	 */
	readonly extra_specs?: ReadonlyArray<IdAccessCensusSpec>;
}

/**
 * The id-access census over a backend's declared RPC surface, with no backend:
 * what `describe_spine_cross_suites` runs over the same surface, for a unit
 * test. A method on more than one of the lists is checked once, by its first
 * spec: `rpc_endpoints`, then `live_rpc_endpoints`, then `extra_specs`.
 *
 * @throws Error `id access census failed:` and one line per offense
 */
export const assert_rpc_surface_id_access_census = (
	options: RpcSurfaceIdAccessCensusOptions
): void => {
	const {
		rpc_endpoints,
		session_cookie_name,
		live_rpc_endpoints,
		extra_specs = [],
		...census
	} = options;
	assert_id_access_census(
		[
			...to_rpc_surface_specs(rpc_endpoints, session_cookie_name, live_rpc_endpoints),
			...extra_specs
		],
		census
	);
};
