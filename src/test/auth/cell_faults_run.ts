/**
 * `npm run test:faults` — plants each fault of the cell fault list
 * (`cell_faults.ts`) in a copy of the repo, runs the cell suites against it,
 * and records which test files kill it.
 *
 * On demand, not in CI: the answer changes when a cell rule changes or a test
 * retires, and a full pass runs the suites once per fault. The working tree
 * is never written. The copy lives under the run directory (`--dir=<path>`,
 * else `FUZ_FAULTS_DIR`, else `~/.cache/fuz_app_cell_faults`) and is
 * refreshed from the working tree at the start of every run: `src/`, the
 * config files, and `node_modules` as a symlink. The copy drops the find-once
 * check (`cell_faults.test.ts`), which every planted fault fails. Each fault's
 * edits are applied to the copy and its files restored afterward, on error
 * too. A lockfile per copy refuses a second run on the same one.
 *
 * A run first runs the suites with no fault planted and refuses to go on
 * unless they pass, since a fault is killed only by a test that passed
 * without it. A fault is `killed` when a test fails; `error` when a file
 * failed to load, the run gave no report, the suites ran a different number
 * of tests than the baseline did, or a failure says the database refused a
 * statement (`BROKEN_SQL`) — a fault that breaks loading, registration or
 * the SQL itself kills nothing a check names; `survived` otherwise.
 *
 * `--cross` also runs, after the in-process suites, the single-backend spine
 * suites (`spine_suites.cross.test.ts`) under the `cross_backend_ts_node`
 * project: a TS spine binary spawned from the copy's own source, so it serves
 * the planted fault. It reaches the cell suites with no in-process leg
 * (`CELL_FAULT_SUITES` names them). The project listens on fixed ports, so a
 * `--cross` run is unsharded and can't run beside another `cross_backend_ts_node`
 * run.
 *
 * Writes `<dir>/report.json` (or `report_shard_<i>_<n>.json`) and prints a
 * summary: each fault killed or survived, and by which test files, with each
 * failed test's first failure line in the report. A fault with `killed_by` is
 * flagged as a named killer mismatch when it survives, when only other files
 * kill it, or when its named killers' pair-check failures (whose first line
 * names each direction) go only the other way from the fault's `direction`.
 * The flag changes no status.
 *
 * Usage: `npm run test:faults -- [names...] [--form=mem|sql|wire|shared]
 * [--shard=<i>/<n>] [--cross] [--dir=<path>]`. Shards take every n-th fault
 * from the i-th (0-based) and copy the repo separately, so they can run at
 * once.
 *
 * The spawned vitest's `TMPDIR` is a directory beside the copy, emptied after
 * each run (vitest leaves a directory behind per run). `GIT_DIR` points at the
 * working tree's `.git`, which `vite.config.ts` reads, with
 * `GIT_OPTIONAL_LOCKS=0` so that read takes no lock in it.
 *
 * @module
 */

import { spawn } from 'node:child_process';
import {
	cpSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CELL_FAULTS, type CellFault, type CellFaultForm } from './cell_faults.ts';

/**
 * The suites a fault is run against: every in-process suite that reaches a
 * cell rule.
 *
 * Left out of the default pass, since they run only cross-process: the shipped
 * `describe_cell_grant_steward_cross_tests`,
 * `describe_cell_moderator_cross_tests`, `describe_cell_proposal_cross_tests`,
 * `describe_cell_review_cross_tests`, `describe_cell_ref_admission_cross_tests`
 * (fuz_app's in-process ref admission cases are its own) and
 * `describe_fact_serving_cross_tests`, which `--cross` runs
 * (`CELL_FAULT_CROSS_SUITES`); and every backend but the TS spine on Node, the
 * Rust spine among them, which has its own forms.
 */
export const CELL_FAULT_SUITES: ReadonlyArray<string> = [
	'src/test/auth/cell',
	'src/test/db/cell',
	'src/test/cross_backend/conformance_participation.db.test.ts',
	'src/test/cross_backend/conformance_off_surface.db.test.ts',
	'src/test/cross_backend/conformance_cell_cases.test.ts',
	'src/test/server/serve_fact_route.db.test.ts',
	'src/test/testing/cross_backend/id_seeding.test.ts',
	'src/test/testing/cross_backend/test_cell_gated_create_authorize.test.ts'
];

/**
 * What `--cross` runs: every shipped single-backend suite, the cell ones
 * among them, over a TS spine on Node spawned from the copy.
 */
export const CELL_FAULT_CROSS_SUITES: ReadonlyArray<string> = [
	'--project',
	'cross_backend_ts_node',
	'src/test/cross_backend/spine_suites.cross.test.ts'
];

/** What the run copies from the working tree, besides `node_modules`. */
const COPIED_ENTRIES = ['src', 'static', 'package.json', 'tsconfig.json', 'vite.config.ts'];

/** The find-once check, removed from the copy: `CELL_FAULT_SUITES` matches it. */
const FIND_ONCE_CHECK = 'src/test/auth/cell_faults.test.ts';

/**
 * A failure message saying the database refused the statement itself, or that
 * the edit crashed a handler (a 500, or JSON-RPC's `-32603`): the planted edit
 * broke the SQL, so its failures kill nothing a check names. Database-shaped
 * forms only, so prose such as "offer does not exist" stays a kill.
 */
const BROKEN_SQL =
	/cannot infer a pglet type|could not determine data type of parameter|syntax error at (?:or near|end of input)|operator does not exist:|(?:relation|column|function|table|type)\b[^:]*? does not exist|"code":-32603|"status":500\b/;

/** A vitest run that takes longer is stopped and counted as an error. */
const VITEST_TIMEOUT_MS = 20 * 60_000;

const REPO_DIR = fileURLToPath(new URL('../../..', import.meta.url));

interface FailedTest {
	/** `<file> > <full name>`, the file relative to `src/test/`. */
	readonly test: string;
	readonly file: string;
	/** The first line of the first failure message. */
	readonly message: string;
}

interface SuiteRun {
	readonly passed: number;
	readonly failed: ReadonlyArray<FailedTest>;
	/** Files that failed with no test failing: a load error. */
	readonly file_errors: ReadonlyArray<string>;
	readonly no_report: boolean;
	readonly ms: number;
}

type FaultStatus = 'killed' | 'survived' | 'error';

interface FaultResult {
	readonly name: string;
	readonly form: CellFaultForm;
	readonly direction: string;
	readonly equivalent: string | null;
	readonly shares: ReadonlyArray<string> | null;
	readonly status: FaultStatus;
	/** Test files with a failing test, and how many failed in each. */
	readonly killers: Record<string, number>;
	readonly failed: ReadonlyArray<FailedTest>;
	/** Load errors, a missing report, or a test count off the baseline's. */
	readonly errors: ReadonlyArray<string>;
	/** How the run departs from the fault's `killed_by`, `null` when it doesn't (`named_killer_mismatch`). */
	readonly named_killer: string | null;
	readonly ms: number;
}

interface RunArgs {
	readonly names: ReadonlyArray<string>;
	readonly form: CellFaultForm | null;
	readonly shard: { readonly index: number; readonly count: number } | null;
	readonly cross: boolean;
	readonly dir: string;
}

const FORMS: ReadonlyArray<CellFaultForm> = ['mem', 'sql', 'wire', 'shared'];

const parse_args = (argv: ReadonlyArray<string>): RunArgs => {
	const names: Array<string> = [];
	let form: CellFaultForm | null = null;
	let shard: RunArgs['shard'] = null;
	let cross = false;
	let dir = process.env.FUZ_FAULTS_DIR || join(homedir(), '.cache', 'fuz_app_cell_faults');
	for (const arg of argv) {
		if (arg.startsWith('--form=')) {
			const value = arg.slice('--form='.length);
			const known = FORMS.find((f) => f === value);
			if (!known) throw new Error(`--form must be one of ${FORMS.join(', ')}, got ${value}`);
			form = known;
		} else if (arg.startsWith('--shard=')) {
			const match = /^(\d+)\/(\d+)$/.exec(arg.slice('--shard='.length));
			if (!match) throw new Error(`--shard must be <i>/<n>, got ${arg}`);
			const index = Number(match[1]);
			const count = Number(match[2]);
			if (count < 1 || index >= count) throw new Error(`--shard out of range: ${arg}`);
			shard = { index, count };
		} else if (arg === '--cross') {
			cross = true;
		} else if (arg.startsWith('--dir=')) {
			dir = arg.slice('--dir='.length);
		} else if (arg.startsWith('--')) {
			throw new Error(`unknown option ${arg}`);
		} else {
			names.push(arg);
		}
	}
	if (cross && shard) throw new Error('--cross runs on fixed ports, so it takes no --shard');
	return { names, form, shard, cross, dir };
};

const select_faults = (args: RunArgs): Array<CellFault> => {
	const known = new Set(CELL_FAULTS.map((f) => f.name));
	const unknown = args.names.filter((n) => !known.has(n));
	if (unknown.length > 0) throw new Error(`no fault named ${unknown.join(', ')}`);
	const shard = args.shard;
	return CELL_FAULTS.filter(
		(f) =>
			(args.names.length === 0 || args.names.includes(f.name)) &&
			(!args.form || f.form === args.form)
	).filter((_, i) => !shard || i % shard.count === shard.index);
};

/**
 * Takes the copy's lockfile, or throws when a live run holds it. A lockfile
 * whose process is gone is taken over.
 */
const acquire_lock = (lock_file: string): void => {
	try {
		writeFileSync(lock_file, String(process.pid), { flag: 'wx' });
		return;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
	}
	const pid = Number(readFileSync(lock_file, 'utf8'));
	let alive = false;
	try {
		process.kill(pid, 0);
		alive = true;
	} catch {}
	if (alive) throw new Error(`another run (pid ${pid}) holds ${lock_file}`);
	writeFileSync(lock_file, String(process.pid));
};

/** Replaces the copy's files with the working tree's, so a killed run leaves no fault behind. */
const refresh_copy = (copy_dir: string): void => {
	mkdirSync(copy_dir, { recursive: true });
	for (const entry of COPIED_ENTRIES) {
		const target = join(copy_dir, entry);
		rmSync(target, { recursive: true, force: true });
		cpSync(join(REPO_DIR, entry), target, { recursive: true });
	}
	// the find-once check fails on every planted fault, so it would name itself a killer
	rmSync(join(copy_dir, FIND_ONCE_CHECK));
	const node_modules = join(copy_dir, 'node_modules');
	if (!existsSync(node_modules)) symlinkSync(join(REPO_DIR, 'node_modules'), node_modules, 'dir');
};

interface SuiteSet {
	readonly label: string;
	/** The vitest arguments naming the suites. */
	readonly args: ReadonlyArray<string>;
	readonly env: Record<string, string>;
}

const IN_PROCESS: SuiteSet = { label: 'in-process', args: CELL_FAULT_SUITES, env: {} };

const CROSS: SuiteSet = {
	label: 'cross',
	args: CELL_FAULT_CROSS_SUITES,
	env: { FUZ_TEST_CROSS_BACKEND: '1' }
};

const run_suites = async (
	set: SuiteSet,
	copy_dir: string,
	tmp_dir: string,
	report_file: string
): Promise<SuiteRun> => {
	const start = performance.now();
	rmSync(report_file, { force: true });
	rmSync(tmp_dir, { recursive: true, force: true });
	mkdirSync(tmp_dir, { recursive: true });
	await new Promise<void>((resolve) => {
		const child = spawn(
			join(copy_dir, 'node_modules/.bin/vitest'),
			['run', ...set.args, '--reporter=json', `--outputFile=${report_file}`],
			{
				cwd: copy_dir,
				stdio: 'ignore',
				env: {
					...process.env,
					...set.env,
					TMPDIR: tmp_dir,
					GIT_DIR: join(REPO_DIR, '.git'),
					GIT_OPTIONAL_LOCKS: '0'
				},
				timeout: VITEST_TIMEOUT_MS,
				killSignal: 'SIGKILL'
			}
		);
		child.on('close', () => resolve());
		child.on('error', () => resolve());
	});
	rmSync(tmp_dir, { recursive: true, force: true });
	const ms = Math.round(performance.now() - start);
	let report: VitestJsonReport;
	try {
		report = JSON.parse(readFileSync(report_file, 'utf8'));
	} catch {
		return { passed: 0, failed: [], file_errors: [], no_report: true, ms };
	}
	let passed = 0;
	const failed: Array<FailedTest> = [];
	const file_errors: Array<string> = [];
	for (const file of report.testResults) {
		const rel = to_test_relative(file.name);
		let file_failed = false;
		for (const a of file.assertionResults) {
			if (a.status === 'passed') passed++;
			if (a.status === 'failed') {
				const message = (a.failureMessages?.[0] ?? '').split('\n')[0] ?? '';
				failed.push({ test: `${rel} > ${a.fullName}`, file: rel, message });
				file_failed = true;
			}
		}
		if (file.status === 'failed' && !file_failed) {
			file_errors.push(`${rel}: ${(file.message ?? '').split('\n')[0]}`);
		}
	}
	return { passed, failed, file_errors, no_report: false, ms };
};

/** The slice of vitest's JSON reporter output the runner reads. */
interface VitestJsonReport {
	readonly testResults: ReadonlyArray<{
		readonly name: string;
		readonly status: string;
		readonly message?: string;
		readonly assertionResults: ReadonlyArray<{
			readonly status: string;
			readonly fullName: string;
			readonly failureMessages?: ReadonlyArray<string>;
		}>;
	}>;
}

const to_test_relative = (path: string): string => {
	const i = path.indexOf('/src/test/');
	return i === -1 ? path : path.slice(i + '/src/test/'.length);
};

const killers_of = (failed: ReadonlyArray<FailedTest>): Record<string, number> => {
	const killers: Record<string, number> = {};
	for (const { file } of failed) killers[file] = (killers[file] ?? 0) + 1;
	return killers;
};

/** A suite set's baseline: how many tests it ran with no fault planted. */
interface Baseline {
	readonly set: SuiteSet;
	readonly tests: number;
}

/** Applies `fault` to the copy, runs each suite set, and restores every file it touched. */
const run_fault = async (
	fault: CellFault,
	baselines: ReadonlyArray<Baseline>,
	copy_dir: string,
	tmp_dir: string,
	report_file: string
): Promise<FaultResult> => {
	const originals: Map<string, string> = new Map();
	const failed: Array<FailedTest> = [];
	const errors: Array<string> = [];
	let ms = 0;
	try {
		const texts: Map<string, string> = new Map();
		for (const edit of fault.edits) {
			const path = join(copy_dir, 'src/lib', edit.file);
			if (!originals.has(path)) originals.set(path, readFileSync(path, 'utf8'));
			const text = texts.get(path) ?? originals.get(path)!;
			const count = text.split(edit.find).length - 1;
			if (count !== 1) throw new Error(`find occurs ${count} times in ${edit.file}`);
			texts.set(
				path,
				text.replace(edit.find, () => edit.replace)
			);
		}
		for (const [path, text] of texts) writeFileSync(path, text);
		for (const { set, tests } of baselines) {
			const run = await run_suites(set, copy_dir, tmp_dir, report_file);
			ms += run.ms;
			failed.push(...run.failed);
			errors.push(...run.file_errors);
			if (run.no_report) {
				errors.push(`${set.label}: no report`);
			} else if (run.passed + run.failed.length !== tests) {
				errors.push(
					`${set.label}: ${run.passed + run.failed.length} tests ran, the baseline ran ${tests}`
				);
			}
		}
	} catch (error) {
		errors.push(String(error));
	} finally {
		for (const [path, text] of originals) writeFileSync(path, text);
	}
	const broken = failed.find((f) => BROKEN_SQL.test(f.message));
	if (broken) errors.push(`the edit broke a statement: ${broken.test}: ${broken.message}`);
	const status: FaultStatus =
		errors.length > 0 ? 'error' : failed.length > 0 ? 'killed' : 'survived';
	const named_killer = named_killer_mismatch(fault, status, failed);
	return {
		name: fault.name,
		form: fault.form,
		direction: fault.direction,
		equivalent: fault.equivalent ?? null,
		shares: fault.shares ?? null,
		status,
		killers: killers_of(failed),
		failed,
		errors,
		named_killer,
		ms
	};
};

/**
 * The first line of a pair check's failure (`assert_no_pair_failures` in
 * `../cell_pairs.ts`): `<n> of <m> cases depart from the form's own singles
 * (<form> <check> <direction> <count>; …); the smallest:`. A change to that
 * line changes this.
 */
const PAIR_SUMMARY = /depart from the form's own singles \((.*)\); the smallest/;
const PAIR_SUMMARY_DIRECTION = /\b(too_much|too_little|either|tier) \d+$/;

/** The directions a pair check's failure line names, `tier` aside, which says none. */
const pair_failure_directions = (message: string): Array<string> => {
	const summary = PAIR_SUMMARY.exec(message)?.[1];
	if (summary === undefined) return [];
	const directions: Array<string> = [];
	for (const entry of summary.split('; ')) {
		const direction = PAIR_SUMMARY_DIRECTION.exec(entry)?.[1];
		if (direction !== undefined && direction !== 'tier') directions.push(direction);
	}
	return directions;
};

/**
 * How a run departs from the fault's `killed_by`: it survived, or only other
 * files killed it, or its named killers' failures (where a pair check's line
 * says) went only the other way from the fault's `direction`. `null` for a
 * fault naming no killer, an errored run (its errors say why), or a run that
 * fits. The direction is the pair's against its singles, so a fault that
 * shifts only the singles shows the other way: read a flag, don't trust it
 * blindly.
 */
const named_killer_mismatch = (
	fault: CellFault,
	status: FaultStatus,
	failed: ReadonlyArray<FailedTest>
): string | null => {
	const named = fault.killed_by;
	if (!named || named.length === 0 || status === 'error') return null;
	if (status === 'survived') return `survived, though killed_by names ${named.join(', ')}`;
	const by_named = failed.filter((f) => named.includes(f.file));
	if (by_named.length === 0) {
		const others = [...new Set(failed.map((f) => f.file))].join(', ');
		return `killed only by ${others}, not by killed_by's ${named.join(', ')}`;
	}
	const directions = new Set(by_named.flatMap((f) => pair_failure_directions(f.message)));
	if (directions.size === 0 || fault.direction === 'either') return null;
	if (directions.has(fault.direction) || directions.has('either')) return null;
	return `its named killers failed ${[...directions].join(', ')}, the fault says ${fault.direction}`;
};

const format_result = (r: FaultResult): string => {
	const label = r.equivalent ? `${r.status} (equivalent)` : r.status;
	const killers = Object.entries(r.killers)
		.map(([file, n]) => `${file} (${n})`)
		.join(', ');
	const errors = r.errors.length > 0 ? ` errors: ${r.errors.join('; ')}` : '';
	const named = r.named_killer ? ` named killer mismatch: ${r.named_killer}` : '';
	return `${r.name} [${r.form}, ${r.direction}] ${label} ${Math.round(r.ms / 1000)}s${killers ? ` by ${killers}` : ''}${errors}${named}`;
};

const main = async (): Promise<number> => {
	const args = parse_args(process.argv.slice(2));
	const faults = select_faults(args);
	if (faults.length === 0) {
		console.error('no fault selected');
		return 2;
	}
	const suffix = args.shard ? `_shard_${args.shard.index}_${args.shard.count}` : '';
	const copy_dir = join(args.dir, `repo${suffix}`);
	const tmp_dir = join(args.dir, `tmp${suffix}`);
	const lock_file = join(args.dir, `lock${suffix}`);
	const vitest_report = join(args.dir, `vitest${suffix}.json`);
	const out_file = join(args.dir, `report${suffix}.json`);

	mkdirSync(args.dir, { recursive: true });
	acquire_lock(lock_file);
	try {
		console.log(`copying the repo to ${copy_dir}`);
		refresh_copy(copy_dir);

		const sets = args.cross ? [IN_PROCESS, CROSS] : [IN_PROCESS];
		const baselines: Array<Baseline> = [];
		for (const set of sets) {
			const run = await run_suites(set, copy_dir, tmp_dir, vitest_report);
			console.log(
				`baseline (${set.label}): ${run.passed} passed, ${run.failed.length} failed, ` +
					`${run.file_errors.length} file errors, ${Math.round(run.ms / 1000)}s`
			);
			if (run.no_report || run.failed.length > 0 || run.file_errors.length > 0) {
				for (const f of run.failed) console.error(`  ${f.test}: ${f.message}`);
				for (const line of run.file_errors) console.error(`  ${line}`);
				console.error('the baseline is not green; refusing to plant faults');
				return 1;
			}
			baselines.push({ set, tests: run.passed });
		}

		const results: Array<FaultResult> = [];
		const start = performance.now();
		for (const [i, fault] of faults.entries()) {
			const result = await run_fault(fault, baselines, copy_dir, tmp_dir, vitest_report);
			results.push(result);
			console.log(`${i + 1}/${faults.length} ${format_result(result)}`);
			writeFileSync(
				out_file,
				JSON.stringify(
					{
						baselines: baselines.map((b) => ({ label: b.set.label, tests: b.tests })),
						suites: sets.flatMap((s) => s.args),
						results
					},
					null,
					'\t'
				)
			);
		}
		const total_s = Math.round((performance.now() - start) / 1000);

		const by_status = (status: FaultStatus, equivalent: boolean) =>
			results.filter((r) => r.status === status && (r.equivalent !== null) === equivalent);
		console.log(`\n${results.length} faults in ${total_s}s, report: ${out_file}`);
		console.log(`killed: ${by_status('killed', false).length}`);
		const survived = by_status('survived', false);
		console.log(`survived: ${survived.length}`);
		for (const r of survived) console.log(`  ${r.name} [${r.form}, ${r.direction}]`);
		const errored = results.filter((r) => r.status === 'error');
		if (errored.length > 0) {
			console.log(`error: ${errored.length}`);
			for (const r of errored) console.log(`  ${format_result(r)}`);
		}
		const mismatched = results.filter((r) => r.named_killer !== null);
		if (mismatched.length > 0) {
			console.log(`named killer mismatch: ${mismatched.length}`);
			for (const r of mismatched) console.log(`  ${r.name}: ${r.named_killer}`);
		}
		const equivalent_killed = by_status('killed', true);
		if (equivalent_killed.length > 0) {
			console.log(`equivalent but killed (the reasoning was wrong): ${equivalent_killed.length}`);
			for (const r of equivalent_killed) console.log(`  ${format_result(r)}`);
		}
		return 0;
	} finally {
		rmSync(lock_file, { force: true });
	}
};

process.exitCode = await main();
