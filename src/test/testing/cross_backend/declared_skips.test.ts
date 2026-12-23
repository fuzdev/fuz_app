/**
 * Gated skips and `check_declared_skips`: `test_if` tags the skip it
 * registers with the capability flags it lacks, and the closing check holds
 * the tagged skips under its suite to the declarations — a capability skip
 * covered only when every missing flag is declared, any other skip by its
 * path; an undeclared skip, a declared path registered to run, naming no
 * test or naming a capability skip, and a declared flag no skip lacks each
 * fail. A failing check is flagged `fails`, as `test.fails` would, so the
 * run passes only when it throws.
 *
 * @module
 */

import { assert, describe, test, TestRunner } from 'vitest';

import {
	REFERENCE_POLICY_CAPABILITIES,
	REFERENCE_POLICY_SKIP_REASONS,
	requires,
	test_if,
	type BackendCapabilities,
	type GatingCapability
} from '#lib/testing/cross_backend/capabilities.ts';
import {
	assert_declared_capability_skips,
	check_declared_skips,
	DECLARED_SKIPS_CHECK_NAME,
	declare_skips,
	find_declared_skip_problems,
	is_gated_skip,
	read_gated_skip,
	type CapabilitySkipDeclaration,
	type CollectedTest,
	type ExpectedCapabilitySkips
} from '#lib/testing/cross_backend/declared_skips.ts';

const REASON = 'the backend lacks it';

/**
 * A backend lacking `ready` and `ws_role_gated`, and every reference policy as
 * any consumer does, holding every other flag the tests name.
 */
const CAPABILITIES = {
	ws: true,
	sse: true,
	ready: false,
	ws_role_gated: false,
	rooms: false,
	presence: false,
	cell_gated_create: false
} as unknown as Pick<BackendCapabilities, GatingCapability>;

/** `CAPABILITIES` with `declared`, for `check_declared_skips`. */
const declare_capabilities = (declared: ExpectedCapabilitySkips): CapabilitySkipDeclaration => ({
	expected_capability_skips: declared,
	capabilities: CAPABILITIES
});

/** A collected test that runs. */
const running = (path: string): CollectedTest => ({ path, gated_skip: null });

/** A collected gated skip lacking `missing`. */
const skipped = (path: string, missing: Array<GatingCapability> = []): CollectedTest => ({
	path,
	gated_skip: { missing }
});

/** Register `check_declared_skips(expected, capability_skips)` and flag it `fails`. */
const check_failing = (
	expected: Record<string, string>,
	capability_skips?: CapabilitySkipDeclaration
): void => {
	check_declared_skips(expected, capability_skips);
	const check = TestRunner.getCurrentSuite().tasks.at(-1);
	assert.ok(check?.type === 'test' && check.name === DECLARED_SKIPS_CHECK_NAME);
	check.fails = true;
};

describe('find_declared_skip_problems', () => {
	test('a declared gated skip and a running test pass', () => {
		assert.deepEqual(
			find_declared_skip_problems(
				{ expected_skips: { 'a > skipped': REASON }, expected_capability_skips: {} },
				[skipped('a > skipped'), running('a > runs')]
			),
			[]
		);
	});

	test('an undeclared skip, a declared skip that runs, and a dead entry each fail', () => {
		assert.deepEqual(
			find_declared_skip_problems(
				{
					expected_skips: { 'a > runs': REASON, 'a > renamed': REASON },
					expected_capability_skips: {}
				},
				[skipped('a > skipped'), running('a > runs')]
			),
			[
				'undeclared skip: a > skipped',
				'declared skip registered to run (stale — remove its entry): a > runs',
				'declared skip names no collected test (a renamed or removed test, a path missing a describe title, or a test a nested check owns): a > renamed'
			]
		);
	});

	test('an undeclared skip named like an inherited member fails', () => {
		assert.deepEqual(
			find_declared_skip_problems({ expected_skips: {}, expected_capability_skips: {} }, [
				{ path: 'constructor', gated_skip: { missing: [] } }
			]),
			['undeclared skip: constructor']
		);
	});

	test('a declared flag covers every skip lacking it', () => {
		assert.deepEqual(
			find_declared_skip_problems(
				{ expected_skips: {}, expected_capability_skips: { ready: REASON } },
				[skipped('a > one', ['ready']), skipped('b > two', ['ready']), running('a > runs')]
			),
			[]
		);
	});

	test('a skip lacking an undeclared flag fails, naming the flag', () => {
		assert.deepEqual(
			find_declared_skip_problems({ expected_skips: {}, expected_capability_skips: {} }, [
				skipped('a > one', ['ready'])
			]),
			['undeclared capability skip (declare ready in expected_capability_skips): a > one']
		);
	});

	test('a skip lacking two flags is covered only when both are declared', () => {
		const tests = [skipped('a > both', ['ws', 'ready'])];
		assert.deepEqual(
			find_declared_skip_problems(
				{ expected_skips: {}, expected_capability_skips: { ws: REASON } },
				tests
			),
			['undeclared capability skip (declare ready in expected_capability_skips): a > both']
		);
		assert.deepEqual(
			find_declared_skip_problems(
				{ expected_skips: {}, expected_capability_skips: { ready: REASON } },
				tests
			),
			['undeclared capability skip (declare ws in expected_capability_skips): a > both']
		);
		assert.deepEqual(
			find_declared_skip_problems(
				{ expected_skips: {}, expected_capability_skips: { ws: REASON, ready: REASON } },
				tests
			),
			[]
		);
	});

	test('a declared flag no skip lacks is stale', () => {
		assert.deepEqual(
			find_declared_skip_problems(
				{ expected_skips: {}, expected_capability_skips: { ready: REASON, ws_role_gated: REASON } },
				[skipped('a > one', ['ready']), running('a > runs')]
			),
			['declared capability covers no skipped test (stale — remove its entry): ws_role_gated']
		);
	});

	test('a skip with no missing flag is held to its path, not to a flag', () => {
		assert.deepEqual(
			find_declared_skip_problems(
				{ expected_skips: {}, expected_capability_skips: { ready: REASON } },
				[skipped('a > residue'), skipped('a > gated', ['ready'])]
			),
			['undeclared skip: a > residue']
		);
	});

	test('a capability skip declared by its path fails, whether or not its flag is declared', () => {
		assert.deepEqual(
			find_declared_skip_problems(
				{ expected_skips: { 'a > gated': REASON }, expected_capability_skips: { ready: REASON } },
				[skipped('a > gated', ['ready'])]
			),
			[
				'declared skip is a capability skip (remove its entry; expected_capability_skips covers it): a > gated'
			]
		);
		assert.deepEqual(
			find_declared_skip_problems(
				{ expected_skips: { 'a > gated': REASON }, expected_capability_skips: {} },
				[skipped('a > gated', ['ready'])]
			),
			[
				'undeclared capability skip (declare ready in expected_capability_skips): a > gated',
				'declared skip is a capability skip (remove its entry; expected_capability_skips covers it): a > gated'
			]
		);
	});
});

describe('requires', () => {
	test('names the flags the backend lacks, in the order given', () => {
		assert.deepEqual(requires(CAPABILITIES, ['ready', 'ws', 'ws_role_gated']), {
			ok: false,
			missing: ['ready', 'ws_role_gated']
		});
	});

	test('holds when every flag does and the residue does', () => {
		assert.deepEqual(requires(CAPABILITIES, ['ws', 'sse']), { ok: true, missing: [] });
		assert.deepEqual(requires(CAPABILITIES, []), { ok: true, missing: [] });
	});

	test('a failing residue fails the gate with no flag missing', () => {
		assert.deepEqual(requires(CAPABILITIES, ['ws'], false), { ok: false, missing: [] });
	});

	test('a missing flag is named whatever the residue', () => {
		assert.deepEqual(requires(CAPABILITIES, ['ws', 'ready'], false), {
			ok: false,
			missing: ['ready']
		});
	});
});

describe('assert_declared_capability_skips', () => {
	test('a flag false in the config with a reason passes', () => {
		assert_declared_capability_skips({ ready: REASON }, CAPABILITIES, 'label');
	});

	test('a flag true in the config throws, naming it', () => {
		assert.throws(
			() => assert_declared_capability_skips({ ws: REASON }, CAPABILITIES, 'label'),
			/^label: 'ws' is true in the backend's capabilities, so it skips nothing$/
		);
	});

	test('an empty reason throws', () => {
		assert.throws(
			() => assert_declared_capability_skips({ ready: ' ' }, CAPABILITIES, 'label'),
			/^label: 'ready' needs a reason$/
		);
	});

	test('a key that is no capability flag throws', () => {
		assert.throws(
			() =>
				assert_declared_capability_skips(
					{ testing_backdoors: REASON } as unknown as ExpectedCapabilitySkips,
					CAPABILITIES,
					'label'
				),
			/^label: 'testing_backdoors' is not a capability flag$/
		);
	});

	test('an answer-picking flag throws, as no gating flag', () => {
		const capabilities = {
			...CAPABILITIES,
			ws_refusal_body: false
		} as unknown as Pick<BackendCapabilities, GatingCapability>;
		assert.throws(
			() =>
				assert_declared_capability_skips(
					{ ws_refusal_body: REASON } as unknown as ExpectedCapabilitySkips,
					capabilities,
					'label'
				),
			/^label: 'ws_refusal_body' is not a gating flag: it picks an answer, and skips nothing$/
		);
	});

	test('check_declared_skips throws at registration on a flag true in the config', () => {
		assert.throws(
			() => check_declared_skips({}, declare_capabilities({ ws: REASON })),
			/^check_declared_skips: expected_capability_skips: 'ws' is true in the backend's capabilities, so it skips nothing$/
		);
	});
});

describe('reference policies', () => {
	test('a skip lacking only reference policies needs no declaration', () => {
		assert.deepEqual(
			find_declared_skip_problems({ expected_skips: {}, expected_capability_skips: {} }, [
				skipped('a > rooms', ['rooms']),
				skipped('a > presence', ['presence']),
				skipped('a > cells', ['cell_gated_create'])
			]),
			[]
		);
	});

	test('a skip lacking a reference policy and another flag needs the other declared', () => {
		const tests = [skipped('a > both', ['ready', 'rooms'])];
		assert.deepEqual(
			find_declared_skip_problems({ expected_skips: {}, expected_capability_skips: {} }, tests),
			['undeclared capability skip (declare ready in expected_capability_skips): a > both']
		);
		assert.deepEqual(
			find_declared_skip_problems(
				{ expected_skips: {}, expected_capability_skips: { ready: REASON } },
				tests
			),
			[]
		);
	});

	test('declaring one throws, naming it', () => {
		for (const flag of REFERENCE_POLICY_CAPABILITIES) {
			assert.throws(
				() => assert_declared_capability_skips({ [flag]: REASON }, CAPABILITIES, 'label'),
				new RegExp(`^label: '${flag}' is a reference policy: the spine declares its skip`)
			);
		}
	});

	test('the spine writes a reason for each', () => {
		assert.deepEqual(
			Object.keys(REFERENCE_POLICY_SKIP_REASONS).sort(),
			[...REFERENCE_POLICY_CAPABILITIES].sort()
		);
		for (const reason of Object.values(REFERENCE_POLICY_SKIP_REASONS)) {
			assert.ok(reason.trim().length > 0);
		}
	});
});

describe('a skip lacking a reference policy passes undeclared', () => {
	test_if(requires(CAPABILITIES, ['rooms']), 'rooms', () => {});
	test_if(requires(CAPABILITIES, ['presence', 'ws']), 'presence', () => {});
	check_declared_skips({}, declare_capabilities({}));
});

describe('declare_skips', () => {
	test('maps every path to the one reason', () => {
		assert.deepEqual(declare_skips(REASON, ['a > one', 'b > two']), {
			'a > one': REASON,
			'b > two': REASON
		});
	});

	test('no paths declare nothing', () => {
		assert.deepEqual(declare_skips(REASON, []), {});
	});

	test('spreads beside other declarations into one expected list', () => {
		const expected: Record<string, string> = {
			...declare_skips('no cells', ['cells > create', 'cells > list']),
			...declare_skips('no ready', ['ready > probe']),
			'other > case': REASON
		};
		assert.deepEqual(expected, {
			'cells > create': 'no cells',
			'cells > list': 'no cells',
			'ready > probe': 'no ready',
			'other > case': REASON
		});
	});
});

describe('check_declared_skips reasons', () => {
	test('an entry with no reason throws at registration', () => {
		assert.throws(
			() => check_declared_skips({ 'a > b': ' ' }),
			/every declared skip needs a reason — a > b/
		);
	});
});

describe('test_if tags the skip it registers', () => {
	test_if(false, 'gated off', () => {});
	test_if(true, 'gated on', () => {});
	test_if(requires(CAPABILITIES, ['ws', 'ready', 'ws_role_gated']), 'capability off', () => {});
	test_if(requires(CAPABILITIES, ['ws'], false), 'residue off', () => {});
	test_if(requires(CAPABILITIES, ['ws']), 'capability on', () => {});

	test('only the skipped cases carry the tag, each with the flags it lacks', (ctx) => {
		const tasks = ctx.task.suite!.tasks;
		const find = (name: string) => {
			const task = tasks.find((t) => t.name === name);
			assert.ok(task, name);
			return task;
		};
		const off = find('gated off');
		assert.strictEqual(off.mode, 'skip');
		assert.deepEqual(read_gated_skip(off), { missing: [] });
		const capability_off = find('capability off');
		assert.strictEqual(capability_off.mode, 'skip');
		assert.deepEqual(read_gated_skip(capability_off), { missing: ['ready', 'ws_role_gated'] });
		const residue_off = find('residue off');
		assert.strictEqual(residue_off.mode, 'skip');
		assert.deepEqual(read_gated_skip(residue_off), { missing: [] });
		for (const name of ['gated on', 'capability on']) {
			const on = find(name);
			assert.notStrictEqual(on.mode, 'skip', name);
			assert.ok(!is_gated_skip(on), name);
		}
		assert.ok(is_gated_skip(off));
		assert.ok(!is_gated_skip(ctx.task));
	});
});

describe('a capability skip covered by its declared flags passes', () => {
	test_if(requires(CAPABILITIES, ['ready']), 'one gap', () => {});
	test_if(requires(CAPABILITIES, ['ready', 'ws_role_gated']), 'two gaps', () => {});
	check_declared_skips({}, declare_capabilities({ ready: REASON, ws_role_gated: REASON }));
});

describe('a capability skip with an undeclared flag fails', () => {
	test_if(requires(CAPABILITIES, ['ready', 'ws_role_gated']), 'two gaps', () => {});
	check_failing({}, declare_capabilities({ ready: REASON }));
});

describe('a capability skip with no declarations fails', () => {
	test_if(requires(CAPABILITIES, ['ready']), 'one gap', () => {});
	check_failing({});
});

describe('a declared flag no skip lacks fails', () => {
	test_if(requires(CAPABILITIES, ['ready']), 'one gap', () => {});
	check_failing({}, declare_capabilities({ ready: REASON, ws_role_gated: REASON }));
});

describe('a residue-only skip is declared by its path', () => {
	test_if(requires(CAPABILITIES, ['ws'], false), 'residue off', () => {});
	check_declared_skips({ 'residue off': REASON });
});

describe('a residue-only skip is not covered by a flag', () => {
	test_if(requires(CAPABILITIES, ['ws'], false), 'residue off', () => {});
	test_if(requires(CAPABILITIES, ['ready']), 'one gap', () => {});
	check_failing({}, declare_capabilities({ ready: REASON }));
});

describe('a declared skip passes', () => {
	describe('nested', () => {
		test_if(false, 'gated off', () => {});
	});
	test_if(true, 'gated on', () => {});
	check_declared_skips({ 'nested > gated off': REASON });
});

describe('skips declared by declare_skips pass', () => {
	test_if(false, 'first gated off', () => {});
	test_if(false, 'second gated off', () => {});
	check_declared_skips(declare_skips(REASON, ['first gated off', 'second gated off']));
});

describe('a check at the end of its suite sees tests registered after it', () => {
	check_failing({});
	test_if(false, 'registered after the check', () => {});
});

describe('an undeclared skip fails', () => {
	test_if(false, 'gated off', () => {});
	check_failing({});
});

describe('a declared skip registered to run fails', () => {
	test_if(true, 'gated on', () => {});
	check_failing({ 'gated on': REASON });
});

describe('a declared skip naming no test fails', () => {
	test_if(false, 'gated off', () => {});
	check_failing({ 'gated off': REASON, renamed: REASON });
});

describe('a plain skip is not a gated skip', () => {
	test.skip('skipped by hand', () => {});
	check_declared_skips({});
});

describe('a nested check owns its subtree', () => {
	describe('inner', () => {
		test_if(false, 'gated off', () => {});
		check_declared_skips({ 'gated off': REASON });
	});
	// the outer check neither needs the inner skip declared nor sees it
	check_declared_skips({});
});

describe('an outer check cannot declare what a nested check owns', () => {
	describe('inner', () => {
		test_if(false, 'gated off', () => {});
		check_declared_skips({ 'gated off': REASON });
	});
	check_failing({ 'inner > gated off': REASON });
});

describe('skips the suite declares itself', () => {
	const suite_skipped = (path: string, reason: string): CollectedTest => ({
		path,
		gated_skip: { missing: [], reason }
	});

	test('one needs no declaration', () => {
		assert.deepEqual(
			find_declared_skip_problems({ expected_skips: {}, expected_capability_skips: {} }, [
				suite_skipped('a > scoped', 'global only')
			]),
			[]
		);
	});

	test('declaring one is stale, naming the reason', () => {
		assert.deepEqual(
			find_declared_skip_problems(
				{ expected_skips: { 'a > scoped': REASON }, expected_capability_skips: {} },
				[suite_skipped('a > scoped', 'global only')]
			),
			[
				'declared skip the suite declares itself (stale — remove its entry; global only): a > scoped'
			]
		);
	});
});

describe('test_if with a suite reason', () => {
	test_if(false, 'skipped by the option', () => {}, 'global only');
	test_if(requires(CAPABILITIES, ['ws'], false), 'skipped by the residue', () => {}, 'global only');
	test_if(requires(CAPABILITIES, ['ready'], false), 'skipped by a flag', () => {}, 'global only');
	test("tags a residue skip with the suite's reason, and a capability skip without it", (ctx) => {
		const tags = ctx.task.suite!.tasks.filter((t) => t !== ctx.task).map((t) => read_gated_skip(t));
		assert.deepEqual(tags, [
			{ missing: [], reason: 'global only' },
			{ missing: [], reason: 'global only' },
			{ missing: ['ready'] }
		]);
	});
});

describe('a skip the suite declares itself passes undeclared', () => {
	test_if(false, 'skipped by the option', () => {}, 'global only');
	check_declared_skips({});
});
