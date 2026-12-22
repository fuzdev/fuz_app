/**
 * Holds the cell fault list (`cell_faults.ts`) to today's source, so an edit
 * to a shipped form can't leave a fault planting nothing: every `find`
 * occurs exactly once in its file, as the fault's earlier edits left it.
 * Each check reports every problem it finds at once. Also the run's floor on
 * its baselines (`cell_faults_floor.ts`) and what a replay runs
 * (`cell_faults_replay.ts`), which the run itself never tests.
 * Running the faults is `cell_faults_run.ts`, on demand.
 *
 * @module
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { describe, test, assert } from 'vitest';

import {
	CELL_FAULT_CROSS_SUITES,
	CELL_FAULT_SUITES,
	CELL_FAULTS,
	CELL_FAULTS_OUTCOME_URL,
	CELL_FAULTS_SHARED,
	CELL_FAULTS_SINGLE,
	type CellFault,
	type CellFaultOutcome
} from './cell_faults.ts';
import {
	check_baseline_floor,
	shrunk_files,
	type BaselineFloorOptions
} from './cell_faults_floor.ts';
import { plan_replay } from './cell_faults_replay.ts';

const LIB_DIR = new URL('../../lib/', import.meta.url);
const TEST_DIR = new URL('../', import.meta.url);

const read_lib_file = (file: string): string => readFileSync(new URL(file, LIB_DIR), 'utf8');

const count_occurrences = (text: string, find: string): number => text.split(find).length - 1;

/** Every test file under `src/test/`, relative to the repo, as a vitest filter reads it. */
const TEST_FILES: ReadonlyArray<string> = readdirSync(TEST_DIR, {
	recursive: true,
	encoding: 'utf8'
})
	.filter((f) => f.endsWith('.test.ts'))
	.map((f) => `src/test/${f}`);

/** Fails once with every problem found, so one run shows them all. */
const assert_none = (problems: ReadonlyArray<string>, heading: string, hint?: string): void => {
	if (problems.length === 0) return;
	const lines = [`${heading} (${problems.length}):`, ...problems.map((p) => `  ${p}`)];
	if (hint) lines.push(hint);
	assert.fail(lines.join('\n'));
};

/** The find's first line the text no longer holds, else its first line: the line that moved. */
const first_line = (text: string, source?: string): string => {
	const lines = text.split('\n');
	return JSON.stringify(
		(source === undefined ? undefined : lines.find((l) => l !== '' && !source.includes(l))) ??
			lines[0]
	);
};

describe('the cell fault list', () => {
	test('names are unique', () => {
		const seen: Set<string> = new Set();
		const problems: Array<string> = [];
		for (const fault of CELL_FAULTS) {
			if (seen.has(fault.name)) problems.push(`duplicate fault name ${fault.name}`);
			seen.add(fault.name);
		}
		assert_none(problems, 'duplicate fault names');
	});

	test('every fault has an edit, and every edit changes its text', () => {
		const problems: Array<string> = [];
		for (const fault of CELL_FAULTS) {
			if (fault.edits.length === 0) problems.push(`${fault.name}: no edits`);
			for (const edit of fault.edits) {
				if (edit.find.length === 0) problems.push(`${fault.name}: an empty find`);
				if (edit.replace === edit.find) problems.push(`${fault.name}: replace equals find`);
			}
		}
		assert_none(problems, 'faults whose edits change nothing');
	});

	test('every find occurs exactly once, applied in order', () => {
		const problems: Array<string> = [];
		for (const fault of CELL_FAULTS) {
			const texts: Map<string, string> = new Map();
			// a later edit to a file whose find failed would read text it didn't leave
			const broken: Set<string> = new Set();
			for (const edit of fault.edits) {
				if (broken.has(edit.file)) continue;
				const text = texts.get(edit.file) ?? read_lib_file(edit.file);
				const count = count_occurrences(text, edit.find);
				if (count !== 1) {
					const state = count === 0 ? 'gone' : 'ambiguous';
					problems.push(
						`${fault.name}: ${edit.file}, found ${count} times (${state}): ${first_line(edit.find, text)}`
					);
					broken.add(edit.file);
					continue;
				}
				texts.set(
					edit.file,
					text.replace(edit.find, () => edit.replace)
				);
			}
		}
		assert_none(
			problems,
			'stale finds in the cell fault list',
			"Update each edit in src/test/auth/cell_faults.ts to today's source, then check the " +
				'faults still plant: npm run test:faults -- <names>'
		);
	});

	test('every find runs through the end of its line, outside a comment', () => {
		const problems: Array<string> = [];
		for (const fault of CELL_FAULTS) {
			const texts: Map<string, string> = new Map();
			for (const edit of fault.edits) {
				const text = texts.get(edit.file) ?? read_lib_file(edit.file);
				const at = text.indexOf(edit.find);
				// a stale find is the once check's to report
				if (at === -1) continue;
				const end = at + edit.find.length;
				if (!edit.find.endsWith('\n') && end < text.length && text[end] !== '\n') {
					const rest = text.slice(end, text.indexOf('\n', end));
					problems.push(
						`${fault.name}: ${edit.file}, the find stops short of ${JSON.stringify(rest)}`
					);
				}
				const line_start = text.lastIndexOf('\n', at) + 1;
				const line = text.slice(line_start, text.indexOf('\n', at)).trimStart();
				if (/^(\/\/|\/\*|\*)/.test(line)) {
					problems.push(`${fault.name}: ${edit.file}, the find starts in a comment`);
				}
				texts.set(
					edit.file,
					text.replace(edit.find, () => edit.replace)
				);
			}
		}
		assert_none(
			problems,
			'finds that stop mid-line or plant into a comment',
			'A find is the line it changes, through its end: extend it, and its replace alike.'
		);
	});

	test('every named killer is a test file', () => {
		const problems: Array<string> = [];
		for (const fault of CELL_FAULTS) {
			for (const file of fault.killed_by ?? []) {
				if (!file.endsWith('.test.ts')) problems.push(`${fault.name}: ${file} is not a test file`);
				else if (!existsSync(new URL(file, TEST_DIR))) {
					problems.push(`${fault.name}: no test file ${file}`);
				}
			}
		}
		assert_none(problems, 'named killers that are not test files');
	});

	test('a single fault is one edit in one form', () => {
		const problems: Array<string> = [];
		for (const fault of CELL_FAULTS_SINGLE) {
			if (fault.form === 'shared') problems.push(`${fault.name}: a single fault in form shared`);
			if (fault.edits.length !== 1) problems.push(`${fault.name}: ${fault.edits.length} edits`);
			if (fault.shares !== undefined) problems.push(`${fault.name}: a single fault with shares`);
		}
		assert_none(problems, 'malformed single faults');
	});

	test('a shared fault plants its rule in more than one place, in the same direction', () => {
		const singles = new Map(CELL_FAULTS_SINGLE.map((f) => [f.name, f]));
		const problems: Array<string> = [];
		for (const fault of CELL_FAULTS_SHARED) {
			if (fault.form !== 'shared') problems.push(`${fault.name}: form ${fault.form}`);
			if (!fault.name.startsWith('shared_')) problems.push(`${fault.name}: no shared_ prefix`);
			if (!fault.shares) {
				problems.push(`${fault.name}: no shares`);
				continue;
			}
			for (const name of fault.shares) {
				const member = singles.get(name);
				if (!member) {
					problems.push(`${fault.name}: no single fault ${name}`);
					continue;
				}
				if (member.direction !== fault.direction) {
					problems.push(`${fault.name}: ${name}'s direction is ${member.direction}`);
				}
				if (member.equivalent !== undefined) problems.push(`${fault.name}: ${name} is equivalent`);
				if (member.form === 'wire') problems.push(`${fault.name}: ${name} is a wire fault`);
			}
			if (fault.shares.length < 2) problems.push(`${fault.name} plants one single fault`);
		}
		assert_none(problems, 'malformed shared faults');
	});

	test('every suite filter the run passes matches a test file', () => {
		const problems = [...CELL_FAULT_SUITES, ...CELL_FAULT_CROSS_SUITES]
			.filter((filter) => !TEST_FILES.some((f) => f.includes(filter)))
			.map((filter) => `${filter} matches no test file, so the run drops it silently`);
		assert_none(problems, 'stale suite filters in cell_faults.ts');
	});

	test('every named killer is a file the run selects', () => {
		const problems: Array<string> = [];
		for (const fault of CELL_FAULTS) {
			for (const file of fault.killed_by ?? []) {
				const path = `src/test/${file}`;
				const selected = [...CELL_FAULT_SUITES, ...CELL_FAULT_CROSS_SUITES].some((filter) =>
					path.includes(filter)
				);
				if (!selected) problems.push(`${fault.name}: no pass runs ${file}`);
			}
		}
		assert_none(problems, 'named killers the run never runs');
	});

	test('the outcome file records every listed fault, and no other', () => {
		assert.ok(
			existsSync(CELL_FAULTS_OUTCOME_URL),
			'no outcome file: record one with npm run test:faults -- --cross --write'
		);
		const outcome: CellFaultOutcome = JSON.parse(readFileSync(CELL_FAULTS_OUTCOME_URL, 'utf8'));
		const listed = new Set(CELL_FAULTS.map((f) => f.name));
		const recorded = new Set(Object.keys(outcome.faults));
		const problems = [
			...[...listed].filter((n) => !recorded.has(n)).map((n) => `${n}: listed, not recorded`),
			...[...recorded].filter((n) => !listed.has(n)).map((n) => `${n}: recorded, no longer listed`)
		];
		assert_none(
			problems,
			'the outcome file is out of step with the list',
			'Run the faults named with --cross --write (an unfiltered run drops the unlisted ones): ' +
				'npm run test:faults -- <names> --cross --write'
		);
	});
});

describe("the run's baseline floor", () => {
	const recorded: CellFaultOutcome = {
		baselines: { in_process: { 'a.test.ts': 3, 'gone.test.ts': 2 }, cross: { 'x.test.ts': 2 } },
		faults: {
			f1: {
				in_process: ['a.test.ts > kept', 'a.test.ts > renamed'],
				cross: ['x.test.ts > dropped']
			},
			f2: { in_process: ['gone.test.ts > t'], cross: [] }
		}
	};
	const options = (over: Partial<BaselineFloorOptions> = {}): BaselineFloorOptions => ({
		retiring: [],
		shrinking: [],
		in_tree: (file) => file !== 'gone.test.ts',
		recorded,
		ran: {
			in_process: new Set(['a.test.ts > kept', 'a.test.ts > other']),
			cross: new Set(['x.test.ts > kept'])
		},
		...over
	});
	const shrank = [
		...shrunk_files('in_process', 'in-process', recorded.baselines.in_process, { 'a.test.ts': 2 }),
		...shrunk_files('cross', 'cross', recorded.baselines.cross, { 'x.test.ts': 1 })
	];

	test('a file running fewer tests than recorded refuses the run unless named', () => {
		assert.deepEqual(
			shrank.map((s) => s.file),
			['a.test.ts', 'gone.test.ts', 'x.test.ts']
		);
		const floor = check_baseline_floor(shrank, options());
		assert.strictEqual(floor.refused.length, 3);
		assert.deepEqual(floor.printed, []);
	});

	test('--shrinking accepts a file still in the tree and names its recorded killers gone', () => {
		const floor = check_baseline_floor(
			shrank,
			options({
				retiring: ['gone.test.ts'],
				shrinking: ['a.test.ts', 'x.test.ts']
			})
		);
		assert.deepEqual(floor.refused, []);
		assert.ok(floor.printed.some((l) => l.endsWith('(--shrinking)') && l.includes('a.test.ts')));
		assert.ok(floor.printed.some((l) => l.endsWith('(--retiring)') && l.includes('gone.test.ts')));
		const gone = floor.printed.filter((l) => l.includes('no longer ran'));
		assert.deepEqual(
			gone.map((l) => l.split(': ').at(-1)),
			['a.test.ts > renamed', 'x.test.ts > dropped']
		);
	});

	test('--shrinking refuses a file gone from the tree, one that did not shrink, and one --retiring names', () => {
		const floor = check_baseline_floor(
			shrank,
			options({
				retiring: ['gone.test.ts', 'a.test.ts'],
				shrinking: ['gone.test.ts', 'a.test.ts', 'x.test.ts', 'b.test.ts']
			})
		);
		const refused = floor.refused.join('\n');
		assert.include(refused, '--retiring and --shrinking both name gone.test.ts');
		assert.include(refused, '--retiring names a.test.ts, which is still in the tree');
		assert.include(refused, '--shrinking names gone.test.ts, which is gone from the tree');
		assert.include(refused, '--shrinking names b.test.ts, which no baseline ran fewer tests of');
	});

	test('--retiring still refuses a file in the tree', () => {
		const floor = check_baseline_floor(shrank, options({ retiring: ['a.test.ts'] }));
		assert.include(
			floor.refused.join('\n'),
			'--retiring names a.test.ts, which is still in the tree'
		);
	});
});

describe('the replay plan', () => {
	const fault = (name: string, over: Partial<CellFault> = {}): CellFault => ({
		name,
		form: 'sql',
		direction: 'too_much',
		edits: [],
		...over
	});
	const recorded: CellFaultOutcome = {
		baselines: { in_process: { 'big.test.ts': 9, 'b.test.ts': 2, 'a.test.ts': 2 }, cross: {} },
		faults: {
			f: {
				in_process: ['a.test.ts > t1', 'a.test.ts > t2', 'b.test.ts > t', 'big.test.ts > t'],
				cross: []
			},
			cross_only: { in_process: [], cross: ['x.test.ts > t'] }
		}
	};

	test('picks the recorded killer file with the fewest tests, by name on a tie', () => {
		const { replays } = plan_replay([fault('f')], recorded);
		assert.deepEqual(
			replays.map((r) => [r.file, [...r.killers]]),
			[['a.test.ts', ['a.test.ts > t1', 'a.test.ts > t2']]]
		);
	});

	test('picks among killed_by when one of its files is recorded', () => {
		const named = plan_replay([fault('f', { killed_by: ['big.test.ts'] })], recorded);
		assert.strictEqual(named.replays[0]?.file, 'big.test.ts');
		const elsewhere = plan_replay([fault('f', { killed_by: ['x.test.ts'] })], recorded);
		assert.strictEqual(elsewhere.replays[0]?.file, 'a.test.ts');
	});

	test('names what it leaves out', () => {
		const plan = plan_replay(
			[fault('f', { equivalent: 'why' }), fault('cross_only'), fault('new')],
			recorded
		);
		assert.deepEqual(plan, {
			replays: [],
			equivalent: ['f'],
			unrecorded: ['cross_only', 'new']
		});
	});

	test('the committed outcome gives every fault not equivalent a killer to replay', () => {
		const outcome: CellFaultOutcome = JSON.parse(readFileSync(CELL_FAULTS_OUTCOME_URL, 'utf8'));
		const { replays, unrecorded } = plan_replay(CELL_FAULTS, outcome);
		assert_none(unrecorded, 'faults no in-process test is recorded killing');
		assert.isAbove(replays.length, 0);
	});
});
