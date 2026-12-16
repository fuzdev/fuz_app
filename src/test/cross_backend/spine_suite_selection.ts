/**
 * Which of the shipped spine suites `spine_suites.cross.test.ts` runs, read
 * from `FUZ_TEST_SPINE_SUITES`. Unset, it runs them all through
 * `describe_spine_cross_suites`; a named selection runs a subset through
 * `register_spine_suites`, derived from the suite registry (`SUITE_NAMES`),
 * so a suite added there joins its selection with no list to update. Any
 * other value throws, so a typo never runs nothing.
 *
 * @module
 */

import { SUITE_NAMES, type SuiteName } from '#lib/testing/cross_backend/spine_suites.ts';

/** The env var naming the selection. */
export const SPINE_SUITES_ENV = 'FUZ_TEST_SPINE_SUITES';

/** A subset of the spine suites, and whether the id seeding cases run beside them. */
export interface SpineSuiteSelection {
	readonly names: ReadonlyArray<SuiteName>;
	/** Whether the seeded-foreign runner (`id_seeding.ts`) runs, which reaches every cell verb. */
	readonly id_seeding: boolean;
}

/**
 * The named selections.
 *
 * - `cell` — what can observe a planted cell-rule fault (the cell fault run,
 *   `auth/cell_faults_run.ts`): every `cell_*` suite (`cell_review`'s
 *   review-gate and steward cases among them), `fact_serving` (its reads are
 *   cell-gated), and the id seeding cases. Other suites reach cells only as
 *   setup — the scope cells of the role-shaped suites, the mount probes, the
 *   envelope walks over the cell verbs — which the cell suites also cover, so
 *   a kill there would change no fault's status, only its killers.
 */
export const SPINE_SUITE_SELECTIONS: Readonly<Record<string, SpineSuiteSelection>> = {
	cell: {
		names: SUITE_NAMES.filter((name) => name.startsWith('cell_') || name === 'fact_serving'),
		id_seeding: true
	}
};

/**
 * The selection `value` names, or `null` (every suite) when it is unset.
 *
 * @param value - the env var's value
 * @throws Error - on any value that names no selection, the empty string included
 */
export const read_spine_suite_selection = (
	value: string | undefined
): SpineSuiteSelection | null => {
	if (value === undefined) return null;
	const selection = Object.hasOwn(SPINE_SUITE_SELECTIONS, value)
		? SPINE_SUITE_SELECTIONS[value]
		: undefined;
	if (selection === undefined) {
		throw new Error(
			`${SPINE_SUITES_ENV}: unknown selection '${value}', expected unset or one of ` +
				Object.keys(SPINE_SUITE_SELECTIONS).join(', ')
		);
	}
	return selection;
};
