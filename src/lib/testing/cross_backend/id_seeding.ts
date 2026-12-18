import '../assert_dev_env.ts';

/**
 * The seeded-foreign runner — each masked id field an action takes answers a
 * real row the caller can't reach exactly as it answers a nil id, and the
 * caller's own row answers otherwise.
 *
 * A field is **masked** when its effective kind (the declared `id_access`, a
 * census override applied) is `view`, `edit`, `manage`, `member`, `own:*` or
 * `self_or_admin`, or `bound` to a masked field. `admin:*`, `target`,
 * `public` and `possession` stay declared, not tested; `delegated` is tested
 * under its override's kind.
 *
 * Per method, an `IdSeeder` seeds two worlds, A and B, through the backend's
 * public verbs, then the runner calls as A's owner, a fresh transport each
 * call. Answers compare as `IdSeededAnswer`: status, body (the `result` or
 * the `error`), every header by value but `VOLATILE_HEADER_NAMES`, and every
 * `Set-Cookie` line — a header that tells a real row from a missing one is
 * what the mask must hide too.
 *
 * 1. **stranger** — for each **leveled** field (a `view`, `edit` or `manage`
 *    field the seeder's `levels` covers), in path order and before any other
 *    call or raise: the foreign and nil calls below, as A's owner holding
 *    nothing on B's row, which must answer alike, as an unleveled field's
 *    do. Every leveled field takes it, since raises accumulate: by its own
 *    below call a `view` field's caller may hold what an earlier field's
 *    raise granted (`also_view`, or a grant on the same row);
 * 2. for each masked field, in path order: **foreign** — A's params with that
 *    field taken from B's (`[b]` for an array path), and **nil** — A's params
 *    with that field nil (`[nil]`), both as the same caller holding the same
 *    grants; `foreign` must equal `nil`. For a leveled field (a `view`,
 *    `edit` or `manage` field the seeder's `levels` covers) the foreign call
 *    is the caller exactly one level below the field's kind on B's row
 *    (`ID_LEVEL_BOUNDARIES`): a stranger below `view`, `view` below `edit`,
 *    `edit` below `manage`, each given by the field's `IdLevelRaise` before
 *    the call;
 * 3. **at** — for each leveled `view` or `edit` field, after every foreign
 *    and nil call (it may write): the field's raise to the level itself, then
 *    the foreign params again, which must differ from that field's `nil`;
 * 4. **control** — A's params unchanged, once per arm, after every other
 *    call (it may delete, leave or revoke), which must differ from every
 *    `nil` of its arm that no at call proved (`to_control_nils`: an
 *    unleveled field, or a leveled one whose at call answered as its nil):
 *    each `nil` differs from it in one field, so one control proves every
 *    such field's plant. For a leveled `manage` field the control is the
 *    call at the level, the owner on its own row.
 *    A method has one arm unless its input takes exactly one of its masked
 *    fields (`IdSeeder.params`).
 *
 * A leveled field whose boundary deviates — below answering unlike nil, or
 * at answering as nil — is listed in the seeder's `level_deviations` with its
 * side and reason, checked both ways (`check_id_level_deviations`): an
 * unlisted deviation fails, and so does a listed one that stops deviating
 * or that no call reached (an `unseeded` field aside). A `below` deviation
 * names its `refusal`, and its below call must be that refusal — a 4xx whose
 * `data.reason` is the code (`to_id_answer_refusal`) — so an admission never
 * passes as a deviation. The coverage check refuses a `below` deviation
 * without a refusal, a `refusal` on an `at` one, and an `at` deviation on a
 * `manage` field: the call at the level is then the owner's own control, and
 * one answering as nil is a world that plants nothing.
 *
 * No call may answer a 5xx. The nil of a field is by its detected format: the
 * nil uuid, a hash with its 64 hex digits zeroed, an API token id with its
 * body zeroed; a name-detected field takes the seeder's `nil`. A world's owner
 * holds no global `admin` or `keeper` (an admin reaches every row, which
 * would make foreign differ from nil for reasons that are no mask bug) unless
 * the seeder's `admin_owner` says why; the runner reads the owner's grants
 * over `admin_account_list` as the keeper. A seeder on a method with no
 * masked field runs only the control call, which must answer below 500.
 *
 * The spine's seeders (`SPINE_ID_SEEDERS`) are inherited: a backend passes
 * its own for the methods it adds, and a seeder at an inherited key replaces
 * the spine's only with `replaces_inherited` saying why. The coverage check
 * (`check_id_seeding_coverage`) holds every masked method of the mounted RPC
 * surface to a seeder or an `id_seeding_skips` reason, and every `view`,
 * `edit` or `manage` field a seeder covers to a `levels` entry or an
 * `unleveled` reason. The spine's cell seeders raise with `cell_grant_level`
 * (`cell_grant_create`, made by B's owner or the account that may grant);
 * a consumer's cell-backed field can take it too.
 *
 * Registered by `describe_spine_cross_suites` from its `id_seeders` and
 * `id_seeding_skips` options, after the id-access census.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';
import { deep_equal } from '@fuzdev/fuz_util/deep_equal.ts';

import type { RequestResponseActionSpec } from '../../actions/action_spec.ts';
import { is_protocol_action_method } from '../../actions/action_codegen.ts';
import {
	find_id_access_fields,
	id_access_field_is_declared,
	id_access_token,
	type IdAccessDetection,
	type IdAccessOverride
} from '../../id_access.ts';
import { ROLE_ADMIN, ROLE_KEEPER } from '../../auth/role_schema.ts';
import { ERROR_CELL_POLICY_MANAGE_ONLY } from '../../auth/cell_action_specs.ts';
import { API_TOKEN_ID_PREFIX } from '../../auth/api_token.ts';
import {
	parse_rpc_call_result,
	rpc_call,
	rpc_call_raw,
	type RpcCallRawResult
} from '../rpc_helpers.ts';
import { VOLATILE_HEADER_NAMES } from './differential_normalize.ts';
import type { TestAccount } from '../test_app.ts';
import type { BackendCapabilities } from './capabilities.ts';
import type { SetupTest, TestFixture } from './setup.ts';
import { cross_put_fact } from './fact_serving.ts';
import { SPINE_PARTICIPANT_ROLE, SPINE_SCOPE_KIND } from './spine_surface_constants.ts';
import { create_spine_space_scope } from './test_scope.ts';
import { has_reason, RATE_LIMIT_CENSUS_SKIPPED_PREFIX } from './rate_limit_census.ts';

/** A principal a world seeder made: its account, its actor and its session. */
export type IdSeededPrincipal = Pick<TestAccount, 'account' | 'actor' | 'create_session_headers'>;

/** A world an `IdWorldSeeder` built: who owns it, and the handles its params read. */
export interface IdSeededWorld {
	/** The principal who owns or belongs to everything the world holds; the runner calls as it. */
	readonly owner: IdSeededPrincipal;
	/** Free-form handles the params builder reads (row ids, tokens). */
	readonly rows: Readonly<Record<string, string>>;
	/**
	 * The world's other principals by name, for an `IdLevelRaise` whose row
	 * the owner can't share (a contribution its author owns).
	 */
	readonly accounts?: Readonly<Record<string, IdSeededPrincipal>>;
}

/** What a world seeder gets beside the fixture. */
export interface IdSeedingContext {
	/** The backend's JSON-RPC path. */
	readonly rpc_path: string;
	/** The backend's declared capabilities, for a world whose verbs a mount flag changes. */
	readonly capabilities: BackendCapabilities;
}

/**
 * Build one world through the backend's public verbs, with fresh principals —
 * called twice per method, so the two worlds share nothing.
 */
export type IdWorldSeeder = (
	fixture: TestFixture,
	context: IdSeedingContext
) => Promise<IdSeededWorld>;

/** One call's params. */
export type IdSeederParams = Record<string, unknown>;

/** A seeder's params as a list of arms. */
const to_arms = (params: IdSeederParams | ReadonlyArray<IdSeederParams>): Array<IdSeederParams> =>
	Array.isArray(params) ? [...params] : [params as IdSeederParams];

/** A level the runner gives a caller on a row: what a `view` or an `edit` field asks. */
export type IdLevel = 'view' | 'edit';

/**
 * Give `caller` exactly `level` on the row `world`'s value of one field names
 * (and whatever that row points at which the call reads), through the
 * backend's public verbs. Called on world B, the caller A's owner; called
 * again with a higher level, it raises the same grant.
 *
 * The runner never reads back what was granted, and the check at the level
 * asks only that the call answer unlike nil, not that it was admitted. What
 * bounds a wrong raise is the calls either side: one that grants too much
 * below makes the below call deviate, which fails unless listed, and a
 * listed below deviation must be its named refusal; one that grants too
 * little at the level makes the at call answer as nil. A raise granting too
 * little below goes unseen, but the outsider's side never rests on it:
 * every leveled field is first called as a stranger, before any raise. Grants
 * accumulate across a method's fields in path order, so a raise that also
 * grants another row (`also_view`) can lift a later field's below call over
 * its level.
 */
export type IdLevelRaise = (
	fixture: TestFixture,
	context: IdSeedingContext,
	world: IdSeededWorld,
	caller: IdSeededPrincipal,
	level: IdLevel
) => Promise<void>;

/**
 * A field whose level boundary deviates, and which side: `below` answers
 * unlike nil, `at` like it. A `below` deviation names its `refusal`, the
 * error code (`data.reason`) the caller one level below is refused with, so
 * an admission can't pass as one; an `at` deviation names none, its call
 * answering as nil.
 */
export type IdLevelDeviation =
	| { readonly side: 'below'; readonly refusal: string; readonly reason: string }
	| { readonly side: 'at'; readonly reason: string };

/** How to seed a method's worlds and name their rows. */
export interface IdSeeder {
	/** Builds one world; a family of methods shares one. */
	readonly world: IdWorldSeeder;
	/**
	 * The control call's params, every masked id field naming this world's row
	 * — or one params per arm, for an input taking exactly one of its masked
	 * fields (`cell_item_list`'s parent or child), or one whose masked fields
	 * jointly narrow a result (`cell_list`'s filters: beside the owner's other
	 * filters, a foreign id answers empty whatever the mask does): each field is
	 * tested in the first arm naming it, and every arm's control runs last, in
	 * order.
	 */
	readonly params: (world: IdSeededWorld) => IdSeederParams | ReadonlyArray<IdSeederParams>;
	/** Field path → the value meaning "none", for a name-detected field (no format has a nil). */
	readonly nil?: Readonly<Record<string, unknown>>;
	/** Why the world's owner holds a global `admin` or `keeper` role, when it must. */
	readonly admin_owner?: string;
	/**
	 * Field path → why the params may leave a masked field out (no seedable row
	 * on every backend); a field the params do name is tested all the same.
	 */
	readonly unseeded?: Readonly<Record<string, string>>;
	/** Why this seeder replaces the spine's at the same key; required at an inherited key, refused elsewhere. */
	readonly replaces_inherited?: string;
	/**
	 * Field path → how to give the caller a level on world B's row there, for
	 * each masked field whose kind is `view`, `edit` or `manage`: the level
	 * boundary runs from it (`ID_LEVEL_BOUNDARIES`).
	 */
	readonly levels?: Readonly<Record<string, IdLevelRaise>>;
	/** Field path → why a `view`, `edit` or `manage` field has no `levels` entry. */
	readonly unleveled?: Readonly<Record<string, string>>;
	/** Field path → a leveled field's boundary that deviates, with its reason; checked both ways. */
	readonly level_deviations?: Readonly<Record<string, IdLevelDeviation>>;
}

/**
 * The callers either side of a field's level: the one exactly a level below
 * (a `'stranger'` holding nothing, below `view`) and the one at it (the
 * `'owner'` on its own row, at `manage`).
 */
export interface IdLevelBoundary {
	readonly below: IdLevel | 'stranger';
	readonly at: IdLevel | 'owner';
}

/**
 * The level boundary of each leveled kind: the caller one level below the
 * field's kind, and the caller at it. Below `view` is a stranger; at
 * `manage` is the owner calling on its own row, the control call.
 */
export const ID_LEVEL_BOUNDARIES: Readonly<Record<'view' | 'edit' | 'manage', IdLevelBoundary>> = {
	view: { below: 'stranger', at: 'view' },
	edit: { below: 'view', at: 'edit' },
	manage: { below: 'edit', at: 'owner' }
};

/**
 * The level boundary of a masked field's effective token, `null` for a kind
 * with none (`own`, `member`, `self_or_admin`, and `bound` whatever its target).
 *
 * @param token - the field's effective token
 */
export const to_id_level_boundary = (token: string): IdLevelBoundary | null =>
	Object.hasOwn(ID_LEVEL_BOUNDARIES, token)
		? ID_LEVEL_BOUNDARIES[token as keyof typeof ID_LEVEL_BOUNDARIES]
		: null;

/** The spec fields the runner reads. */
export type IdSeedingSpec = Pick<RequestResponseActionSpec, 'method' | 'input' | 'auth'>;

/** A masked field of a method, with what made it an id. */
export interface IdMaskedField {
	/** Keys joined by `.`, `[]` after an array. */
	readonly path: string;
	readonly detected: IdAccessDetection;
	/** The effective token (`view`, `own:account`, `bound:cord_id`). */
	readonly token: string;
}

/** The kinds the runner tests; `bound` follows its target. */
const MASKED_KINDS: ReadonlySet<string> = new Set([
	'view',
	'edit',
	'manage',
	'member',
	'own',
	'self_or_admin'
]);

const BOUND_PREFIX = 'bound:';

const kind_of = (token: string): string => token.split(':', 1)[0]!;

/**
 * The masked id fields of a method's input, sorted by path: each declared
 * field's effective token (an override applied) whose kind is masked, or
 * `bound` to such a field. Undeclared and conflicting fields are left out —
 * the id-access census reports them.
 *
 * @param spec - the method's spec
 * @param overrides - the mounting's census overrides
 */
export const find_masked_id_fields = (
	spec: IdSeedingSpec,
	overrides: Readonly<Record<string, IdAccessOverride>>
): Array<IdMaskedField> => {
	const effective: Map<string, { token: string; detected: IdAccessDetection }> = new Map();
	for (const field of find_id_access_fields(spec.input)) {
		if (!id_access_field_is_declared(field) || field.detected === null) continue;
		const key = `${spec.method}.${field.path}`;
		const override = Object.hasOwn(overrides, key) ? overrides[key] : undefined;
		const token = override === undefined ? field.declared[0]! : id_access_token(override.access);
		effective.set(field.path, { token, detected: field.detected });
	}
	const masked: Array<IdMaskedField> = [];
	for (const [path, { token, detected }] of effective) {
		const target = token.startsWith(BOUND_PREFIX)
			? effective.get(token.slice(BOUND_PREFIX.length))?.token
			: token;
		if (target !== undefined && MASKED_KINDS.has(kind_of(target))) {
			masked.push({ path, detected, token });
		}
	}
	return masked;
};

/** Options for `check_id_seeding_coverage`. */
export interface IdSeedingCoverageOptions {
	/** Method → the backend's own seeder; `{}` adds none. */
	readonly seeders: Readonly<Record<string, IdSeeder>>;
	/** Method → why it has no seeder; `{}` declares none. */
	readonly skips: Readonly<Record<string, string>>;
	/** The mounting's id-access census overrides (`delegated` restated). */
	readonly overrides: Readonly<Record<string, IdAccessOverride>>;
	/** Seeders inherited from the spine; an unmounted one is fine. Default `SPINE_ID_SEEDERS`. */
	readonly inherited_seeders?: Readonly<Record<string, IdSeeder>>;
}

/** A method the runner seeds: its spec, seeder and masked fields. */
export interface IdSeedingPlanEntry {
	readonly spec: IdSeedingSpec;
	readonly seeder: IdSeeder;
	/** Empty for a control-only method. */
	readonly masked: ReadonlyArray<IdMaskedField>;
}

const is_in_scope = (method: string): boolean =>
	!method.startsWith(RATE_LIMIT_CENSUS_SKIPPED_PREFIX) && !is_protocol_action_method(method);

/** The in-scope specs, each method once (the first wins). */
const to_mounted = (specs: ReadonlyArray<IdSeedingSpec>): Map<string, IdSeedingSpec> => {
	const mounted: Map<string, IdSeedingSpec> = new Map();
	for (const spec of specs) {
		if (is_in_scope(spec.method) && !mounted.has(spec.method)) mounted.set(spec.method, spec);
	}
	return mounted;
};

/**
 * The coverage check's pure half — one line per offense, in a deterministic
 * order: table lines in table order, then method lines by method (byte
 * order), then stale lines in table order.
 *
 * @param specs - the request-response specs of the mounted RPC surface
 * @param options - the backend's seeders, skips and census overrides
 * @returns one line per problem, `[]` when coverage holds
 */
export const check_id_seeding_coverage = (
	specs: ReadonlyArray<IdSeedingSpec>,
	options: IdSeedingCoverageOptions
): Array<string> => {
	const { seeders, skips, overrides, inherited_seeders = SPINE_ID_SEEDERS } = options;
	const problems: Array<string> = [];

	// table lines
	for (const [method, reason] of Object.entries(skips)) {
		if (!has_reason(reason)) problems.push(`id seeding skip without a reason: ${method}`);
		if (Object.hasOwn(seeders, method)) problems.push(`id seeding skip beside a seeder: ${method}`);
	}
	for (const [method, seeder] of Object.entries(seeders)) {
		const inherited = Object.hasOwn(inherited_seeders, method);
		if (seeder.replaces_inherited === undefined) {
			if (inherited) {
				problems.push(
					`id seeder already inherited: ${method} — the spine seeds it; pass only your own, or replaces_inherited with its reason`
				);
			}
		} else if (!has_reason(seeder.replaces_inherited)) {
			problems.push(`replaces_inherited without a reason: ${method}`);
		} else if (!inherited) {
			problems.push(`stale replaces_inherited: ${method} — the spine seeds no ${method}`);
		}
	}
	for (const [method, seeder] of [
		...Object.entries(inherited_seeders),
		...Object.entries(seeders)
	]) {
		if (seeder.admin_owner !== undefined && !has_reason(seeder.admin_owner)) {
			problems.push(`admin_owner without a reason: ${method}`);
		}
		for (const [path, reason] of Object.entries(seeder.unseeded ?? {})) {
			if (!has_reason(reason)) problems.push(`unseeded without a reason: ${method}.${path}`);
		}
		for (const [path, reason] of Object.entries(seeder.unleveled ?? {})) {
			if (!has_reason(reason)) problems.push(`unleveled without a reason: ${method}.${path}`);
		}
		for (const [path, deviation] of Object.entries(seeder.level_deviations ?? {})) {
			if (!has_reason(deviation.reason)) {
				problems.push(`level deviation without a reason: ${method}.${path}`);
			}
			const refusal: unknown = (deviation as { refusal?: unknown }).refusal;
			const side: unknown = deviation.side;
			if (side !== 'below' && side !== 'at') {
				problems.push(`level deviation with an unknown side: ${method}.${path}`);
			} else if (side === 'below' && !has_reason(refusal)) {
				problems.push(
					`below deviation without a refusal: ${method}.${path} — name the error code (data.reason) the caller one level below is refused with, so an admission can't pass as a deviation`
				);
			} else if (side === 'at' && refusal !== undefined) {
				problems.push(
					`refusal on an at deviation: ${method}.${path} — only a below deviation is a refusal; the call at the level answers as nil`
				);
			}
		}
	}

	// method lines
	const mounted = to_mounted(specs);
	const masked_by_method: Map<string, Array<IdMaskedField>> = new Map();
	for (const method of [...mounted.keys()].sort()) {
		const spec = mounted.get(method)!;
		const masked = find_masked_id_fields(spec, overrides);
		masked_by_method.set(method, masked);
		const seeder = Object.hasOwn(seeders, method)
			? seeders[method]
			: Object.hasOwn(inherited_seeders, method) && !Object.hasOwn(skips, method)
				? inherited_seeders[method]
				: undefined;
		if (seeder === undefined) {
			if (masked.length > 0 && !Object.hasOwn(skips, method)) {
				problems.push(
					`no id seeder: ${method} (${masked.map((f) => f.path).join(', ')}) — add an id seeder or an id_seeding_skips entry with its reason`
				);
			}
			continue;
		}
		const masked_paths = new Set(masked.map((f) => f.path));
		for (const path of Object.keys(seeder.nil ?? {})) {
			if (!masked_paths.has(path)) {
				problems.push(
					`stale nil entry: ${method}.${path} — ${method} has no masked id field ${path}`
				);
			}
		}
		for (const path of Object.keys(seeder.unseeded ?? {})) {
			if (!masked_paths.has(path)) {
				problems.push(
					`stale unseeded entry: ${method}.${path} — ${method} has no masked id field ${path}`
				);
			}
		}
		const leveled_paths = new Set(
			masked.filter((f) => to_id_level_boundary(f.token) !== null).map((f) => f.path)
		);
		for (const [table, entries] of [
			['levels', seeder.levels],
			['unleveled', seeder.unleveled],
			['level_deviations', seeder.level_deviations]
		] as const) {
			for (const path of Object.keys(entries ?? {})) {
				if (!leveled_paths.has(path)) {
					problems.push(
						`stale ${table} entry: ${method}.${path} — ${method} has no masked view, edit or manage field ${path}`
					);
				}
			}
		}
		for (const field of masked) {
			if (!leveled_paths.has(field.path)) continue;
			const leveled = Object.hasOwn(seeder.levels ?? {}, field.path);
			const unleveled = Object.hasOwn(seeder.unleveled ?? {}, field.path);
			if (leveled && unleveled) {
				problems.push(`levels beside unleveled: ${method}.${field.path}`);
			} else if (!leveled && !unleveled) {
				problems.push(
					`no level boundary: ${method}.${field.path} (${field.token}) — give the seeder's levels entry, or unleveled with its reason`
				);
			}
			if (!leveled && Object.hasOwn(seeder.level_deviations ?? {}, field.path)) {
				problems.push(
					`level deviation on an unleveled field: ${method}.${field.path} — only a leveled field's boundary runs`
				);
			}
			if (
				kind_of(field.token) === 'manage' &&
				seeder.level_deviations?.[field.path]?.side === 'at'
			) {
				problems.push(
					`level deviation at manage: ${method}.${field.path} — the owner's own control is the call at manage; one answering as nil is a world that plants nothing`
				);
			}
		}
		for (const field of masked) {
			if (
				field.detected === 'name' &&
				!Object.hasOwn(seeder.nil ?? {}, field.path) &&
				!Object.hasOwn(seeder.unseeded ?? {}, field.path)
			) {
				problems.push(
					`no nil for a name-detected field: ${method}.${field.path} — give the seeder's nil`
				);
			}
		}
	}

	// stale lines
	for (const method of Object.keys(seeders)) {
		if (!mounted.has(method))
			problems.push(`stale id seeder: ${method} — no such method is mounted`);
	}
	for (const method of Object.keys(skips)) {
		const masked = masked_by_method.get(method);
		if (masked === undefined) {
			problems.push(`stale id seeding skip: ${method} — no such method is mounted`);
		} else if (masked.length === 0) {
			problems.push(`stale id seeding skip: ${method} — ${method} has no masked id field`);
		}
	}

	return problems;
};

/**
 * Throw listing every offense of the coverage check — see the module doc.
 *
 * @param specs - the request-response specs of the mounted RPC surface
 * @param options - the backend's seeders, skips and census overrides
 * @throws Error `id seeding coverage failed:` and one line per offense
 */
export const assert_id_seeding_coverage = (
	specs: ReadonlyArray<IdSeedingSpec>,
	options: IdSeedingCoverageOptions
): void => {
	const problems = check_id_seeding_coverage(specs, options);
	if (problems.length > 0) {
		throw new Error(`id seeding coverage failed:\n  ${problems.join('\n  ')}`);
	}
};

/**
 * The methods the runner seeds, by method (byte order): every mounted method
 * with an own seeder, or an inherited one not skipped.
 *
 * @param specs - the request-response specs of the mounted RPC surface
 * @param options - as `check_id_seeding_coverage` takes them
 */
export const to_id_seeding_plan = (
	specs: ReadonlyArray<IdSeedingSpec>,
	options: IdSeedingCoverageOptions
): Array<IdSeedingPlanEntry> => {
	const { seeders, skips, overrides, inherited_seeders = SPINE_ID_SEEDERS } = options;
	const mounted = to_mounted(specs);
	const plan: Array<IdSeedingPlanEntry> = [];
	for (const method of [...mounted.keys()].sort()) {
		const seeder = Object.hasOwn(seeders, method)
			? seeders[method]
			: Object.hasOwn(inherited_seeders, method) && !Object.hasOwn(skips, method)
				? inherited_seeders[method]
				: undefined;
		if (seeder === undefined) continue;
		const spec = mounted.get(method)!;
		plan.push({ spec, seeder, masked: find_masked_id_fields(spec, overrides) });
	}
	return plan;
};

// -- params paths -----------------------------------------------------------

interface PathStep {
	readonly key: string;
	readonly array: boolean;
}

/** Split a field path into steps; a record step (`{}`) is refused. */
const to_steps = (path: string): Array<PathStep> =>
	path.split('.').map((part) => {
		if (part.includes('{}')) throw new Error(`id seeding: record paths are unsupported: ${path}`);
		const array = part.endsWith('[]');
		const key = array ? part.slice(0, -2) : part;
		if (key.includes('[]'))
			throw new Error(`id seeding: nested array paths are unsupported: ${path}`);
		return { key, array };
	});

/**
 * The value at a field path — for a path ending in `[]`, the array itself;
 * `undefined` when absent. An array step before the last reads its first element.
 */
export const get_id_field = (params: unknown, path: string): unknown => {
	let value = params;
	const steps = to_steps(path);
	for (let i = 0; i < steps.length; i++) {
		const step = steps[i]!;
		if (value === null || typeof value !== 'object') return undefined;
		value = (value as Record<string, unknown>)[step.key];
		if (step.array && i < steps.length - 1) value = Array.isArray(value) ? value[0] : undefined;
	}
	return value;
};

/**
 * A copy of `params` with the value at a field path replaced — for a path
 * ending in `[]`, `value` is the whole array.
 */
export const with_id_field = (
	params: Record<string, unknown>,
	path: string,
	value: unknown
): Record<string, unknown> => {
	const copy = structuredClone(params);
	const steps = to_steps(path);
	let target: Record<string, unknown> = copy;
	for (let i = 0; i < steps.length - 1; i++) {
		const step = steps[i]!;
		let next = target[step.key];
		if (step.array) next = Array.isArray(next) ? next[0] : undefined;
		if (next === null || typeof next !== 'object') {
			throw new Error(`id seeding: params have no object at ${path}`);
		}
		target = next as Record<string, unknown>;
	}
	target[steps.at(-1)!.key] = value;
	return copy;
};

/** The nil uuid. */
export const NIL_UUID = '00000000-0000-0000-0000-000000000000';

/**
 * The nil of a field by its detected format, built from A's value so a
 * format's prefix survives: the nil uuid, the 64 hex digits zeroed, an API
 * token id's body zeroed. A name-detected field has none (`undefined`).
 *
 * @param detected - what made the field an id
 * @param value - A's value at the field (one element for an array path)
 */
export const to_nil_id = (detected: IdAccessDetection, value: unknown): unknown => {
	switch (detected) {
		case 'uuid':
			return NIL_UUID;
		case 'hash':
			return typeof value === 'string' ? value.replace(/[0-9a-f]{64}/, '0'.repeat(64)) : undefined;
		case 'token':
			return typeof value === 'string' && value.startsWith(API_TOKEN_ID_PREFIX)
				? `${API_TOKEN_ID_PREFIX}${'0'.repeat(value.length - API_TOKEN_ID_PREFIX.length)}`
				: undefined;
		case 'name':
			return undefined;
	}
};

// -- the runner -------------------------------------------------------------

/**
 * One answer as the runner compares it: the status, the body (the `result`
 * or the `error`), every header but `VOLATILE_HEADER_NAMES` and `set-cookie`
 * by value, and every `Set-Cookie` line in order. A header that tells a real
 * row from a missing one is what the mask has to hide too.
 */
export interface IdSeededAnswer {
	readonly status: number;
	readonly body: unknown;
	readonly headers: Readonly<Record<string, string>>;
	readonly set_cookies: ReadonlyArray<string>;
}

/**
 * The compared form of a raw RPC answer — see `IdSeededAnswer`.
 *
 * @param raw - the unparsed answer
 * @param method - the method called, for a malformed envelope's error
 */
export const to_id_seeded_answer = (raw: RpcCallRawResult, method: string): IdSeededAnswer => {
	const res = parse_rpc_call_result(raw, method);
	const headers: Record<string, string> = {};
	for (const name of Object.keys(raw.headers).sort()) {
		if (name === 'set-cookie' || VOLATILE_HEADER_NAMES.includes(name)) continue;
		headers[name] = raw.headers[name]!;
	}
	return {
		status: res.status,
		body: res.ok ? res.result : res.error,
		headers,
		set_cookies: [...raw.set_cookies]
	};
};

/**
 * The refusal an answer carries: its error code (`data.reason`, where every
 * JSON-RPC error puts it) when its status is a 4xx, else `null` — an
 * admission, a 5xx, or a 4xx naming no code.
 *
 * @param answer - the compared answer
 */
export const to_id_answer_refusal = (answer: IdSeededAnswer): string | null => {
	if (answer.status < 400 || answer.status >= 500) return null;
	const { body } = answer;
	if (body === null || typeof body !== 'object') return null;
	const data = (body as { data?: unknown }).data;
	if (data === null || typeof data !== 'object') return null;
	const reason = (data as { reason?: unknown }).reason;
	return typeof reason === 'string' ? reason : null;
};

/** What one leveled field's boundary did: whether each side deviated. */
export interface IdLevelObservation {
	readonly path: string;
	/** The caller one level below answered unlike nil. */
	readonly below_deviates: boolean;
	/** The status the caller one level below got. */
	readonly below_status: number;
	/** The refusal the caller one level below got (`to_id_answer_refusal`), `null` when none. */
	readonly below_refusal: string | null;
	/** The caller at the level answered as nil. */
	readonly at_deviates: boolean;
}

/**
 * The level deviations' two-way check: a deviation the seeder doesn't list
 * fails, and so does a listed one that no longer deviates, deviates on the
 * other side, or names a field no call reached — unless the seeder's
 * `unseeded` says why that field went uncalled. A listed `below` deviation
 * that holds must be the refusal it names: a 4xx whose code is its
 * `refusal`, never an admission.
 *
 * @param method - the method, for the lines
 * @param observed - what each leveled field's boundary did
 * @param declared - the seeder's `level_deviations`
 * @param unseeded - the seeder's `unseeded`, the fields its params may leave out
 * @returns one line per offense, `[]` when the two agree
 */
export const check_id_level_deviations = (
	method: string,
	observed: ReadonlyArray<IdLevelObservation>,
	declared: Readonly<Record<string, IdLevelDeviation>>,
	unseeded: Readonly<Record<string, string>> = {}
): Array<string> => {
	const problems: Array<string> = [];
	for (const { path, below_deviates, below_status, below_refusal, at_deviates } of observed) {
		const deviation = Object.hasOwn(declared, path) ? declared[path]! : null;
		const listed = deviation?.side ?? null;
		if (deviation?.side === 'below' && below_deviates && below_refusal !== deviation.refusal) {
			problems.push(
				`below deviation not its refusal: ${method}.${path} — the caller one level below must be refused with ${deviation.refusal}, ` +
					(below_refusal !== null
						? `and was refused with ${below_refusal}`
						: below_status < 400
							? 'and was not refused: an admission is a mask leak, never a deviation'
							: `and was refused (status ${below_status}) naming no data.reason`)
			);
		}
		if (below_deviates && listed !== 'below') {
			problems.push(
				`level deviation not listed: ${method}.${path} (below) — the caller one level below answers unlike nil: a mask leak, or a level_deviations entry with its reason`
			);
		}
		if (at_deviates && listed !== 'at') {
			problems.push(
				`level deviation not listed: ${method}.${path} (at) — the caller at the level answers as nil: the handler asks more than the field declares, or a level_deviations entry with its reason`
			);
		}
		if (listed !== null && !(listed === 'below' ? below_deviates : at_deviates)) {
			problems.push(
				`stale level deviation: ${method}.${path} (${listed}) — it no longer deviates there; drop or move its level_deviations entry`
			);
		}
	}
	const called = new Set(observed.map((o) => o.path));
	for (const path of Object.keys(declared)) {
		if (!called.has(path) && !Object.hasOwn(unseeded, path)) {
			problems.push(
				`level deviation never called: ${method}.${path} — no call reached the field, so nothing checked it deviates`
			);
		}
	}
	return problems;
};

/** A field's nil answer, and the arm its calls took. */
export interface IdArmNil {
	readonly path: string;
	readonly arm: number;
	readonly nil: IdSeededAnswer;
}

/** A leveled field's nil, with what its call at the level answered (`null` before it runs, or at `manage`). */
export interface IdLeveledNil extends IdArmNil {
	readonly at: IdSeededAnswer | null;
}

/**
 * The nils an arm's control must answer unlike — the fields whose plant no
 * other call proved: every unleveled field of the arm, and every leveled
 * one whose call at the level answered as its nil (a listed `at`
 * deviation, or a failure about to be reported), since that call then
 * proved nothing. A leveled field whose call at the level answered otherwise
 * is proved by it; one at `manage` (`at` still `null`) has the control as
 * that call, which the deviation check compares.
 *
 * @param arm - the arm whose control runs
 * @param unleveled - the unleveled fields' nils, every arm's
 * @param leveled - the leveled fields' nils and calls at the level, every arm's
 * @returns the arm's fields and nils, unleveled first, each in path order
 */
export const to_control_nils = (
	arm: number,
	unleveled: ReadonlyArray<IdArmNil>,
	leveled: ReadonlyArray<IdLeveledNil>
): Array<{ path: string; nil: IdSeededAnswer }> => [
	...unleveled.filter((f) => f.arm === arm).map(({ path, nil }) => ({ path, nil })),
	...leveled
		.filter((f) => f.arm === arm && f.at !== null && deep_equal(f.at, f.nil))
		.map(({ path, nil }) => ({ path, nil }))
];

const show = (answer: IdSeededAnswer | null): string => JSON.stringify(answer);

/** Refuse a world whose owner holds a global `admin` or `keeper` role, read as the keeper. */
const assert_owner_not_admin = async (
	fixture: TestFixture,
	rpc_path: string,
	method: string,
	world: IdSeededWorld
): Promise<void> => {
	const res = await rpc_call({
		app: fixture.fresh_transport(),
		path: rpc_path,
		method: 'admin_account_list',
		// every account since this test's `_testing_reset`, a handful
		params: { limit: 100 },
		headers: fixture.create_session_headers()
	});
	assert.ok(res.ok, `id seeding: admin_account_list failed: ${JSON.stringify(res)}`);
	const { accounts } = res.result as {
		accounts: Array<{
			account: { id: string };
			role_grants: Array<{ role: string; scope_id: string | null }>;
		}>;
	};
	const entry = accounts.find((a) => a.account.id === world.owner.account.id);
	assert.ok(entry, `id seeding: ${method}: the world's owner is not listed by admin_account_list`);
	const global_admin = entry.role_grants.find(
		(g) => g.scope_id === null && (g.role === ROLE_ADMIN || g.role === ROLE_KEEPER)
	);
	assert.ok(
		global_admin === undefined,
		`world owner holds admin or keeper: ${method} (${global_admin?.role}) — state why in admin_owner`
	);
};

/** A named masked field, its arm and its two params, planned before any call. */
interface PlannedField {
	readonly field: IdMaskedField;
	readonly arm: number;
	/** A's params with the field taken from B's. */
	readonly foreign_params: IdSeederParams;
	/** A's params with the field nil. */
	readonly nil_params: IdSeederParams;
	/** `null` for an unleveled field. */
	readonly boundary: IdLevelBoundary | null;
}

/** A leveled field's calls: the below and nil calls, and the call at its level. */
interface LeveledCall extends IdLeveledNil {
	readonly boundary: IdLevelBoundary;
	/** A's params with the field taken from B's. */
	readonly params: IdSeederParams;
	readonly below: IdSeededAnswer;
	/** The call at the level; the arm's control at `manage`. */
	at: IdSeededAnswer | null;
}

/** The describe holding the coverage check and one test per seeded method. */
export const ID_SEEDING_TITLE = 'id seeding';

/** The coverage test's name. */
export const ID_SEEDING_COVERAGE_TEST_NAME =
	'every masked method has an id seeder, or a skip gives its reason';

/** Options for `register_id_seeding_tests`. */
export interface IdSeedingTestOptions extends IdSeedingCoverageOptions {
	/** The request-response specs of the mounted RPC surface. */
	readonly specs: ReadonlyArray<IdSeedingSpec>;
	readonly setup_test: SetupTest;
	readonly rpc_path: string;
	readonly capabilities: BackendCapabilities;
}

/**
 * Register the coverage test and one seeded-foreign test per seeded method —
 * see the module doc. Each field's level comes from the specs under test (or
 * the mounting's census overrides), so a spec that changes a declaration moves
 * the boundary held here with it; for
 * the spine's cell verbs, `docs/security.md`'s cell verb table holds the specs
 * (`src/test/auth/cell_action_specs.verb_table.test.ts`), and a consumer's own
 * verbs are held to their statement by nothing but review.
 *
 * @param options - the mounted specs, the tables, setup and RPC path
 */
export const register_id_seeding_tests = (options: IdSeedingTestOptions): void => {
	const { specs, setup_test, rpc_path, capabilities } = options;
	const context: IdSeedingContext = { rpc_path, capabilities };
	describe(ID_SEEDING_TITLE, () => {
		test(ID_SEEDING_COVERAGE_TEST_NAME, () => {
			assert_id_seeding_coverage(specs, options);
		});
		for (const { spec, seeder, masked } of to_id_seeding_plan(specs, options)) {
			const { method } = spec;
			const call = (fixture: TestFixture, caller: IdSeededPrincipal, params: unknown) =>
				rpc_call_raw({
					app: fixture.fresh_transport(),
					path: rpc_path,
					method,
					params,
					headers: caller.create_session_headers()
				}).then((raw) => to_id_seeded_answer(raw, method));

			if (masked.length === 0) {
				test(`${method}: the owner's control call answers`, async () => {
					const fixture = await setup_test();
					const a = await seeder.world(fixture, context);
					for (const params of to_arms(seeder.params(a))) {
						const control = await call(fixture, a.owner, params);
						assert.ok(control.status < 500, `${method}: control answered ${show(control)}`);
					}
				});
				continue;
			}

			test(`${method}: an id out of the caller's reach answers as nil, one in reach does not`, async () => {
				const fixture = await setup_test();
				const a = await seeder.world(fixture, context);
				const b = await seeder.world(fixture, context);
				if (seeder.admin_owner === undefined) {
					await assert_owner_not_admin(fixture, rpc_path, method, a);
				}
				const arms_a = to_arms(seeder.params(a));
				const arms_b = to_arms(seeder.params(b));
				assert.strictEqual(
					arms_a.length,
					arms_b.length,
					`${method}: the two worlds' params have different arms`
				);
				// A's owner calls throughout; a leveled field's level is a grant B's world gives it
				const raise = async (path: string, level: IdLevel): Promise<void> => {
					await seeder.levels![path]!(fixture, context, b, a.owner, level);
				};
				// each named field's arm and params, before any call
				const planned: Array<PlannedField> = [];
				for (const field of masked) {
					const array = field.path.endsWith('[]');
					const one = (v: unknown): unknown => (array ? (Array.isArray(v) ? v[0] : undefined) : v);
					const arm = arms_a.findIndex(
						(params) => one(get_id_field(params, field.path)) !== undefined
					);
					if (arm === -1 && Object.hasOwn(seeder.unseeded ?? {}, field.path)) continue;
					const params_a = arms_a[arm];
					const value_b = arm === -1 ? undefined : one(get_id_field(arms_b[arm], field.path));
					assert.ok(
						params_a !== undefined && value_b !== undefined,
						`masked field unseeded: ${method}.${field.path} — name it in the seeder's params or its unseeded table`
					);
					const value_a = one(get_id_field(params_a, field.path));
					assert.notDeepEqual(
						value_b,
						value_a,
						`${method}.${field.path}: the two worlds name the same row — each world must seed its own`
					);
					const nil = Object.hasOwn(seeder.nil ?? {}, field.path)
						? seeder.nil![field.path]
						: to_nil_id(field.detected, value_a);
					assert.ok(nil !== undefined, `no nil for ${method}.${field.path}`);
					assert.notDeepEqual(
						nil,
						value_a,
						`${method}.${field.path}: its nil is the owner's own value — give the seeder's nil`
					);
					const wrap = (v: unknown): unknown => (array ? [v] : v);
					planned.push({
						field,
						arm,
						foreign_params: with_id_field(params_a, field.path, wrap(value_b)),
						nil_params: with_id_field(params_a, field.path, wrap(nil)),
						boundary: Object.hasOwn(seeder.levels ?? {}, field.path)
							? to_id_level_boundary(field.token)
							: null
					});
				}
				assert.ok(
					planned.length > 0,
					`${method}: no masked field was named — the params name none of ${masked.map((f) => f.path).join(', ')}`
				);
				// a foreign id and the nil, as the same caller holding the same grants: equal, below 500
				const call_pair = async (
					entry: PlannedField
				): Promise<{ foreign: IdSeededAnswer; nil: IdSeededAnswer }> => {
					const foreign = await call(fixture, a.owner, entry.foreign_params);
					const nil = await call(fixture, a.owner, entry.nil_params);
					assert.ok(
						nil.status < 500,
						`${method}.${entry.field.path}: a nil id answered ${show(nil)}`
					);
					assert.ok(
						foreign.status < 500,
						`${method}.${entry.field.path}: a foreign id answered ${show(foreign)}`
					);
					return { foreign, nil };
				};
				// the strangers first, before any raise or other call (one may write):
				// a leveled field's below caller may hold a grant (its own level's, or
				// one an earlier field's raise gave), so the stranger's side of every
				// leveled field is held here, as an unleveled field's is
				for (const entry of planned) {
					if (entry.boundary === null) continue;
					const { foreign, nil } = await call_pair(entry);
					assert.deepStrictEqual(
						foreign,
						nil,
						`${method}.${entry.field.path} (${entry.field.token}): a foreign id answers a stranger differently from nil — ` +
							`a mask bug or contract drift\n  foreign: ${show(foreign)}\n  nil:     ${show(nil)}`
					);
				}
				// the unleveled fields' nils, which the controls must answer unlike
				const unleveled: Array<IdArmNil> = [];
				// the leveled fields, in path order
				const leveled: Array<LeveledCall> = [];
				for (const entry of planned) {
					const { field, arm, boundary } = entry;
					// one level below B's row: a stranger, or the grant below the field's kind
					if (boundary !== null && boundary.below !== 'stranger') {
						await raise(field.path, boundary.below);
					}
					const { foreign, nil } = await call_pair(entry);
					if (boundary === null) {
						assert.deepStrictEqual(
							foreign,
							nil,
							`${method}.${field.path} (${field.token}): a foreign id answers differently from nil — ` +
								`a mask bug or contract drift\n  foreign: ${show(foreign)}\n  nil:     ${show(nil)}`
						);
						unleveled.push({ path: field.path, arm, nil });
					} else {
						leveled.push({
							path: field.path,
							boundary,
							arm,
							params: entry.foreign_params,
							below: foreign,
							nil,
							at: null
						});
					}
				}
				// the at calls, after every below call, since one may write
				for (const entry of leveled) {
					if (entry.boundary.at === 'owner') continue;
					await raise(entry.path, entry.boundary.at);
					entry.at = await call(fixture, a.owner, entry.params);
					assert.ok(
						entry.at.status < 500,
						`${method}.${entry.path}: the call at its level answered ${show(entry.at)}`
					);
				}
				// the controls last, as A's owner: one may delete, leave or revoke
				for (const [i, params] of arms_a.entries()) {
					const control = await call(fixture, a.owner, params);
					assert.ok(control.status < 500, `${method}: control answered ${show(control)}`);
					for (const { path, nil } of to_control_nils(i, unleveled, leveled)) {
						assert.notDeepEqual(
							control,
							nil,
							`${method}.${path}: the owner's own row answers as nil — the world doesn't plant ` +
								`what the params name\n  control: ${show(control)}`
						);
					}
					// at `manage` the caller at the level is the owner
					for (const entry of leveled) {
						if (entry.boundary.at === 'owner' && entry.arm === i) entry.at = control;
					}
				}
				const shown: Array<string> = [];
				const observed = leveled.map((entry): IdLevelObservation => {
					const below_deviates = !deep_equal(entry.below, entry.nil);
					const at_deviates = deep_equal(entry.at, entry.nil);
					if (
						below_deviates ||
						at_deviates ||
						Object.hasOwn(seeder.level_deviations ?? {}, entry.path)
					) {
						shown.push(
							`${entry.path} (below: ${entry.boundary.below}, at: ${entry.boundary.at})` +
								`\n    below: ${show(entry.below)}\n    nil:   ${show(entry.nil)}\n    at:    ${show(entry.at)}`
						);
					}
					return {
						path: entry.path,
						below_deviates,
						below_status: entry.below.status,
						below_refusal: to_id_answer_refusal(entry.below),
						at_deviates
					};
				});
				const problems = check_id_level_deviations(
					method,
					observed,
					seeder.level_deviations ?? {},
					seeder.unseeded ?? {}
				);
				assert.ok(
					problems.length === 0,
					`level boundary failed:\n  ${problems.join('\n  ')}\n  ${shown.join('\n  ')}`
				);
			});
		}
	});
};

// -- the spine's seeders ----------------------------------------------------

/**
 * A JSON-RPC call a world seeder makes through the backend's public verbs,
 * which must succeed: `method` with `params` on a fresh transport, under
 * `caller`'s session. A consumer's seeders build their worlds with it, as the
 * spine's do.
 *
 * @param fixture - the test's fixture
 * @param context - the seeding context, for the backend's RPC path
 * @param caller - whose session the call carries (an account, or the fixture's keeper)
 * @param method - the method to call
 * @param params - its params
 * @returns the call's result
 * @throws AssertionError - naming the method and the response when the call fails
 */
export const id_seed_call = async (
	fixture: TestFixture,
	context: IdSeedingContext,
	caller: Pick<TestAccount, 'create_session_headers'>,
	method: string,
	params: unknown
): Promise<any> => {
	const res = await rpc_call({
		app: fixture.fresh_transport(),
		path: context.rpc_path,
		method,
		params,
		headers: caller.create_session_headers()
	});
	assert.ok(res.ok, `id seeding: ${method} failed while seeding: ${JSON.stringify(res)}`);
	return res.result;
};

/** A short random suffix for seeded names. */
const seed_suffix = (): string => crypto.randomUUID().replaceAll('-', '').slice(0, 10);

/** A fresh account and its own session id. */
const session_world: IdWorldSeeder = async (fixture, context) => {
	const owner = await fixture.create_account();
	const { sessions } = await id_seed_call(
		fixture,
		context,
		owner,
		'account_session_list',
		undefined
	);
	const session = (sessions as Array<{ id: string; is_current: boolean }>).find(
		(s) => s.is_current
	);
	assert.ok(session, 'id seeding: the fresh account lists no current session');
	return { owner, rows: { session_id: session.id } };
};

/** A fresh account and an API token it created. */
const token_world: IdWorldSeeder = async (fixture, context) => {
	const owner = await fixture.create_account();
	const token = await id_seed_call(fixture, context, owner, 'account_token_create', {
		name: 'id seeding',
		scope: { kind: 'full' },
		lifetime: { kind: 'eternal' }
	});
	return { owner, rows: { token_id: token.id } };
};

/** A fresh account, its own account id. */
const account_world: IdWorldSeeder = async (fixture) => {
	const owner = await fixture.create_account();
	return { owner, rows: { account_id: owner.account.id } };
};

/** A fresh account holding a pending `admin` offer from the keeper. */
const offer_recipient_world: IdWorldSeeder = async (fixture, context) => {
	const owner = await fixture.create_account();
	const { offer } = await id_seed_call(fixture, context, fixture, 'role_grant_offer_create', {
		to_account_id: owner.account.id,
		role: ROLE_ADMIN
	});
	return { owner, rows: { offer_id: offer.id } };
};

/** A fresh admin with a pending offer it made to a fresh account. */
const offer_grantor_world: IdWorldSeeder = async (fixture, context) => {
	const owner = await fixture.create_account({ roles: [ROLE_ADMIN] });
	const recipient = await fixture.create_account();
	const { offer } = await id_seed_call(fixture, context, owner, 'role_grant_offer_create', {
		to_account_id: recipient.account.id,
		role: ROLE_ADMIN
	});
	return { owner, rows: { offer_id: offer.id } };
};

/** The child kind the cell world's root admits under a gated create authorizer. */
const SEEDED_CHILD_KIND = 'seeded';

/**
 * A fresh account owning a private root cell with a private child, the child
 * an item of the root and its `link` field, and a viewer grant on the root to
 * the keeper's actor. On a backend serving facts (`fact_serving`) the child's
 * `data` names a fact the owner holds, put through `_testing_put_fact`, so
 * `rows.fact_ref` is a ref `cell_list` filters by. On a backend mounting the
 * test create authorizer
 * (`cell_gated_create`) the root's policy admits the child's kind, which that
 * authorizer requires of every contribution; elsewhere the root has none.
 */
const cell_world: IdWorldSeeder = async (fixture, context) => {
	const owner = await fixture.create_account();
	const { cell: root } = await id_seed_call(fixture, context, owner, 'cell_create', {
		data: { seeded: 'root' },
		...(context.capabilities.cell_gated_create && {
			policy: { [SEEDED_CHILD_KIND]: {} }
		})
	});
	const fact_ref = context.capabilities.fact_serving
		? await cross_put_fact(fixture, context.rpc_path, {
				content: `id seeding ${seed_suffix()}`,
				holder: owner.actor.id
			})
		: undefined;
	const { cell: child } = await id_seed_call(fixture, context, owner, 'cell_create', {
		data: { seeded: 'child', ...(fact_ref !== undefined && { attachment: fact_ref }) },
		kind: SEEDED_CHILD_KIND,
		parent_id: root.id
	});
	await id_seed_call(fixture, context, owner, 'cell_item_insert', {
		parent_id: root.id,
		child_id: child.id,
		position: 'a0'
	});
	await id_seed_call(fixture, context, owner, 'cell_field_set', {
		source_id: root.id,
		name: 'link',
		target_id: child.id
	});
	const { grant } = await id_seed_call(fixture, context, owner, 'cell_grant_create', {
		cell_id: root.id,
		level: 'viewer',
		principal: { kind: 'actor', actor_id: fixture.actor.id }
	});
	return {
		owner,
		rows: {
			root_id: root.id,
			child_id: child.id,
			child_root_id: child.root_id,
			...(fact_ref !== undefined && { fact_ref }),
			actor_id: owner.actor.id,
			grantee_actor_id: fixture.actor.id,
			grant_id: grant.id
		}
	};
};

/**
 * A fresh account and a fresh member, both granted `SPINE_PARTICIPANT_ROLE` in
 * a fresh `space` scope by the keeper (`role_grant_assign`). The member's
 * username starts `seeded_member_`; `rows.scope_id` is the scope, which the
 * `actor_search` reach suite reads.
 */
const actor_search_world: IdWorldSeeder = async (fixture, context) => {
	const scope_id = await create_spine_space_scope(context.rpc_path)(fixture);
	const owner = await fixture.create_account({ username: `seeded_owner_${seed_suffix()}` });
	const member = await fixture.create_account({ username: `seeded_member_${seed_suffix()}` });
	for (const account of [owner, member]) {
		await id_seed_call(fixture, context, fixture, 'role_grant_assign', {
			to_account_id: account.account.id,
			role: SPINE_PARTICIPANT_ROLE,
			scope_kind: SPINE_SCOPE_KIND,
			scope_id
		});
	}
	return { owner, rows: { scope_id, member_actor_id: member.actor.id } };
};

/**
 * A fresh root owner and a fresh author: the owner's root (a parentless
 * non-`space` kind) carries a policy gating the author's contribution kind
 * on review; the author's contribution is admitted by the owner, then edited
 * by the author — staged, the edit needing review — so `rows.proposal_id` is
 * the author's open proposal on it, `rows.cell_id` the contribution and
 * `rows.root_id` the root, and `accounts.author` the author, who alone
 * grants on the contribution. `as_author` makes the author the world's owner
 * (the caller), for `cell_proposal_withdraw`; else the root owner, the
 * proposal's reviewer. Needs a backend mounting the test contribution
 * authorizer (`cell_gated_create`): with none no write is ever staged.
 */
const create_proposal_world =
	(as_author: boolean): IdWorldSeeder =>
	async (fixture, context) => {
		const root_owner = await fixture.create_account();
		const author = await fixture.create_account();
		const { cell: root } = await id_seed_call(fixture, context, root_owner, 'cell_create', {
			kind: 'seeded_root',
			data: { seeded: 'proposal root' },
			// public, so the author can contribute under it
			visibility: 'public',
			policy: { [SEEDED_CHILD_KIND]: { review_required: true } }
		});
		const { cell } = await id_seed_call(fixture, context, author, 'cell_create', {
			data: { seeded: 'contribution' },
			kind: SEEDED_CHILD_KIND,
			parent_id: root.id
		});
		await id_seed_call(fixture, context, root_owner, 'cell_review', {
			cell_id: cell.id,
			verdict: 'admit',
			expected_revision: 0
		});
		const { proposal } = await id_seed_call(fixture, context, author, 'cell_update', {
			cell_id: cell.id,
			data: { seeded: 'proposed' }
		});
		return {
			owner: as_author ? author : root_owner,
			rows: { proposal_id: proposal.id, cell_id: cell.id, root_id: root.id },
			accounts: { author }
		};
	};

const PROPOSAL_LIST_DEVIATION =
	"the list is the caller's own proposals and those under roots it reviews: a viewer of the cell or root who is neither lists none, as for a nil id";

const CELL_LIST_REF_UNSEEDED =
	'a fact ref needs a fact the owner holds, put through _testing_put_fact, so only a backend serving facts (fact_serving) seeds one';

/** Options for `cell_grant_level`. */
export interface CellGrantLevelOptions {
	/** The `accounts` key of the principal who grants; default the world's owner. */
	readonly by?: string;
	/**
	 * `rows` keys of the cells the call reads beside the field's own, granted
	 * `viewer` at every level: a relation's far end, which a relation read
	 * drops when the caller can't view it.
	 */
	readonly also_view?: ReadonlyArray<string>;
}

/**
 * The `IdLevelRaise` of a field naming a cell: a `cell_grant_create` on the
 * cell at `rows[row]`, `viewer` for `view` and `editor` for `edit` (an upsert,
 * so a second call raises the first grant), to the caller's actor, made by the
 * world's owner or `options.by`.
 *
 * @param row - the `rows` key of the cell the field names (or, for a filter, the cell it finds)
 * @param options - who grants, and the cells read beside it
 */
export const cell_grant_level =
	(row: string, options: CellGrantLevelOptions = {}): IdLevelRaise =>
	async (fixture, context, world, caller, level) => {
		const { by, also_view = [] } = options;
		const granter = by === undefined ? world.owner : world.accounts?.[by];
		assert.ok(granter, `id seeding: the world has no account ${by} to grant on ${row}`);
		const grant = async (key: string, cell_level: 'viewer' | 'editor'): Promise<void> => {
			const cell_id = world.rows[key];
			assert.ok(cell_id !== undefined, `id seeding: the world has no row ${key} to grant on`);
			await id_seed_call(fixture, context, granter, 'cell_grant_create', {
				cell_id,
				level: cell_level,
				principal: { kind: 'actor', actor_id: caller.actor.id }
			});
		};
		await grant(row, level === 'view' ? 'viewer' : 'editor');
		for (const key of also_view) await grant(key, 'viewer');
	};

/** The cell world's root, the cell most of its fields name. */
const ROOT = cell_grant_level('root_id');
/** The cell world's child. */
const CHILD = cell_grant_level('child_id');
/** The root, its child viewable too: a relation list off the root drops an edge it can't see the far end of. */
const ROOT_AND_LINK = cell_grant_level('root_id', { also_view: ['child_id'] });
/** The child, the root viewable too: the far end of an edge into the child. */
const CHILD_AND_LINK = cell_grant_level('child_id', { also_view: ['root_id'] });
/** The proposal world's contribution, which only its author grants on. */
const CONTRIBUTION = cell_grant_level('cell_id', { by: 'author' });

/** A seeder over `cell_world`, each leveled field's raise in `levels`. */
const cell = (
	params: (rows: Readonly<Record<string, string>>) => Record<string, unknown>,
	levels: Readonly<Record<string, IdLevelRaise>>,
	extra: Partial<IdSeeder> = {}
): IdSeeder => ({ world: cell_world, params: (w) => params(w.rows), levels, ...extra });

/**
 * The spine's seeders, inherited by every `describe_spine_cross_suites` call:
 * sessions, tokens, the account, offers, cells, cell relations and grants,
 * and `actor_search`, each over a world of fresh accounts built through the
 * standard verbs. A backend replaces one only with `replaces_inherited`.
 *
 * Every cell field is leveled through `cell_grant_level`: B's owner (or, on a
 * contribution, its author) grants A's owner on the cell the field names, or
 * for a filter the cell it finds, plus a `viewer` grant on what a relation
 * read off it needs to see.
 *
 * The `actor_search` world grants `SPINE_PARTICIPANT_ROLE` in a `space` scope,
 * so a backend mounting `actor_search` without that role replaces or skips it.
 * A replacement names its scope at `rows.scope_id`: the reach suite then seeds
 * its held and foreign scopes from it, rather than its fixed ids.
 */
export const SPINE_ID_SEEDERS: Readonly<Record<string, IdSeeder>> = {
	account_session_revoke: {
		world: session_world,
		params: (w) => ({ session_id: w.rows.session_id })
	},
	account_token_revoke: { world: token_world, params: (w) => ({ token_id: w.rows.token_id }) },
	account_delete: { world: account_world, params: (w) => ({ account_id: w.rows.account_id }) },
	role_grant_offer_list: {
		world: account_world,
		params: (w) => ({ account_id: w.rows.account_id })
	},
	role_grant_offer_history: {
		world: account_world,
		params: (w) => ({ account_id: w.rows.account_id })
	},
	role_grant_offer_accept: {
		world: offer_recipient_world,
		params: (w) => ({ offer_id: w.rows.offer_id })
	},
	role_grant_offer_decline: {
		world: offer_recipient_world,
		params: (w) => ({ offer_id: w.rows.offer_id })
	},
	role_grant_offer_retract: {
		world: offer_grantor_world,
		params: (w) => ({ offer_id: w.rows.offer_id }),
		admin_owner:
			"the default offer predicate admits only a global admin as grantor; retract is keyed to the grantor's actor alone, with no admin reach"
	},
	cell_create: cell(
		(r) => ({ data: { seeded: 'created' }, kind: SEEDED_CHILD_KIND, parent_id: r.root_id }),
		{ parent_id: ROOT }
	),
	cell_get: cell((r) => ({ id: r.root_id }), { id: ROOT }),
	cell_update: cell((r) => ({ cell_id: r.root_id, data: { seeded: 'updated' } }), {
		cell_id: ROOT
	}),
	cell_delete: cell((r) => ({ cell_id: r.root_id }), { cell_id: ROOT }),
	// one filter per arm: `cell_list` ANDs its filters, so a foreign id beside
	// the owner's others would answer empty whatever the mask did; a filter's
	// level is a grant on the cell it finds (`root_id` finds the child, not the root)
	cell_list: {
		world: cell_world,
		params: (w) => [
			{ ids: [w.rows.child_id] },
			{ created_by: w.rows.actor_id },
			{ root_id: w.rows.child_root_id },
			...(w.rows.fact_ref === undefined ? [] : [{ ref: w.rows.fact_ref }])
		],
		unseeded: { ref: CELL_LIST_REF_UNSEEDED },
		levels: { 'ids[]': CHILD, created_by: ROOT, root_id: CHILD, ref: CHILD }
	},
	cell_clone: cell((r) => ({ source_id: r.root_id }), { source_id: ROOT }),
	cell_review: cell((r) => ({ cell_id: r.child_id, verdict: 'reject', expected_revision: 0 }), {
		cell_id: CHILD
	}),
	cell_review_list: cell((r) => ({ cell_id: r.child_id }), { cell_id: CHILD }),
	// one filter per arm, as `cell_list`: a foreign id beside the owner's other
	// filter would answer empty whatever the mask did
	cell_proposal_list: {
		world: create_proposal_world(false),
		params: (w) => [{ cell_id: w.rows.cell_id }, { root_id: w.rows.root_id }],
		// the root is public, so the stranger below already views it: only the
		// side at the level bites on `root_id`
		levels: { cell_id: CONTRIBUTION, root_id: cell_grant_level('root_id') },
		level_deviations: {
			cell_id: { side: 'at', reason: PROPOSAL_LIST_DEVIATION },
			root_id: { side: 'at', reason: PROPOSAL_LIST_DEVIATION }
		}
	},
	cell_proposal_review: {
		world: create_proposal_world(false),
		params: (w) => ({ proposal_id: w.rows.proposal_id, verdict: 'reject', expected_revision: 0 }),
		levels: { proposal_id: CONTRIBUTION },
		level_deviations: {
			proposal_id: {
				side: 'at',
				reason:
					"a proposal is seen by its author and its root's reviewers alone: a viewer of its cell who is neither gets the 404 mask, as for a nil id"
			}
		}
	},
	cell_proposal_withdraw: {
		world: create_proposal_world(true),
		params: (w) => ({ proposal_id: w.rows.proposal_id })
	},
	cell_policy_set: cell(
		(r) => ({ cell_id: r.root_id, policy: null }),
		{ cell_id: ROOT },
		{
			level_deviations: {
				cell_id: {
					side: 'below',
					refusal: ERROR_CELL_POLICY_MANAGE_ONLY,
					reason:
						'the policy write masks at view, not manage: an editor is told 403 cell_policy_manage_only where the other manage verbs answer the 404 mask'
				}
			}
		}
	),
	cell_grant_create: cell(
		(r) => ({
			cell_id: r.root_id,
			level: 'editor',
			principal: { kind: 'actor', actor_id: r.grantee_actor_id }
		}),
		{ cell_id: ROOT }
	),
	// the grant is on the root
	cell_grant_revoke: cell((r) => ({ grant_id: r.grant_id }), { grant_id: ROOT }),
	cell_grant_list: cell((r) => ({ cell_id: r.root_id }), { cell_id: ROOT }),
	cell_audit_list: cell((r) => ({ cell_id: r.root_id }), { cell_id: ROOT }),
	cell_field_set: cell((r) => ({ source_id: r.root_id, name: 'other', target_id: r.child_id }), {
		source_id: ROOT,
		target_id: CHILD
	}),
	cell_field_delete: cell((r) => ({ source_id: r.root_id, name: 'link' }), { source_id: ROOT }),
	cell_field_list: {
		world: cell_world,
		params: (w) => [{ source_id: w.rows.root_id }, { target_id: w.rows.child_id }],
		levels: { source_id: ROOT_AND_LINK, target_id: CHILD_AND_LINK }
	},
	cell_item_insert: cell((r) => ({ parent_id: r.root_id, child_id: r.child_id, position: 'a1' }), {
		parent_id: ROOT,
		child_id: CHILD
	}),
	// an edit of the parent alone: the child its slot holds stays hidden, so a
	// verb asking more of it than the slot's occupancy fails at the level
	cell_item_move: cell((r) => ({ parent_id: r.root_id, position: 'a0', new_position: 'a2' }), {
		parent_id: ROOT
	}),
	cell_item_delete: cell((r) => ({ parent_id: r.root_id, position: 'a0' }), { parent_id: ROOT }),
	cell_item_list: {
		world: cell_world,
		params: (w) => [{ parent_id: w.rows.root_id }, { child_id: w.rows.child_id }],
		levels: { parent_id: ROOT_AND_LINK, child_id: CHILD_AND_LINK }
	},
	actor_search: {
		world: actor_search_world,
		params: (w) => ({ query: 'seeded_member_', scope_ids: [w.rows.scope_id] })
	}
};
