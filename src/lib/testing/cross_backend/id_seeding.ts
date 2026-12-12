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
 * public verbs, then the runner calls as A's owner (a fresh transport each
 * call, headers excluded from every comparison):
 *
 * 1. for each masked field, in path order: **foreign** — A's params with that
 *    field taken from B's (`[b]` for an array path), and **nil** — A's params
 *    with that field nil (`[nil]`); `foreign` must equal `nil` as `{status,
 *    body}`, body the `result` or the `error`, compared exactly;
 * 2. **control** — A's params unchanged, once per arm, after every foreign
 *    and nil call (it may delete, leave or revoke), which must differ from
 *    every `nil` of its arm: each `nil` differs from it in one field, so one
 *    control proves every field's plant. A method has one arm unless its
 *    input takes exactly one of its masked fields (`IdSeeder.params`).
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
 * surface to a seeder or an `id_seeding_skips` reason.
 *
 * Registered by `describe_spine_cross_suites` from its `id_seeders` and
 * `id_seeding_skips` options, after the id-access census.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';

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
import { rpc_call, type RpcCallResult } from '../rpc_helpers.ts';
import type { TestAccount } from '../test_app.ts';
import type { BackendCapabilities } from './capabilities.ts';
import type { SetupTest, TestFixture } from './setup.ts';
import { cross_put_fact } from './fact_serving.ts';
import { SPINE_PARTICIPANT_ROLE, SPINE_SCOPE_KIND } from './spine_surface_constants.ts';
import { create_spine_space_scope } from './test_scope.ts';
import { has_reason, RATE_LIMIT_CENSUS_SKIPPED_PREFIX } from './rate_limit_census.ts';

/** A world an `IdWorldSeeder` built: who owns it, and the handles its params read. */
export interface IdSeededWorld {
	/** The principal who owns or belongs to everything the world holds; the runner calls as it. */
	readonly owner: Pick<TestAccount, 'account' | 'actor' | 'create_session_headers'>;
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
}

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

/** `{status, body}` of an answer — body the `result` or the `error`. */
interface SeededAnswer {
	readonly status: number;
	readonly body: unknown;
}

const to_answer = (res: RpcCallResult): SeededAnswer => ({
	status: res.status,
	body: res.ok ? res.result : res.error
});

const show = (answer: SeededAnswer): string => JSON.stringify(answer);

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
 * see the module doc.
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
			const call = (fixture: TestFixture, world: IdSeededWorld, params: unknown) =>
				rpc_call({
					app: fixture.fresh_transport(),
					path: rpc_path,
					method,
					params,
					headers: world.owner.create_session_headers()
				}).then(to_answer);

			if (masked.length === 0) {
				test(`${method}: the owner's control call answers`, async () => {
					const fixture = await setup_test();
					const a = await seeder.world(fixture, context);
					for (const params of to_arms(seeder.params(a))) {
						const control = await call(fixture, a, params);
						assert.ok(control.status < 500, `${method}: control answered ${show(control)}`);
					}
				});
				continue;
			}

			test(`${method}: a foreign id answers as nil, the owner's own does not`, async () => {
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
				// per arm, the nil answers its control must differ from
				const nils: Array<Array<{ path: string; answer: SeededAnswer }>> = arms_a.map(() => []);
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
					const foreign = await call(
						fixture,
						a,
						with_id_field(params_a, field.path, wrap(value_b))
					);
					const nil_answer = await call(fixture, a, with_id_field(params_a, field.path, wrap(nil)));
					assert.ok(
						nil_answer.status < 500,
						`${method}.${field.path}: a nil id answered ${show(nil_answer)}`
					);
					assert.deepStrictEqual(
						foreign,
						nil_answer,
						`${method}.${field.path} (${field.token}): a foreign id answers differently from nil — ` +
							`a mask bug or contract drift\n  foreign: ${show(foreign)}\n  nil:     ${show(nil_answer)}`
					);
					nils[arm]!.push({ path: field.path, answer: nil_answer });
				}
				assert.ok(
					nils.some((arm) => arm.length > 0),
					`${method}: no masked field was named — the params name none of ${masked.map((f) => f.path).join(', ')}`
				);
				for (const [i, params] of arms_a.entries()) {
					const control = await call(fixture, a, params);
					assert.ok(control.status < 500, `${method}: control answered ${show(control)}`);
					for (const { path, answer } of nils[i]!) {
						assert.notDeepEqual(
							control,
							answer,
							`${method}.${path}: the owner's own row answers as nil — the world doesn't plant ` +
								`what the params name\n  control: ${show(control)}`
						);
					}
				}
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
 * `rows.root_id` the root. `as_author` makes the author the world's owner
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
			rows: { proposal_id: proposal.id, cell_id: cell.id, root_id: root.id }
		};
	};

const CELL_LIST_REF_UNSEEDED =
	'a fact ref needs a fact the owner holds, put through _testing_put_fact, so only a backend serving facts (fact_serving) seeds one';

const cell = (params: (rows: Readonly<Record<string, string>>) => Record<string, unknown>) =>
	({ world: cell_world, params: (w: IdSeededWorld) => params(w.rows) }) satisfies IdSeeder;

/**
 * The spine's seeders, inherited by every `describe_spine_cross_suites` call:
 * sessions, tokens, the account, offers, cells, cell relations and grants,
 * and `actor_search`, each over a world of fresh accounts built through the
 * standard verbs. A backend replaces one only with `replaces_inherited`.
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
	cell_create: cell((r) => ({
		data: { seeded: 'created' },
		kind: SEEDED_CHILD_KIND,
		parent_id: r.root_id
	})),
	cell_get: cell((r) => ({ id: r.root_id })),
	cell_update: cell((r) => ({ cell_id: r.root_id, data: { seeded: 'updated' } })),
	cell_delete: cell((r) => ({ cell_id: r.root_id })),
	// one filter per arm: `cell_list` ANDs its filters, so a foreign id beside
	// the owner's others would answer empty whatever the mask did
	cell_list: {
		world: cell_world,
		params: (w) => [
			{ ids: [w.rows.child_id] },
			{ created_by: w.rows.actor_id },
			{ root_id: w.rows.child_root_id },
			...(w.rows.fact_ref === undefined ? [] : [{ ref: w.rows.fact_ref }])
		],
		unseeded: { ref: CELL_LIST_REF_UNSEEDED }
	},
	cell_clone: cell((r) => ({ source_id: r.root_id })),
	cell_review: cell((r) => ({ cell_id: r.child_id, verdict: 'reject', expected_revision: 0 })),
	cell_review_list: cell((r) => ({ cell_id: r.child_id })),
	// one filter per arm, as `cell_list`: a foreign id beside the owner's other
	// filter would answer empty whatever the mask did
	cell_proposal_list: {
		world: create_proposal_world(false),
		params: (w) => [{ cell_id: w.rows.cell_id }, { root_id: w.rows.root_id }]
	},
	cell_proposal_review: {
		world: create_proposal_world(false),
		params: (w) => ({ proposal_id: w.rows.proposal_id, verdict: 'reject', expected_revision: 0 })
	},
	cell_proposal_withdraw: {
		world: create_proposal_world(true),
		params: (w) => ({ proposal_id: w.rows.proposal_id })
	},
	cell_policy_set: cell((r) => ({ cell_id: r.root_id, policy: null })),
	cell_grant_create: cell((r) => ({
		cell_id: r.root_id,
		level: 'editor',
		principal: { kind: 'actor', actor_id: r.grantee_actor_id }
	})),
	cell_grant_revoke: cell((r) => ({ grant_id: r.grant_id })),
	cell_grant_list: cell((r) => ({ cell_id: r.root_id })),
	cell_audit_list: cell((r) => ({ cell_id: r.root_id })),
	cell_field_set: cell((r) => ({ source_id: r.root_id, name: 'other', target_id: r.child_id })),
	cell_field_delete: cell((r) => ({ source_id: r.root_id, name: 'link' })),
	cell_field_list: {
		world: cell_world,
		params: (w) => [{ source_id: w.rows.root_id }, { target_id: w.rows.child_id }]
	},
	cell_item_insert: cell((r) => ({ parent_id: r.root_id, child_id: r.child_id, position: 'a1' })),
	cell_item_move: cell((r) => ({ parent_id: r.root_id, position: 'a0', new_position: 'a2' })),
	cell_item_delete: cell((r) => ({ parent_id: r.root_id, position: 'a0' })),
	cell_item_list: {
		world: cell_world,
		params: (w) => [{ parent_id: w.rows.root_id }, { child_id: w.rows.child_id }]
	},
	actor_search: {
		world: actor_search_world,
		params: (w) => ({ query: 'seeded_member_', scope_ids: [w.rows.scope_id] })
	}
};
