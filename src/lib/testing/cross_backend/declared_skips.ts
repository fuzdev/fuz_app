import '../assert_dev_env.ts';

/**
 * Gated skips, and the check that holds them to what the backend declares.
 *
 * A cross suite skips a case when the backend lacks what the case needs —
 * `test_if(requires(capabilities, [...flags]), ...)`, a plain `test_if(cond, ...)`
 * for an option-derived predicate, or a suite `describe_spine_cross_suites`
 * leaves out. Each such skip is registered by `test_skip_gated`, which tags
 * the test it registers (`TaskMeta.fuz_gated_skip`) with the capability flags
 * the backend lacks (`GatedSkip.missing`, empty for a skip no capability
 * explains). The tag is set at registration, so a `-t` filter or an `.only`,
 * which skip tests later, never changes which tests carry it.
 *
 * `check_declared_skips(expected_skips, capability_skips)` registers a closing
 * test that reads every test under the suite it is called in and holds the
 * tagged ones to two declarations:
 *
 * - a skip tagged with missing flags passes only when every one of them is
 *   declared in `expected_capability_skips` (flag → reason) — one line per
 *   capability gap, however many cases it skips — or is a reference policy,
 *   whose skip the spine declares (`REFERENCE_POLICY_SKIP_REASONS`);
 * - a skip with none missing passes only when its test name path (describe
 *   titles and test name below that suite, joined with `' > '`) is in
 *   `expected_skips`.
 *
 * A skip the suite declares itself — an option-derived one whose cause the
 * suite reads off what the backend already passed (a conferral role that
 * applies at the global scope only) — carries its reason in its tag
 * (`GatedSkip.reason`) and is owed no declaration; declaring its path fails as
 * stale.
 *
 * An undeclared skip fails, as does a declaration covering nothing: a path
 * whose test was registered to run (stale), names no test, or names a
 * capability skip (declare its flags instead), and a flag no skip in the run
 * lacks (stale). A skip the backend didn't mean — a capability flipped by
 * mistake, a suite gating on a new flag — then fails the run rather than
 * passing as one more skipped test. The declarations are a backend's own,
 * kept apart from its capability config: a declared flag the config holds
 * `true` throws at collection.
 *
 * @module
 */

import { assert, test, type RunnerTask } from 'vitest';

import {
	ANSWER_CAPABILITIES,
	is_reference_policy_capability,
	type BackendCapabilities,
	type ConsumerGatingCapability,
	type GatingCapability
} from './capabilities.ts';

/** What `test_skip_gated` tags a skipped test with. */
export interface GatedSkip {
	/**
	 * The capability flags the backend lacks that skip the test, each declared
	 * once in `expected_capability_skips`; empty for a skip held to
	 * `expected_skips` by its path (an option-derived predicate, a capability
	 * gate whose flags hold but whose residue doesn't, a skipped suite).
	 */
	readonly missing: ReadonlyArray<GatingCapability>;
	/**
	 * Why the suite skips the test, when it declares the skip itself: the
	 * cause is read off what the backend already passed, so the backend owes
	 * no declaration, and declaring its path is stale. Only on a skip with no
	 * missing flag.
	 */
	readonly reason?: string;
}

declare module 'vitest' {
	interface TaskMeta {
		/**
		 * Set on a test registered skipped because the backend lacks what it
		 * gates on (`test_skip_gated`) — the skips `check_declared_skips`
		 * holds to the declarations.
		 */
		fuz_gated_skip?: GatedSkip;
	}
}

/**
 * A backend's capability skip declarations: flag → the reason the backend
 * lacks it. No reference policy: the spine declares those skips.
 */
export type ExpectedCapabilitySkips = Readonly<Partial<Record<ConsumerGatingCapability, string>>>;

/** The name of the test `check_declared_skips` registers. */
export const DECLARED_SKIPS_CHECK_NAME = 'every gated skip is declared';

/**
 * Register `fn` as a skipped test, tagged as a gated skip — the skip a backend
 * owes a declaration for (`check_declared_skips`). `test_if` registers its
 * skipped cases through it.
 *
 * @param name - the test name
 * @param fn - the test body, never run
 * @param missing - the capability flags the backend lacks that skip it, so
 *   `expected_capability_skips` covers it; empty (the default) holds it to
 *   `expected_skips` by its path
 * @param reason - why the suite skips it, when it declares the skip itself
 *   (`GatedSkip.reason`); only with no missing flag
 */
export const test_skip_gated = (
	name: string,
	fn: () => void | Promise<void>,
	missing: ReadonlyArray<GatingCapability> = [],
	reason?: string
): void => {
	if (reason !== undefined && (missing.length > 0 || reason.trim() === '')) {
		throw new Error(
			`test_skip_gated: '${name}': a skip the suite declares itself needs a reason and no missing flag`
		);
	}
	const tag: GatedSkip = { missing: [...missing], ...(reason !== undefined && { reason }) };
	test.skip(name, { meta: { fuz_gated_skip: tag } }, fn);
};

/**
 * The gated-skip tag `test_skip_gated` set on `task`, or `null` for any other test.
 *
 * @param task - a collected task
 */
export const read_gated_skip = (task: { readonly meta?: object }): GatedSkip | null => {
	const tag = (task.meta as { fuz_gated_skip?: unknown } | undefined)?.fuz_gated_skip;
	if (typeof tag !== 'object' || tag === null) return null;
	const { missing, reason } = tag as { missing?: unknown; reason?: unknown };
	if (!Array.isArray(missing)) return null;
	return {
		missing: missing as Array<GatingCapability>,
		...(typeof reason === 'string' && { reason })
	};
};

/**
 * Whether `task` was registered by `test_skip_gated`.
 *
 * @param task - a collected task
 */
export const is_gated_skip = (task: { readonly meta?: object }): boolean =>
	read_gated_skip(task) !== null;

/** A collected test, by its name path, and its gated-skip tag (`null` when it isn't one). */
export interface CollectedTest {
	readonly path: string;
	readonly gated_skip: GatedSkip | null;
}

/** The two declarations `find_declared_skip_problems` holds gated skips to. */
export interface DeclaredSkips {
	/** Test name path to the reason it skips — the skips with no missing flag. */
	readonly expected_skips: Readonly<Record<string, string>>;
	/** Flag to the reason the backend lacks it — the skips with missing flags. */
	readonly expected_capability_skips: ExpectedCapabilitySkips;
}

/**
 * Hold the collected tests' gated skips to `declared` — the pure half of
 * `check_declared_skips`. A flag counts as covering the skips that lack it,
 * so a declaration is judged only against the tests collected: a run over
 * some suites declares what those suites skip.
 *
 * @param declared - the backend's path and capability declarations
 * @param tests - every collected test under the checked suite
 * @returns one line per problem: an undeclared skip (a path, or a missing
 *   flag), a path declared for a capability skip, a declared path registered
 *   to run or naming no test, and a declared flag no skip lacks
 */
export const find_declared_skip_problems = (
	declared: DeclaredSkips,
	tests: Iterable<CollectedTest>
): Array<string> => {
	const { expected_skips, expected_capability_skips } = declared;
	const by_path: Set<string> = new Set();
	const by_suite: Map<string, string> = new Map();
	const by_capability: Set<string> = new Set();
	const running: Set<string> = new Set();
	const covered: Set<string> = new Set();
	const problems: Array<string> = [];
	for (const t of tests) {
		if (t.gated_skip === null) {
			running.add(t.path);
			continue;
		}
		const { missing, reason } = t.gated_skip;
		if (reason !== undefined) {
			by_suite.set(t.path, reason);
			continue;
		}
		if (missing.length === 0) {
			by_path.add(t.path);
			if (!Object.hasOwn(expected_skips, t.path)) problems.push(`undeclared skip: ${t.path}`);
			continue;
		}
		by_capability.add(t.path);
		for (const flag of missing) covered.add(flag);
		const undeclared = missing.filter(
			(flag) => !is_reference_policy_capability(flag) && !(flag in expected_capability_skips)
		);
		if (undeclared.length > 0) {
			problems.push(
				`undeclared capability skip (declare ${undeclared.join(', ')} in expected_capability_skips): ${t.path}`
			);
		}
	}
	for (const path of Object.keys(expected_skips)) {
		if (by_path.has(path)) continue;
		const suite_reason = by_suite.get(path);
		if (suite_reason !== undefined) {
			problems.push(
				`declared skip the suite declares itself (stale — remove its entry; ${suite_reason}): ${path}`
			);
			continue;
		}
		problems.push(
			by_capability.has(path)
				? `declared skip is a capability skip (remove its entry; expected_capability_skips covers it): ${path}`
				: running.has(path)
					? `declared skip registered to run (stale — remove its entry): ${path}`
					: `declared skip names no collected test (a renamed or removed test, a path missing a describe title, or a test a nested check owns): ${path}`
		);
	}
	for (const flag of Object.keys(expected_capability_skips)) {
		if (!covered.has(flag)) {
			problems.push(
				`declared capability covers no skipped test (stale — remove its entry): ${flag}`
			);
		}
	}
	return problems;
};

/**
 * Validate `expected`'s reasons.
 *
 * @param expected - test name path to the reason it skips
 * @param label - who passed it, for the error
 * @throws Error - naming every entry with an empty reason
 */
export const assert_declared_skip_reasons = (
	expected: Readonly<Record<string, string>>,
	label: string
): void => {
	const missing = Object.entries(expected)
		.filter(([, reason]) => typeof reason !== 'string' || reason.trim() === '')
		.map(([path]) => path);
	if (missing.length > 0) {
		throw new Error(`${label}: every declared skip needs a reason — ${missing.join('; ')}`);
	}
};

/**
 * Validate a backend's capability skip declarations against its config, at
 * collection: a flag the config holds `true` can skip nothing, so declaring
 * it is a contradiction between the two, not a stale entry.
 *
 * @param expected - flag to the reason the backend lacks it
 * @param capabilities - the backend's declared capabilities
 * @param label - who passed it, for the error
 * @throws Error - naming every entry with an empty reason, every key that is
 *   no boolean capability flag, is an `AnswerCapability`, or is a reference
 *   policy (the spine declares its skip), and every flag `capabilities` holds
 *   `true`
 */
export const assert_declared_capability_skips = (
	expected: ExpectedCapabilitySkips,
	capabilities: Pick<BackendCapabilities, GatingCapability>,
	label: string
): void => {
	const problems: Array<string> = [];
	for (const [flag, reason] of Object.entries(expected)) {
		const value: unknown = capabilities[flag as GatingCapability];
		if ((ANSWER_CAPABILITIES as ReadonlyArray<string>).includes(flag)) {
			problems.push(`'${flag}' is not a gating flag: it picks an answer, and skips nothing`);
		} else if (is_reference_policy_capability(flag)) {
			problems.push(
				`'${flag}' is a reference policy: the spine declares its skip (REFERENCE_POLICY_SKIP_REASONS), so remove the entry`
			);
		} else if (typeof value !== 'boolean') {
			problems.push(`'${flag}' is not a capability flag`);
		} else if (value) {
			problems.push(`'${flag}' is true in the backend's capabilities, so it skips nothing`);
		}
		if (typeof reason !== 'string' || reason.trim() === '') {
			problems.push(`'${flag}' needs a reason`);
		}
	}
	if (problems.length > 0) {
		throw new Error(`${label}: ${problems.join('; ')}`);
	}
};

/** `check_declared_skips`' capability half: the declarations and the config they are checked against. */
export interface CapabilitySkipDeclaration {
	/** Flag to the reason the backend lacks it; `{}` declares none. */
	readonly expected_capability_skips: ExpectedCapabilitySkips;
	/** The backend's declared capabilities — a declared flag held `true` throws. */
	readonly capabilities: Pick<BackendCapabilities, GatingCapability>;
}

/** Whether `suite` holds a check of its own — a direct test named `DECLARED_SKIPS_CHECK_NAME`. */
const has_own_check = (suite: RunnerTask): boolean =>
	suite.type === 'suite' &&
	suite.tasks.some((t) => t.type === 'test' && t.name === DECLARED_SKIPS_CHECK_NAME);

/**
 * Every test under `task`, as name paths starting with `prefix` — the check
 * itself left out, and nothing below a suite with a check of its own, which
 * owns its subtree.
 */
const collect_tests = (
	task: RunnerTask,
	prefix: Array<string>,
	self: RunnerTask,
	out: Array<CollectedTest>
): void => {
	if (task === self) return;
	const path = [...prefix, task.name];
	if (task.type === 'suite') {
		if (has_own_check(task)) return;
		for (const child of task.tasks) collect_tests(child, path, self, out);
	} else {
		out.push({ path: path.join(' > '), gated_skip: read_gated_skip(task) });
	}
};

/**
 * Register a closing test that holds every gated skip under the current suite
 * (the enclosing `describe`, or the file) to the declarations — see the
 * module doc. A nested suite with a check of its own owns its subtree: this
 * check neither collects nor needs declared what sits below it.
 * The paths are read from the collected tree when the test runs, so tests
 * registered after the call count, and a filtered run checks the same paths
 * as a whole one.
 *
 * @param expected_skips - test name path below the current suite to the
 *   reason it skips on this backend, for the skips with no missing flag;
 *   `{}` when none may skip
 * @param capability_skips - the capability declarations and the config they
 *   are checked against; omitted, no capability skip is declared
 * @throws Error - at collection, on an entry with no reason, or a declared
 *   flag that is no capability flag or that the config holds `true`
 */
export const check_declared_skips = (
	expected_skips: Readonly<Record<string, string>>,
	capability_skips?: CapabilitySkipDeclaration
): void => {
	assert_declared_skip_reasons(expected_skips, 'check_declared_skips');
	const expected_capability_skips = capability_skips?.expected_capability_skips ?? {};
	if (capability_skips !== undefined) {
		assert_declared_capability_skips(
			expected_capability_skips,
			capability_skips.capabilities,
			'check_declared_skips: expected_capability_skips'
		);
	}
	test(DECLARED_SKIPS_CHECK_NAME, (ctx) => {
		// a task at a file's top level has no `suite`, only its `file`
		const root: RunnerTask = ctx.task.suite ?? ctx.task.file;
		assert.strictEqual(root.type, 'suite', 'check_declared_skips: no enclosing suite');
		const tests: Array<CollectedTest> = [];
		for (const child of root.tasks) collect_tests(child, [], ctx.task, tests);
		assert.deepEqual(
			find_declared_skip_problems({ expected_skips, expected_capability_skips }, tests),
			[],
			'gated skips'
		);
	});
};

/**
 * Declare `paths` skipped for one `reason` — the entries a backend's
 * `expected_skips` spreads in per cause, so the reason an option-derived
 * predicate skips several tests for is written once.
 *
 * @param reason - why each test skips on this backend
 * @param paths - test name paths, as `check_declared_skips` keys them
 * @returns each path mapped to `reason`
 */
export const declare_skips = (
	reason: string,
	paths: ReadonlyArray<string>
): Record<string, string> => Object.fromEntries(paths.map((path) => [path, reason]));
