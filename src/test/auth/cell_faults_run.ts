/**
 * `npm run test:faults` — plants each fault of the cell fault list
 * (`cell_faults.ts`) in a copy of the repo, runs the cell suites against it,
 * and records which test files kill it.
 *
 * On demand, not in CI: the answer changes when a cell rule changes or a test
 * retires, and a full pass runs the suites once per fault. The working tree
 * is never written. The copies live under the run directory (`--dir=<path>`,
 * else `FUZ_FAULTS_DIR`, else `~/.cache/fuz_app_cell_faults`) and are
 * refreshed from the working tree at the start of every run: `src/`, the
 * config files, and `node_modules` as a symlink. A copy drops the find-once
 * check (`cell_faults.test.ts`), which every planted fault fails. Each fault's
 * edits are applied to a copy and its files restored afterward, on error too.
 * A lockfile in the run directory refuses a second run on the same copies.
 *
 * A run first runs the suites with no fault planted and refuses to go on
 * unless they pass, since a fault is killed only by a test that passed
 * without it. A fault is `killed` when a test fails; `error` when a file
 * failed to load, the run gave no report, the suites ran a different number
 * of tests than the baseline did, or a failure says the database refused a
 * statement (`BROKEN_SQL`) — a fault that breaks loading, registration or
 * the SQL itself kills nothing a check names; `survived` otherwise.
 *
 * `--cross` also runs the cell selection of the single-backend spine suites
 * (`spine_suites.cross.test.ts` under `FUZ_TEST_SPINE_SUITES=cell`, which
 * `../cross_backend/spine_suite_selection.ts` derives from the suite registry)
 * under the `cross_backend_ts_node` project: a TS spine binary spawned from a
 * copy's own source, so it serves the planted fault. It reaches the cell
 * suites with no in-process leg (`CELL_FAULT_SUITES` names them). The other
 * spine suites reach cells only as setup (scope cells, mount probes, envelope
 * walks), which the cell suites also cover, so a kill there would change no
 * fault's status, only its killers.
 *
 * The in-process suites run in `--jobs=<n>` copies at once (default 1), each
 * taking the next fault off one queue: the `db` project runs its files one at
 * a time, so one copy leaves most cores idle. The cross pass listens on the
 * project's fixed ports, so it runs in one copy of its own, beside the
 * in-process copies, over every fault in turn, and can't run beside another
 * `cross_backend_ts_node` run. A fault's result waits for both its passes and
 * holds their failures together.
 *
 * Writes `<dir>/report.json` and prints a summary: each fault killed or
 * survived, and by which test files, with each failed test's first failure
 * line in the report. A fault with `killed_by` is flagged as a named killer
 * mismatch when it survives, when only other files kill it, or when its named
 * killers' pair-check failures (whose first line names each direction) go
 * only the other way from the fault's `direction`. The flag changes no status.
 *
 * Usage: `npm run test:faults -- [names...] [--form=mem|sql|wire|shared]
 * [--jobs=<n>] [--cross] [--dir=<path>]`.
 *
 * Each spawned vitest's `TMPDIR` is a directory beside its copy, emptied after
 * each run (vitest leaves a directory behind per run). Each copy runs under
 * `vite.config.lane.ts`, written beside its `vite.config.ts`, which sets
 * vite's `cacheDir` to a directory of the lane's own in the run directory:
 * the default, `node_modules/.vite`, resolves through the copy's symlink to
 * the working tree's, where lanes starting at once delete and rebuild each
 * other's dependency cache. Each run's output goes to `vitest_<name>.log` in
 * the run directory, and a run that gave no report names its last lines.
 * `GIT_DIR` points at the working tree's `.git`, which `vite.config.ts`
 * reads, with
 * `GIT_OPTIONAL_LOCKS=0` so that read takes no lock in it.
 *
 * @module
 */

import { spawn } from 'node:child_process';
import {
	closeSync,
	cpSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { availableParallelism, homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { SPINE_SUITES_ENV } from '../cross_backend/spine_suite_selection.ts';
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
 * What `--cross` runs: the cell selection of the spine suites (see the
 * module doc), over a TS spine on Node spawned from the copy.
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
	/** When the run wrote no report, the last lines of its log; `null` when it did. */
	readonly no_report: string | null;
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
	/** Load errors, a missing report, or a test count off the baseline's, each naming its pass. */
	readonly errors: ReadonlyArray<string>;
	/** How the run departs from the fault's `killed_by`, `null` when it doesn't (`named_killer_mismatch`). */
	readonly named_killer: string | null;
	/** The passes' run time, summed. */
	readonly ms: number;
	/** Each pass's run time, by its label. */
	readonly pass_ms: Record<string, number>;
}

interface RunArgs {
	readonly names: ReadonlyArray<string>;
	readonly form: CellFaultForm | null;
	readonly jobs: number;
	readonly cross: boolean;
	readonly dir: string;
}

const FORMS: ReadonlyArray<CellFaultForm> = ['mem', 'sql', 'wire', 'shared'];

const parse_args = (argv: ReadonlyArray<string>): RunArgs => {
	const names: Array<string> = [];
	let form: CellFaultForm | null = null;
	let jobs = 1;
	let cross = false;
	let dir = process.env.FUZ_FAULTS_DIR || join(homedir(), '.cache', 'fuz_app_cell_faults');
	for (const arg of argv) {
		if (arg.startsWith('--form=')) {
			const value = arg.slice('--form='.length);
			const known = FORMS.find((f) => f === value);
			if (!known) throw new Error(`--form must be one of ${FORMS.join(', ')}, got ${value}`);
			form = known;
		} else if (arg.startsWith('--jobs=')) {
			const value = arg.slice('--jobs='.length);
			if (!/^[1-9]\d*$/.test(value))
				throw new Error(`--jobs must be a positive integer, got ${value}`);
			jobs = Number(value);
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
	return { names, form, jobs, cross, dir };
};

const select_faults = (args: RunArgs): Array<CellFault> => {
	const known = new Set(CELL_FAULTS.map((f) => f.name));
	const unknown = args.names.filter((n) => !known.has(n));
	if (unknown.length > 0) throw new Error(`no fault named ${unknown.join(', ')}`);
	return CELL_FAULTS.filter(
		(f) =>
			(args.names.length === 0 || args.names.includes(f.name)) &&
			(!args.form || f.form === args.form)
	);
};

/**
 * Takes the run directory's lockfile, or throws when a live run holds it. A lockfile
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
	env: { FUZ_TEST_CROSS_BACKEND: '1', [SPINE_SUITES_ENV]: 'cell' }
};

/** A suite set run in a copy of its own, with that copy's scratch paths. */
interface Lane {
	/**
	 * Names the copy and its paths: `repo_<name>`, `tmp_<name>`,
	 * `vite_cache_<name>`, `vitest_<name>.json`, `vitest_<name>.log`.
	 */
	readonly name: string;
	readonly set: SuiteSet;
	readonly copy_dir: string;
	readonly tmp_dir: string;
	readonly report_file: string;
	/** Where the lane's vitest writes its output. */
	readonly log_file: string;
	/** The lane's vite `cacheDir`, so lanes never share one. */
	readonly vite_cache_dir: string;
	/** Vitest options beside the suite set's arguments. */
	readonly vitest_options: ReadonlyArray<string>;
}

/**
 * A lane under `dir`. Every lane's vitest keeps its module cache in the run
 * directory (`vitest_cache`), and its vite cache in one of its own
 * (`vite_cache_<name>`), since a copy's `node_modules` is the working tree's.
 */
const create_lane = (
	dir: string,
	name: string,
	set: SuiteSet,
	vitest_options: ReadonlyArray<string> = []
): Lane => ({
	name,
	set,
	copy_dir: join(dir, `repo_${name}`),
	tmp_dir: join(dir, `tmp_${name}`),
	report_file: join(dir, `vitest_${name}.json`),
	log_file: join(dir, `vitest_${name}.log`),
	vite_cache_dir: join(dir, `vite_cache_${name}`),
	vitest_options: [`--fsModuleCachePath=${join(dir, 'vitest_cache')}`, ...vitest_options]
});

/** The config a lane's vitest loads: the copy's own, with the lane's vite cache. */
const LANE_CONFIG = 'vite.config.lane.ts';

/** Writes the copy's `LANE_CONFIG`, pointing vite's `cacheDir` at the lane's own. */
const write_lane_config = (lane: Lane): void => {
	writeFileSync(
		join(lane.copy_dir, LANE_CONFIG),
		// resolves a function or async config before merging, so a change to
		// `vite.config.ts`'s export can't silently drop the projects
		`import { defineConfig, mergeConfig } from 'vite';\nimport config from './vite.config.ts';\n\n` +
			`export default defineConfig(async (env) =>\n\tmergeConfig(await (typeof config === 'function' ? config(env) : config), { cacheDir: ${JSON.stringify(lane.vite_cache_dir)} })\n);\n`
	);
};

/** How many of a log's last non-blank lines a missing report names. */
const LOG_TAIL_LINES = 8;

/** The last non-blank lines of `file`, joined, or a note that it is empty or unreadable. */
const read_log_tail = (file: string): string => {
	try {
		const lines = readFileSync(file, 'utf8')
			.split('\n')
			.filter((l) => l.trim() !== '');
		return lines.length > 0 ? lines.slice(-LOG_TAIL_LINES).join('\n') : `(empty log at ${file})`;
	} catch {
		return `(no log at ${file})`;
	}
};

const run_suites = async (lane: Lane): Promise<SuiteRun> => {
	const { set, copy_dir, tmp_dir, report_file, log_file, vitest_options } = lane;
	const start = performance.now();
	rmSync(report_file, { force: true });
	rmSync(tmp_dir, { recursive: true, force: true });
	mkdirSync(tmp_dir, { recursive: true });
	write_lane_config(lane);
	const log_fd = openSync(log_file, 'w');
	await new Promise<void>((resolve) => {
		const child = spawn(
			join(copy_dir, 'node_modules/.bin/vitest'),
			[
				'run',
				...set.args,
				`--config=${LANE_CONFIG}`,
				...vitest_options,
				'--reporter=json',
				`--outputFile=${report_file}`
			],
			{
				cwd: copy_dir,
				stdio: ['ignore', log_fd, log_fd],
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
	closeSync(log_fd);
	rmSync(tmp_dir, { recursive: true, force: true });
	const ms = Math.round(performance.now() - start);
	let report: VitestJsonReport;
	try {
		report = JSON.parse(readFileSync(report_file, 'utf8'));
	} catch {
		return {
			passed: 0,
			failed: [],
			file_errors: [],
			no_report: read_log_tail(log_file),
			ms
		};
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
	return { passed, failed, file_errors, no_report: null, ms };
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

/**
 * Runs a lane with no fault planted, and returns how many tests ran, or the
 * reasons it isn't green: a failure, a load error, or no report.
 */
const run_baseline = async (lane: Lane): Promise<{ tests: number; problems: Array<string> }> => {
	const run = await run_suites(lane);
	console.log(
		`baseline (${lane.set.label}, ${lane.name}): ${run.passed} passed, ${run.failed.length} failed, ` +
			`${run.file_errors.length} file errors, ${Math.round(run.ms / 1000)}s`
	);
	const problems: Array<string> = [
		...(run.no_report !== null ? [`no report; the log ends:\n${run.no_report}`] : []),
		...run.failed.map((f) => `${f.test}: ${f.message}`),
		...run.file_errors
	];
	return { tests: run.passed, problems };
};

/** One lane's run of a fault: its failures and errors. */
interface FaultPass {
	readonly label: string;
	readonly failed: ReadonlyArray<FailedTest>;
	readonly errors: ReadonlyArray<string>;
	readonly ms: number;
}

/** Applies `fault` to the lane's copy, runs its suites, and restores every file it touched. */
const run_fault_pass = async (
	fault: CellFault,
	lane: Lane,
	baseline_tests: number
): Promise<FaultPass> => {
	const originals: Map<string, string> = new Map();
	const failed: Array<FailedTest> = [];
	const errors: Array<string> = [];
	let ms = 0;
	try {
		const texts: Map<string, string> = new Map();
		for (const edit of fault.edits) {
			const path = join(lane.copy_dir, 'src/lib', edit.file);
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
		const run = await run_suites(lane);
		ms = run.ms;
		failed.push(...run.failed);
		errors.push(...run.file_errors);
		if (run.no_report !== null) {
			errors.push(`${lane.set.label}: no report; the log ends:\n${run.no_report}`);
		} else if (run.passed + run.failed.length !== baseline_tests) {
			errors.push(
				`${lane.set.label}: ${run.passed + run.failed.length} tests ran, the baseline ran ${baseline_tests}`
			);
		}
	} catch (error) {
		errors.push(`${lane.set.label}: ${String(error)}`);
	} finally {
		for (const [path, text] of originals) writeFileSync(path, text);
	}
	return { label: lane.set.label, failed, errors, ms };
};

/** A fault's result from its passes, in-process first. */
const to_fault_result = (fault: CellFault, passes: ReadonlyArray<FaultPass>): FaultResult => {
	const failed = passes.flatMap((p) => p.failed);
	const errors = passes.flatMap((p) => p.errors);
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
		ms: passes.reduce((sum, p) => sum + p.ms, 0),
		pass_ms: Object.fromEntries(passes.map((p) => [p.label, p.ms]))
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

/**
 * Waits for every promise to settle, so no lane's vitest (or the spine it
 * spawned) outlives the run, then rethrows the first rejection.
 */
const settle_all = async <T>(promises: ReadonlyArray<Promise<T>>): Promise<Array<T>> => {
	const settled = await Promise.allSettled(promises);
	const values: Array<T> = [];
	for (const s of settled) {
		if (s.status === 'rejected') throw s.reason;
		values.push(s.value);
	}
	return values;
};

const main = async (): Promise<number> => {
	const args = parse_args(process.argv.slice(2));
	const faults = select_faults(args);
	if (faults.length === 0) {
		console.error('no fault selected');
		return 2;
	}
	const lock_file = join(args.dir, 'lock');
	const out_file = join(args.dir, 'report.json');
	const jobs = Math.min(args.jobs, faults.length);
	// the cores shared out among the in-process copies and the cross pass
	const max_workers = Math.max(
		1,
		Math.floor(availableParallelism() / (jobs + (args.cross ? 1 : 0)))
	);
	const in_process_lanes = Array.from({ length: jobs }, (_, i) =>
		create_lane(args.dir, String(i), IN_PROCESS, [`--maxWorkers=${max_workers}`])
	);
	const cross_lane = args.cross ? create_lane(args.dir, 'cross', CROSS) : null;
	const lanes = cross_lane ? [...in_process_lanes, cross_lane] : in_process_lanes;

	mkdirSync(args.dir, { recursive: true });
	acquire_lock(lock_file);
	try {
		for (const lane of lanes) {
			console.log(`copying the repo to ${lane.copy_dir}`);
			refresh_copy(lane.copy_dir);
		}

		const baselines = await settle_all(lanes.map(run_baseline));
		const not_green = baselines.flatMap((b, i) => b.problems.map((p) => `${lanes[i]!.name}: ${p}`));
		const in_process_tests = new Set(
			baselines.slice(0, in_process_lanes.length).map((b) => b.tests)
		);
		if (in_process_tests.size > 1) {
			not_green.push(
				`the in-process copies ran different test counts: ${[...in_process_tests].join(', ')}`
			);
		}
		if (not_green.length > 0) {
			for (const line of not_green) console.error(`  ${line}`);
			console.error('the baseline is not green; refusing to plant faults');
			return 1;
		}
		const in_process_baseline = baselines[0]!.tests;
		const cross_baseline = cross_lane ? baselines.at(-1)!.tests : null;

		// each fault's passes, in-process first; a fault is done when it has all of them
		const passes: Array<{ in_process?: FaultPass; cross?: FaultPass }> = faults.map(() => ({}));
		const results: Array<FaultResult | undefined> = faults.map(() => undefined);
		let done = 0;
		const write_report = (): void => {
			writeFileSync(
				out_file,
				JSON.stringify(
					{
						baselines: [
							{ label: IN_PROCESS.label, tests: in_process_baseline },
							...(cross_baseline === null ? [] : [{ label: CROSS.label, tests: cross_baseline }])
						],
						suites: [IN_PROCESS, ...(cross_lane ? [CROSS] : [])].map((set) => ({
							label: set.label,
							args: set.args,
							env: set.env
						})),
						results: results.filter((r) => r !== undefined)
					},
					null,
					'\t'
				)
			);
		};
		const settle = (i: number): void => {
			const fault = faults[i]!;
			const { in_process, cross } = passes[i]!;
			if (!in_process || (cross_lane && !cross)) return;
			const result = to_fault_result(fault, cross ? [in_process, cross] : [in_process]);
			results[i] = result;
			done++;
			console.log(`${done}/${faults.length} ${format_result(result)}`);
			write_report();
		};

		const start = performance.now();
		// a lane that throws stops every lane taking a new fault, and the run
		// waits for the vitests still running before it rethrows
		let stopping = false;
		const until_stopped = async (lane_run: () => Promise<void>): Promise<void> => {
			try {
				await lane_run();
			} catch (error) {
				stopping = true;
				throw error;
			}
		};
		let next = 0;
		const run_in_process_lane = async (lane: Lane): Promise<void> => {
			while (!stopping && next < faults.length) {
				const i = next++;
				passes[i]!.in_process = await run_fault_pass(faults[i]!, lane, in_process_baseline);
				settle(i);
			}
		};
		const run_cross_lane = async (lane: Lane, tests: number): Promise<void> => {
			for (const [i, fault] of faults.entries()) {
				if (stopping) return;
				passes[i]!.cross = await run_fault_pass(fault, lane, tests);
				settle(i);
			}
		};
		await settle_all([
			...in_process_lanes.map((lane) => until_stopped(() => run_in_process_lane(lane))),
			...(cross_lane && cross_baseline !== null
				? [until_stopped(() => run_cross_lane(cross_lane, cross_baseline))]
				: [])
		]);
		const results_done = results.filter((r) => r !== undefined);
		const total_s = Math.round((performance.now() - start) / 1000);

		const by_status = (status: FaultStatus, equivalent: boolean) =>
			results_done.filter((r) => r.status === status && (r.equivalent !== null) === equivalent);
		console.log(`\n${results_done.length} faults in ${total_s}s, report: ${out_file}`);
		console.log(`killed: ${by_status('killed', false).length}`);
		const survived = by_status('survived', false);
		console.log(`survived: ${survived.length}`);
		for (const r of survived) console.log(`  ${r.name} [${r.form}, ${r.direction}]`);
		const errored = results_done.filter((r) => r.status === 'error');
		if (errored.length > 0) {
			console.log(`error: ${errored.length}`);
			for (const r of errored) console.log(`  ${format_result(r)}`);
		}
		const mismatched = results_done.filter((r) => r.named_killer !== null);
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
