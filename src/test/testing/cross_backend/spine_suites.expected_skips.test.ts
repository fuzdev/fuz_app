/**
 * `describe_spine_cross_suites`' `expected_skips`: the suites skipped for an
 * undeclared backdoor are gated skips the backend owes a declaration, while an
 * `exclude` declares its own. Every other suite is excluded and the
 * unexcludable ones stubbed, so nothing here needs a backend; the closing
 * check of an undeclared backdoor skip is flagged `fails`, as `test.fails`
 * would, so that run passes only when it throws.
 *
 * @module
 */

import { assert, describe, test, TestRunner, vi } from 'vitest';

import type { BackendCapabilities } from '#lib/testing/cross_backend/capabilities.ts';
import {
	DECLARED_SKIPS_CHECK_NAME,
	is_gated_skip,
	read_gated_skip
} from '#lib/testing/cross_backend/declared_skips.ts';
import type { ReconstructedBootstrappedBackendHandle } from '#lib/testing/cross_backend/setup.ts';
import {
	describe_spine_cross_suites,
	ID_ACCESS_CENSUS_TEST_NAME,
	ID_ACCESS_CENSUS_TITLE,
	RATE_LIMIT_CENSUS_TEST_PATH,
	SPINE_SUITES_SKIPPED_TITLE,
	SUITE_NAMES,
	SURFACE_GATED_SPINE_SUITES,
	UNEXCLUDABLE_SPINE_SUITES,
	type SpineCrossSuitesOptions
} from '#lib/testing/cross_backend/spine_suites.ts';

import { EMPTY_SURFACE_SOURCE } from './surface_gated_endpoints.ts';

vi.mock('#lib/testing/cross_backend/capability_mounts.ts', async (import_original) => ({
	...(await import_original<typeof import('#lib/testing/cross_backend/capability_mounts.ts')>()),
	describe_capability_mounts_cross_tests: () => {}
}));

vi.mock('#lib/testing/cross_backend/testing_backdoor.ts', async (import_original) => ({
	...(await import_original<typeof import('#lib/testing/cross_backend/testing_backdoor.ts')>()),
	describe_testing_backdoor_cross_tests: () => {}
}));

/** The suites that skip themselves on a backend declaring only the shared backdoors, with the backdoor each needs. */
const SELF_SKIPPING: Record<string, string> = {
	credential_conformance: '_testing_credential_read',
	credential_deadline: '_testing_shorten_credential_expiry',
	origin_conformance: '_testing_origin_check',
	ws_outbound_overflow: '_testing_flood_notifications'
};

const handle = {
	config: {
		capabilities: {
			ws: false,
			testing_backdoors: ['_testing_reset', '_testing_drain_effects', '_testing_db_invariants']
		} as unknown as BackendCapabilities,
		env: {},
		base_url: 'http://localhost:1',
		rpc_path: '/api/rpc'
	}
} as unknown as ReconstructedBootstrappedBackendHandle;

const exclude = Object.fromEntries(
	SUITE_NAMES.filter(
		(n) =>
			!(n in SELF_SKIPPING) &&
			!(n in UNEXCLUDABLE_SPINE_SUITES) &&
			!(n in SURFACE_GATED_SPINE_SUITES)
	).map((n) => [n, 'not under test'])
);

/** The skip line's path for the suite `name` skipped for `backdoor`. */
const backdoor_skip_path = (name: string, backdoor: string): string =>
	`${SPINE_SUITES_SKIPPED_TITLE} > ${name}: needs \`${backdoor}\`, which capabilities.testing_backdoors doesn't declare`;

const all_backdoor_skips = Object.fromEntries(
	Object.entries(SELF_SKIPPING).map(([name, backdoor]) => [
		backdoor_skip_path(name, backdoor),
		'the backend mounts no such backdoor'
	])
);

describe('every backdoor skip declared, the excludes declaring themselves', () => {
	describe_spine_cross_suites(handle, {
		exclude,
		expected_capability_skips: {},
		expected_skips: {
			...all_backdoor_skips,
			[RATE_LIMIT_CENSUS_TEST_PATH]: 'the backend mounts no action manifest backdoor'
		},
		rate_limit_exemptions: {},
		id_access_exemptions: {},
		id_access_overrides: {},
		id_seeders: {},
		id_seeding_skips: {},
		surface_source: EMPTY_SURFACE_SOURCE
	} as unknown as SpineCrossSuitesOptions);

	test('the skipped suites are gated skips, excludes and backdoor skips alike', (ctx) => {
		const skipped = ctx.task.suite!.tasks.find((t) => t.name === SPINE_SUITES_SKIPPED_TITLE);
		assert.ok(skipped?.type === 'suite');
		assert.ok(skipped.tasks.length > Object.keys(SELF_SKIPPING).length);
		for (const task of skipped.tasks) assert.ok(is_gated_skip(task), task.name);
	});

	test('a resolver suite whose method the surface lacks skips itself, owing no declaration', (ctx) => {
		const skipped = ctx.task.suite!.tasks.find((t) => t.name === SPINE_SUITES_SKIPPED_TITLE);
		assert.ok(skipped?.type === 'suite');
		for (const [name, method] of Object.entries(SURFACE_GATED_SPINE_SUITES)) {
			const reason = `the mounted surface declares no \`${method}\``;
			const line = skipped.tasks.find((t) => t.name === `${name}: ${reason}`);
			assert.ok(line, name);
			assert.deepEqual(read_gated_skip(line), { missing: [], reason });
		}
	});
});

describe('a surface skip declared in expected_skips', () => {
	const stale_path = `${SPINE_SUITES_SKIPPED_TITLE} > actor_lookup: the mounted surface declares no \`actor_lookup\``;
	describe_spine_cross_suites(handle, {
		exclude,
		expected_capability_skips: {},
		expected_skips: {
			...all_backdoor_skips,
			[RATE_LIMIT_CENSUS_TEST_PATH]: 'the backend mounts no action manifest backdoor',
			[stale_path]: 'the backend mounts no resolver'
		},
		rate_limit_exemptions: {},
		id_access_exemptions: {},
		id_access_overrides: {},
		id_seeders: {},
		id_seeding_skips: {},
		surface_source: EMPTY_SURFACE_SOURCE
	} as unknown as SpineCrossSuitesOptions);
	const check = TestRunner.getCurrentSuite().tasks.at(-1);
	assert.ok(check?.type === 'test' && check.name === DECLARED_SKIPS_CHECK_NAME);
	// the suite declares the skip itself, so the entry is stale
	check.fails = true;
});

describe('a backdoor skip left undeclared', () => {
	const { [backdoor_skip_path('origin_conformance', '_testing_origin_check')]: _, ...rest } =
		all_backdoor_skips;
	describe_spine_cross_suites(handle, {
		exclude,
		expected_capability_skips: {},
		expected_skips: rest,
		rate_limit_exemptions: {},
		id_access_exemptions: {},
		id_access_overrides: {},
		id_seeders: {},
		id_seeding_skips: {},
		surface_source: EMPTY_SURFACE_SOURCE
	} as unknown as SpineCrossSuitesOptions);
	const check = TestRunner.getCurrentSuite().tasks.at(-1);
	assert.ok(check?.type === 'test' && check.name === DECLARED_SKIPS_CHECK_NAME);
	check.fails = true;
});

describe('expected_skips is required', () => {
	test('a call without it throws, so no gated skip goes unchecked', () => {
		assert.throws(
			() => describe_spine_cross_suites(handle, { exclude } as unknown as SpineCrossSuitesOptions),
			/expected_skips is required/
		);
	});
});

/**
 * A backend whose `ws` is `with_ws` and whose `rooms` is off, as on every
 * consumer, so `rooms_ws` skips every case lacking `rooms`, and `ws` too when
 * it is off.
 */
const rooms_handle = (with_ws: boolean): ReconstructedBootstrappedBackendHandle =>
	({
		config: {
			...handle.config,
			capabilities: { ...handle.config.capabilities, ws: with_ws, rooms: false },
			ws_path: '/api/ws'
		}
	}) as unknown as ReconstructedBootstrappedBackendHandle;

/** `exclude` less `rooms_ws`, which runs on `rooms_handle`. */
const { rooms_ws: _rooms_ws, ...exclude_but_rooms } = exclude;

/** `describe_spine_cross_suites` on `rooms_handle(with_ws)`, declaring `expected_capability_skips`. */
const describe_rooms_skipped = (
	with_ws: boolean,
	expected_capability_skips: Record<string, string>
): void => {
	describe_spine_cross_suites(rooms_handle(with_ws), {
		exclude: exclude_but_rooms,
		expected_capability_skips,
		expected_skips: {
			...all_backdoor_skips,
			[RATE_LIMIT_CENSUS_TEST_PATH]: 'the backend mounts no action manifest backdoor'
		},
		rate_limit_exemptions: {},
		id_access_exemptions: {},
		id_access_overrides: {},
		id_seeders: {},
		id_seeding_skips: {},
		surface_source: EMPTY_SURFACE_SOURCE
	} as unknown as SpineCrossSuitesOptions);
};

describe('a reference policy the backend lacks needs no declaration', () => {
	describe_rooms_skipped(true, {});

	test('the rooms cases are gated skips lacking rooms', (ctx) => {
		const rooms_tests = ctx.task
			.suite!.tasks.flatMap((t) => (t.type === 'suite' ? t.tasks : [t]))
			.filter((t) => read_gated_skip(t)?.missing.includes('rooms'));
		assert.ok(rooms_tests.length > 0);
	});
});

describe('a lacking flag declared in expected_capability_skips covers its suite', () => {
	describe_rooms_skipped(false, { ws: 'the backend mounts no socket' });

	test('the rooms cases are gated skips lacking ws and rooms', (ctx) => {
		const rooms_tests = ctx.task
			.suite!.tasks.flatMap((t) => (t.type === 'suite' ? t.tasks : [t]))
			.filter((t) => read_gated_skip(t)?.missing.includes('ws'));
		assert.ok(rooms_tests.length > 0);
		for (const t of rooms_tests) assert.deepEqual(read_gated_skip(t)?.missing, ['ws', 'rooms']);
	});
});

describe('a lacking flag left out of expected_capability_skips', () => {
	describe_rooms_skipped(false, {});
	const check = TestRunner.getCurrentSuite().tasks.at(-1);
	assert.ok(check?.type === 'test' && check.name === DECLARED_SKIPS_CHECK_NAME);
	check.fails = true;
});

describe('a reference policy declared in expected_capability_skips', () => {
	test('throws at registration, the spine declaring its skip', () => {
		assert.throws(
			() => describe_rooms_skipped(true, { rooms: 'the backend mounts its own authorizer' }),
			/'rooms' is a reference policy: the spine declares its skip/
		);
	});
});

describe('expected_capability_skips is required', () => {
	test('a call without it throws, so no capability skip goes unchecked', () => {
		assert.throws(
			() =>
				describe_spine_cross_suites(handle, {
					exclude,
					expected_skips: {}
				} as unknown as SpineCrossSuitesOptions),
			/^describe_spine_cross_suites: expected_capability_skips is required — `\{\}` declares no capability gap$/
		);
	});
});

describe('rate_limit_exemptions is required', () => {
	test('a call without it throws, so the rate census always runs', () => {
		assert.throws(
			() =>
				describe_spine_cross_suites(handle, {
					exclude,
					expected_capability_skips: {},
					expected_skips: {}
				} as unknown as SpineCrossSuitesOptions),
			/rate_limit_exemptions is required/
		);
	});
});

describe('the id-access tables are required', () => {
	test('a call without id_access_exemptions throws, so the id-access census always runs', () => {
		assert.throws(
			() =>
				describe_spine_cross_suites(handle, {
					exclude,
					expected_capability_skips: {},
					expected_skips: {},
					rate_limit_exemptions: {},
					id_access_overrides: {},
					id_seeders: {},
					id_seeding_skips: {}
				} as unknown as SpineCrossSuitesOptions),
			/^describe_spine_cross_suites: id_access_exemptions is required — `\{\}` declares no exemption$/
		);
	});

	test('a call without id_access_overrides throws', () => {
		assert.throws(
			() =>
				describe_spine_cross_suites(handle, {
					exclude,
					expected_capability_skips: {},
					expected_skips: {},
					rate_limit_exemptions: {},
					id_access_exemptions: {}
				} as unknown as SpineCrossSuitesOptions),
			/^describe_spine_cross_suites: id_access_overrides is required — `\{\}` declares no override$/
		);
	});

	test('a call without id_seeders throws', () => {
		assert.throws(
			() =>
				describe_spine_cross_suites(handle, {
					exclude,
					expected_capability_skips: {},
					expected_skips: {},
					rate_limit_exemptions: {},
					id_access_exemptions: {},
					id_access_overrides: {},
					id_seeding_skips: {}
				} as unknown as SpineCrossSuitesOptions),
			/^describe_spine_cross_suites: id_seeders is required — `\{\}` adds no seeder$/
		);
	});

	test('a call without id_seeding_skips throws', () => {
		assert.throws(
			() =>
				describe_spine_cross_suites(handle, {
					exclude,
					expected_capability_skips: {},
					expected_skips: {},
					rate_limit_exemptions: {},
					id_access_exemptions: {},
					id_access_overrides: {},
					id_seeders: {}
				} as unknown as SpineCrossSuitesOptions),
			/^describe_spine_cross_suites: id_seeding_skips is required — `\{\}` declares no skip$/
		);
	});
});

describe('the id-access census registers over the mounted RPC surface', () => {
	describe_spine_cross_suites(handle, {
		exclude,
		expected_capability_skips: {},
		expected_skips: {
			...all_backdoor_skips,
			[RATE_LIMIT_CENSUS_TEST_PATH]: 'the backend mounts no action manifest backdoor'
		},
		rate_limit_exemptions: {},
		id_access_exemptions: {},
		id_access_overrides: {},
		id_seeders: {},
		id_seeding_skips: {},
		surface_source: EMPTY_SURFACE_SOURCE
	} as unknown as SpineCrossSuitesOptions);

	test('as its own describe, one test that runs rather than skips', (ctx) => {
		const census = ctx.task.suite!.tasks.find((t) => t.name === ID_ACCESS_CENSUS_TITLE);
		assert.ok(census?.type === 'suite');
		assert.deepStrictEqual(
			census.tasks.map((t) => t.name),
			[ID_ACCESS_CENSUS_TEST_NAME]
		);
		assert.notOk(is_gated_skip(census.tasks[0]!));
		assert.notStrictEqual(census.tasks[0]!.mode, 'skip');
	});
});

describe('the rate census on a backend without the manifest backdoor', () => {
	describe_spine_cross_suites(handle, {
		exclude,
		expected_capability_skips: {},
		expected_skips: all_backdoor_skips,
		rate_limit_exemptions: {},
		id_access_exemptions: {},
		id_access_overrides: {},
		id_seeders: {},
		id_seeding_skips: {},
		surface_source: EMPTY_SURFACE_SOURCE
	} as unknown as SpineCrossSuitesOptions);
	const check = TestRunner.getCurrentSuite().tasks.at(-1);
	assert.ok(check?.type === 'test' && check.name === DECLARED_SKIPS_CHECK_NAME);
	// the census is a gated skip the backend owes a declaration for
	check.fails = true;
});

describe('an empty expected_skips still checks', () => {
	describe_spine_cross_suites(handle, {
		exclude,
		expected_capability_skips: {},
		expected_skips: {},
		rate_limit_exemptions: {},
		id_access_exemptions: {},
		id_access_overrides: {},
		id_seeders: {},
		id_seeding_skips: {},
		surface_source: EMPTY_SURFACE_SOURCE
	} as unknown as SpineCrossSuitesOptions);
	const check = TestRunner.getCurrentSuite().tasks.at(-1);
	assert.ok(check?.type === 'test' && check.name === DECLARED_SKIPS_CHECK_NAME);
	// every backdoor skip is undeclared
	check.fails = true;
});
