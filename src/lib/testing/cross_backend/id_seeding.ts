import '../assert_dev_env.ts';

/**
 * The seeded-foreign runner: each masked id field an action takes answers a real
 * row the caller can't reach exactly as it answers a nil id, and the caller's
 * own row otherwise (`docs/security.md` §Authorization).
 *
 * A field is **masked** when its effective kind (the declared `id_access`, a
 * census override applied) is `view`, `edit`, `manage`, `member`, `own:*` or
 * `self_or_admin`, or `bound` to a masked field. `admin:*`, `target`, `public`
 * and `possession` stay declared, not tested. `delegated` is tested under its
 * override's kind. A masked field is **leveled** when it is `view`, `edit` or
 * `manage` and the seeder's `levels` covers it.
 *
 * Per method, an `IdSeeder` seeds two worlds, A and B, and the runner calls as
 * A's owner, on a fresh transport each time. A **foreign** call is A's params
 * with one field taken from B's (`[b]` for an array path), and a **nil** call
 * has that field nil (`[nil]`). Answers compare as `IdSeededAnswer`. In order:
 *
 * 1. **stranger** — each leveled field's foreign and nil calls, before any raise
 *    or other call, so the caller holds nothing on B's row. They must answer
 *    alike. This comes first since raises accumulate: later, a `view` field's
 *    caller may hold what an earlier field's raise granted;
 * 2. **below** — each masked field's foreign and nil calls, in path order, as
 *    the same caller holding the same grants. They must answer alike. Before a
 *    leveled `edit` or `manage` field's calls the caller is raised to the level
 *    just under it on B's row (`ID_LEVEL_BOUNDARIES`). Below a leveled `view`
 *    field is a stranger, so step 1's answers stand unless a raise has run;
 * 3. **at** — each leveled `view` or `edit` field's foreign call again, once the
 *    caller is raised to the level itself. It must answer unlike the field's
 *    nil, and not with a 4xx. It follows every below call since it may write;
 * 4. **control** — A's own params, once per arm (`IdSeeder.params`). It must
 *    answer unlike the nil of each field no at call proved (`to_control_nils`),
 *    which shows the world plants what the params name. For a leveled `manage`
 *    field it is also the call at the level, held as in step 3. It comes last
 *    since it may delete, leave or revoke.
 *
 * A leveled field whose boundary deviates from step 2 or 3 is listed in the
 * seeder's `level_deviations`, checked both ways (`check_id_level_deviations`).
 *
 * No call may answer a 5xx. World A's owner may hold no global `admin` or
 * `keeper` unless the seeder's `admin_owner` says why: an admin reaches every
 * row, so foreign would differ from nil with no mask bug. A seeder on a method
 * with no masked field runs only the control.
 *
 * The coverage check (`check_id_seeding_coverage`) holds every masked method of
 * the mounted RPC surface to a seeder, the backend's own or an inherited one
 * (`SPINE_ID_SEEDERS`), or a skip with its reason.
 *
 * Twin of the Rust `fuz_testing/src/id_seeding.rs`, which has no level
 * boundaries. The coverage lines both emit are the same word for word, in the
 * same order.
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
}

/** What a world seeder gets beside the fixture. */
export interface IdSeedingContext {
	/** The backend's JSON-RPC path. */
	readonly rpc_path: string;
	/** The backend's declared capabilities, for a world whose verbs a mount flag changes. */
	readonly capabilities: BackendCapabilities;
}

/**
 * Builds one world with fresh principals, through the backend's public verbs
 * where they can (`id_seed_call`). The runner calls it twice on one fixture for a
 * method with a masked field, and the two worlds must share no row.
 */
export type IdWorldSeeder = (
	fixture: TestFixture,
	context: IdSeedingContext
) => Promise<IdSeededWorld>;

export type IdSeederParams = Record<string, unknown>;

/** A seeder's params as a list of arms. */
const to_arms = (params: IdSeederParams | ReadonlyArray<IdSeederParams>): Array<IdSeederParams> =>
	Array.isArray(params) ? [...params] : [params as IdSeederParams];

/** A level the runner gives a caller on a row: what a `view` or an `edit` field asks. */
export type IdLevel = 'view' | 'edit';

/**
 * Gives `caller` exactly `level` on the row that `world`'s value of one field
 * names, through the backend's public verbs, plus whatever the call has to view
 * beside that row. The runner calls it on world B, for A's owner. An `edit` field
 * is raised twice, to `view` and later to `edit`.
 *
 * The runner never reads back what was granted. A raise that grants too much
 * below the level, or too little at it, shows as a deviation. One that grants too
 * little below goes unseen.
 *
 * Grants accumulate across a method's fields in path order, so a raise that also
 * grants another row (`also_view`) can lift a later field's below call over its
 * level.
 */
export type IdLevelRaise = (
	fixture: TestFixture,
	context: IdSeedingContext,
	world: IdSeededWorld,
	caller: IdSeededPrincipal,
	level: IdLevel
) => Promise<void>;

/**
 * A leveled field's boundary that deviates, by side. `below`: the caller one
 * level below answers unlike nil, with a 4xx whose `data.reason` is `refusal`, so
 * an admission can't pass as a deviation. `at`: the caller at the level answers
 * as nil, or with any 4xx. An `at` deviation is refused on a `manage` field,
 * whose call at the level is the owner's own control. `reason` says why the
 * deviation is accepted.
 */
export type IdLevelDeviation =
	| { readonly side: 'below'; readonly refusal: string; readonly reason: string }
	| { readonly side: 'at'; readonly reason: string };

/** How to seed a method's worlds and name their rows. */
export interface IdSeeder {
	readonly world: IdWorldSeeder;
	/**
	 * The control call's params, every masked id field naming this world's row.
	 *
	 * An array is one params per arm, and each field is tested in the first arm
	 * naming it. Use arms when the input takes exactly one of its masked fields
	 * (`cell_member_list`'s list or member), or when its masked fields jointly
	 * narrow a result (`cell_list`'s filters): beside the owner's other filters, a
	 * foreign id answers empty whatever the mask does.
	 */
	readonly params: (world: IdSeededWorld) => IdSeederParams | ReadonlyArray<IdSeederParams>;
	/**
	 * Field path → the field's nil, a value naming no row (one element for an
	 * array path). Required for a name-detected field, unless it is `unseeded` and
	 * the params leave it out. For any other it replaces the format's own
	 * (`to_nil_id`).
	 */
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
	/** Field path → how a leveled field's boundary deviates. An entry that stops deviating fails. */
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

/** The level boundary of each kind that has one. */
export const ID_LEVEL_BOUNDARIES: Readonly<Record<'view' | 'edit' | 'manage', IdLevelBoundary>> = {
	view: { below: 'stranger', at: 'view' },
	edit: { below: 'view', at: 'edit' },
	manage: { below: 'edit', at: 'owner' }
};

/**
 * The level boundary of a masked field's effective token, `null` for a kind
 * with none (`own`, `member`, `self_or_admin`, and `bound` whatever its target).
 */
export const to_id_level_boundary = (token: string): IdLevelBoundary | null =>
	Object.hasOwn(ID_LEVEL_BOUNDARIES, token)
		? ID_LEVEL_BOUNDARIES[token as keyof typeof ID_LEVEL_BOUNDARIES]
		: null;

/** The spec fields the runner reads. */
export type IdSeedingSpec = Pick<RequestResponseActionSpec, 'method' | 'input' | 'auth'>;

/** A masked field of a method, with what made it an id. */
export interface IdMaskedField {
	/** Keys joined by `.`, `[]` after an array, `{}` after a record, which the runner refuses. */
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

export interface IdSeedingCoverageOptions {
	/** Method → the backend's own seeder; `{}` adds none. */
	readonly seeders: Readonly<Record<string, IdSeeder>>;
	/** Method → why it has no seeder; `{}` declares none. */
	readonly skips: Readonly<Record<string, string>>;
	/** The mounting's id-access census overrides (`delegated` restated). */
	readonly overrides: Readonly<Record<string, IdAccessOverride>>;
	/**
	 * Seeders inherited from the spine; an unmounted one is fine.
	 *
	 * @default SPINE_ID_SEEDERS
	 */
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
 * Checks that every masked method of a mounted RPC surface has a seeder, or a
 * skip with its reason, and that the tables are well formed. One line per
 * problem, `[]` when there is none, in a deterministic order: table lines in
 * table order, then method lines by method (byte order), then stale lines in
 * table order.
 *
 * @param specs - the request-response specs of the mounted RPC surface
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
 * Throws when `check_id_seeding_coverage` finds a problem.
 *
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
 *
 * @throws Error on a path through a record (`{}`) or a nested array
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
 *
 * @throws Error when `params` has no object to hold the last key, or on a path
 * `get_id_field` refuses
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
 * by value, and every `Set-Cookie` line in order. A header can tell a real row
 * from a missing one too.
 */
export interface IdSeededAnswer {
	readonly status: number;
	readonly body: unknown;
	readonly headers: Readonly<Record<string, string>>;
	readonly set_cookies: ReadonlyArray<string>;
}

/**
 * The compared form of a raw RPC answer.
 *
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
	/** The caller at the level answered as nil, or was refused (a 4xx). */
	readonly at_deviates: boolean;
}

/**
 * The level deviations' two-way check: a deviation the seeder doesn't list
 * fails, and so does a listed one that no longer deviates, deviates on the
 * other side, or names a field no call reached — unless the seeder's
 * `unseeded` says why that field went uncalled. A listed `below` deviation must
 * also be its `refusal` (`IdLevelDeviation`).
 *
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
				`level deviation not listed: ${method}.${path} (at) — the caller at the level answers as nil or is refused: the handler asks more than the field declares, or a level_deviations entry with its reason`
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
 * Whether a call at a field's level deviates: it answered as the field's nil,
 * or was refused (a 4xx) all the same, so a handler asking more than the
 * field declares fails even when its refusal differs from the nil's. `false`
 * when `at` is `null`, the call not made yet.
 */
export const id_at_call_deviates = (at: IdSeededAnswer | null, nil: IdSeededAnswer): boolean =>
	at !== null && (deep_equal(at, nil) || (at.status >= 400 && at.status < 500));

/**
 * The nils an arm's control must answer unlike: those of the fields whose plant
 * no other call proved. They are every unleveled field of the arm, and every
 * leveled one whose call at the level deviated (`id_at_call_deviates`). A
 * leveled `manage` field, its `at` still `null`, is left out: the control is its
 * call at the level, which the deviation check compares.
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
		.filter((f) => f.arm === arm && id_at_call_deviates(f.at, f.nil))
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

export interface IdSeedingTestOptions extends IdSeedingCoverageOptions {
	/** The request-response specs of the mounted RPC surface. */
	readonly specs: ReadonlyArray<IdSeedingSpec>;
	readonly setup_test: SetupTest;
	readonly rpc_path: string;
	readonly capabilities: BackendCapabilities;
}

/**
 * Registers the coverage test and one test per seeded method, in a `describe`
 * titled `ID_SEEDING_TITLE`. A backend running `describe_spine_cross_suites`
 * passes `id_seeders` and `id_seeding_skips` there instead.
 *
 * Each field's level comes from the specs under test, or the census overrides, so
 * this holds a handler to its declaration, not the declaration to what it should
 * be.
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
				// whether a raise has run
				let raised = false;
				// A's owner calls throughout; a leveled field's level is a grant B's world gives it
				const raise = async (path: string, level: IdLevel): Promise<void> => {
					raised = true;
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
				// a foreign id and the nil, as the same caller holding the same grants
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
				// the strangers first, before any raise or other call (one may write)
				const stranger_answers: Map<
					PlannedField,
					{ foreign: IdSeededAnswer; nil: IdSeededAnswer }
				> = new Map();
				for (const entry of planned) {
					if (entry.boundary === null) continue;
					const { foreign, nil } = await call_pair(entry);
					stranger_answers.set(entry, { foreign, nil });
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
					// until a raise, the stranger pass's answers stand for a stranger's
					// below call. This assumes the unleveled fields' calls in between
					// wrote nothing
					const stranger = boundary?.below === 'stranger' && !raised;
					const { foreign, nil } =
						(stranger ? stranger_answers.get(entry) : undefined) ?? (await call_pair(entry));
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
					const at_deviates = id_at_call_deviates(entry.at, entry.nil);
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
 * A JSON-RPC call for a world seeder, which must succeed: `method` with `params`
 * on a fresh transport, under `caller`'s session.
 *
 * @param caller - an account, or the fixture itself for the keeper
 * @returns the call's result, not parsed against the method's output schema
 * @throws AssertionError naming the method and the response when the call fails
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

/** A fresh account, its own id the row. */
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

/** The child kind the cell world seeds. */
const SEEDED_CHILD_KIND = 'seeded';

/**
 * A fresh account owning a private root cell with a private child, the child
 * a member of the root and its `link` field, and a viewer grant on the root to
 * the keeper's actor. On a backend serving facts (`fact_serving`) the child's
 * `data` names a fact the owner holds, put through `_testing_put_fact`, so
 * `rows.fact_ref` is a ref `cell_list` filters by. The root has no kind, so
 * the test create authorizer (`cell_gated_create`) leaves the child open.
 */
const cell_world: IdWorldSeeder = async (fixture, context) => {
	const owner = await fixture.create_account();
	const { cell: root } = await id_seed_call(fixture, context, owner, 'cell_create', {
		data: { seeded: 'root' }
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
	await id_seed_call(fixture, context, owner, 'cell_member_insert', {
		list_id: root.id,
		member_id: child.id,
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
 * username starts `seeded_member_`, which the seeder's `query` finds.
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

const CELL_LIST_REF_UNSEEDED =
	'a fact ref needs a fact the owner holds, put through _testing_put_fact, so only a backend serving facts (fact_serving) seeds one';

export interface CellGrantLevelOptions {
	/**
	 * `rows` keys of the cells the call reads beside the field's own, granted
	 * `viewer` at every level: a relation's far end, which a relation read
	 * drops when the caller can't view it.
	 */
	readonly also_view?: ReadonlyArray<string>;
}

/**
 * The `IdLevelRaise` of a field naming a cell: a `cell_grant_create` on the
 * cell at `rows[row]`, `viewer` for `view` and `editor` for `edit`, to the
 * caller's actor, made by the world's owner. The grant is an upsert that sets the
 * level, so a later `viewer` on the same cell, an `also_view` one included,
 * lowers an `editor`.
 *
 * @param row - the `rows` key of the cell the field names (or, for a filter, the cell it finds)
 */
export const cell_grant_level =
	(row: string, options: CellGrantLevelOptions = {}): IdLevelRaise =>
	async (fixture, context, world, caller, level) => {
		const { also_view = [] } = options;
		const granter = world.owner;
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

/** A seeder over `cell_world`, each leveled field's raise in `levels`. */
const cell = (
	params: (rows: Readonly<Record<string, string>>) => Record<string, unknown>,
	levels: Readonly<Record<string, IdLevelRaise>>,
	extra: Partial<IdSeeder> = {}
): IdSeeder => ({ world: cell_world, params: (w) => params(w.rows), levels, ...extra });

/**
 * The spine's seeders, which a backend inherits: sessions, tokens, the account,
 * offers, cells, cell relations and grants, and `actor_search`, each over a world
 * of fresh accounts. A backend replaces one only with `replaces_inherited`.
 *
 * The `actor_search` world grants `SPINE_PARTICIPANT_ROLE` in a `space` scope,
 * so a backend mounting `actor_search` without that role replaces or skips it.
 * A replacement names its scope at `rows.scope_id`: the reach suite then takes
 * its held and foreign scopes from that world, rather than from `create_scope`.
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
	// one filter per arm (`IdSeeder.params`). A filter's level is a grant on the
	// cell it finds (`root_id` and `parent_id` find the child, not the root)
	cell_list: {
		world: cell_world,
		params: (w) => [
			{ ids: [w.rows.child_id] },
			{ created_by: w.rows.actor_id },
			{ root_id: w.rows.child_root_id },
			{ parent_id: w.rows.root_id },
			...(w.rows.fact_ref === undefined ? [] : [{ ref: w.rows.fact_ref }])
		],
		unseeded: { ref: CELL_LIST_REF_UNSEEDED },
		levels: { 'ids[]': CHILD, created_by: ROOT, root_id: CHILD, parent_id: CHILD, ref: CHILD }
	},
	cell_clone: cell((r) => ({ source_id: r.root_id }), { source_id: ROOT }),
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
	cell_field_set: cell((r) => ({ source_id: r.root_id, name: 'other', target_id: r.child_id }), {
		source_id: ROOT,
		target_id: CHILD
	}),
	cell_field_remove: cell((r) => ({ source_id: r.root_id, name: 'link' }), { source_id: ROOT }),
	cell_field_list: {
		world: cell_world,
		params: (w) => [{ source_id: w.rows.root_id }, { target_id: w.rows.child_id }],
		levels: { source_id: ROOT_AND_LINK, target_id: CHILD_AND_LINK }
	},
	cell_member_insert: cell((r) => ({ list_id: r.root_id, member_id: r.child_id, position: 'a1' }), {
		list_id: ROOT,
		member_id: CHILD
	}),
	// the move reaches only the slots the forward list shows, so the caller at
	// the level views the child its slot holds too
	cell_member_move: cell((r) => ({ list_id: r.root_id, position: 'a0', new_position: 'a2' }), {
		list_id: ROOT_AND_LINK
	}),
	cell_member_remove: cell((r) => ({ list_id: r.root_id, position: 'a0' }), { list_id: ROOT }),
	cell_member_list: {
		world: cell_world,
		params: (w) => [{ list_id: w.rows.root_id }, { member_id: w.rows.child_id }],
		levels: { list_id: ROOT_AND_LINK, member_id: CHILD_AND_LINK }
	},
	actor_search: {
		world: actor_search_world,
		params: (w) => ({ query: 'seeded_member_', scope_ids: [w.rows.scope_id] })
	}
};
