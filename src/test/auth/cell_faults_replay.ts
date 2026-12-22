/**
 * What `npm run test:faults -- --replay` runs: for each fault, the one
 * cheapest in-process test file the outcome file records as killing it. A
 * full pass asks which tests kill a fault, so it runs every cell suite once
 * per fault; a replay asks only whether the recorded killer still does.
 *
 * It can't show a fault that gained or moved a killer elsewhere, a lost
 * killer in a file it didn't pick, or an equivalent fault that something now
 * kills: a full pass does.
 *
 * @module
 */

import type { CellFault, CellFaultOutcome } from './cell_faults.ts';

/** One fault and the file replayed against it. */
export interface CellFaultReplay {
	readonly fault: CellFault;
	/** The test file to run, relative to `src/test/`. */
	readonly file: string;
	/** The recorded killer tests in `file` (`<file> > <full name>`): a kill is one of these failing. */
	readonly killers: ReadonlySet<string>;
}

export interface CellFaultReplayPlan {
	readonly replays: Array<CellFaultReplay>;
	/** The equivalent faults left out by name: they have no killer to replay. */
	readonly equivalent: Array<string>;
	/** The faults the outcome file records no in-process killer of. */
	readonly unrecorded: Array<string>;
}

/**
 * Picks each fault's file: among its recorded in-process killers the one with
 * the fewest tests in the recorded baseline, by name on a tie, from its
 * `killed_by` alone when any of those is recorded.
 */
export const plan_replay = (
	faults: ReadonlyArray<CellFault>,
	recorded: CellFaultOutcome
): CellFaultReplayPlan => {
	const plan: CellFaultReplayPlan = { replays: [], equivalent: [], unrecorded: [] };
	const tests_of = (file: string): number => recorded.baselines.in_process[file] ?? Infinity;
	for (const fault of faults) {
		if (fault.equivalent !== undefined) {
			plan.equivalent.push(fault.name);
			continue;
		}
		const killers = recorded.faults[fault.name]?.in_process ?? [];
		const files = [...new Set(killers.map((test) => test.split(' > ')[0]!))].sort();
		const named = files.filter((file) => fault.killed_by?.includes(file));
		let picked: string | undefined;
		for (const file of named.length > 0 ? named : files) {
			if (picked === undefined || tests_of(file) < tests_of(picked)) picked = file;
		}
		if (picked === undefined) {
			plan.unrecorded.push(fault.name);
			continue;
		}
		const prefix = `${picked} > `;
		plan.replays.push({
			fault,
			file: picked,
			killers: new Set(killers.filter((test) => test.startsWith(prefix)))
		});
	}
	return plan;
};
