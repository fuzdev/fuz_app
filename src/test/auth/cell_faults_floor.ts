/**
 * The fault run's floor on its baselines (`cell_faults_run.ts`): a baseline
 * running fewer tests of a file than the outcome file records refuses the
 * run, since a selection that shrank kills fewer faults unnoticed. Two
 * options accept a smaller file by name, and each refuses a file it doesn't
 * fit:
 *
 * - `--retiring=<file,...>` — the file is gone from the tree; its recorded
 *   tests are printed, not refused.
 * - `--shrinking=<file,...>` — the file is still in the tree and runs fewer
 *   tests than recorded (a test removed or renamed); the recorded killer tests
 *   of the file the baseline no longer ran are printed, so a kill that moved
 *   shows by name.
 *
 * A file the outcome records no fewer tests of is refused under either name,
 * and so is a file named by both.
 *
 * @module
 */

import type { CellFaultOutcome } from './cell_faults.ts';

/** The two baselines, as the outcome file keys them. */
export type CellFaultPassKey = 'in_process' | 'cross';

/** A file a baseline ran fewer tests of than the outcome file records. */
export interface ShrunkFile {
	readonly pass: CellFaultPassKey;
	readonly file: string;
	readonly line: string;
}

/** The files `by_file` runs fewer tests of than `recorded` does, each with its counts. */
export const shrunk_files = (
	pass: CellFaultPassKey,
	label: string,
	recorded: Readonly<Record<string, number>>,
	by_file: Readonly<Record<string, number>>
): Array<ShrunkFile> =>
	Object.entries(recorded)
		.filter(([file, n]) => (by_file[file] ?? 0) < n)
		.map(([file, n]) => ({
			pass,
			file,
			line: `the ${label} baseline ran ${by_file[file] ?? 0} tests of ${file}, the outcome file records ${n}`
		}));

export interface BaselineFloorOptions {
	/** The files `--retiring` names, relative to `src/test/`. */
	readonly retiring: ReadonlyArray<string>;
	/** The files `--shrinking` names, relative to `src/test/`. */
	readonly shrinking: ReadonlyArray<string>;
	/** Whether a file relative to `src/test/` is in the working tree. */
	readonly in_tree: (file: string) => boolean;
	/** The recorded outcome, whose killer tests a shrinking file's lines name. */
	readonly recorded: CellFaultOutcome;
	/** The tests each baseline ran (`<file> > <full name>`). */
	readonly ran: Readonly<Record<CellFaultPassKey, ReadonlySet<string>>>;
}

export interface BaselineFloor {
	/** Lines to print: each accepted file, and a shrinking file's recorded killers gone. */
	readonly printed: Array<string>;
	/** Why the baseline is refused; empty when the floor holds. */
	readonly refused: Array<string>;
}

/**
 * Holds the baselines to the outcome file's counts, accepting the files
 * `--retiring` and `--shrinking` name as the module doc says.
 *
 * @param shrank - the files the baselines ran fewer tests of (`shrunk_files`)
 * @param options - the named files and what the check reads
 * @returns the lines to print and the refusals
 */
export const check_baseline_floor = (
	shrank: ReadonlyArray<ShrunkFile>,
	options: BaselineFloorOptions
): BaselineFloor => {
	const { in_tree, recorded, ran } = options;
	const retiring = new Set(options.retiring);
	const shrinking = new Set(options.shrinking);
	const printed: Array<string> = [];
	const refused: Array<string> = [];
	for (const file of retiring) {
		if (shrinking.has(file)) refused.push(`--retiring and --shrinking both name ${file}`);
	}
	for (const { pass, file, line } of shrank) {
		if (retiring.has(file)) {
			printed.push(`${line} (--retiring)`);
		} else if (shrinking.has(file)) {
			printed.push(`${line} (--shrinking)`);
			const gone = new Set<string>();
			for (const entry of Object.values(recorded.faults)) {
				for (const test of entry[pass]) {
					if (test.startsWith(`${file} > `) && !ran[pass].has(test)) gone.add(test);
				}
			}
			for (const test of [...gone].sort())
				printed.push(`  a recorded killer the baseline no longer ran: ${test}`);
		} else {
			refused.push(line);
		}
	}
	for (const file of retiring) {
		if (in_tree(file)) {
			refused.push(`--retiring names ${file}, which is still in the tree`);
		} else if (!shrank.some((s) => s.file === file)) {
			refused.push(`--retiring names ${file}, which the outcome file records no tests of`);
		}
	}
	for (const file of shrinking) {
		if (!in_tree(file)) {
			refused.push(
				`--shrinking names ${file}, which is gone from the tree (--retiring names a retired file)`
			);
		} else if (!shrank.some((s) => s.file === file)) {
			refused.push(`--shrinking names ${file}, which no baseline ran fewer tests of`);
		}
	}
	return { printed, refused };
};
