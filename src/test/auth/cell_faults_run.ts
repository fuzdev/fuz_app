/**
 * `npm run test:faults` — plants each fault of the cell fault list
 * (`cell_faults.ts`) in a copy of the repo, runs the cell suites against it,
 * and records which tests kill it.
 *
 * A full pass is on demand, not in CI: the answer changes when a cell rule
 * changes or a test retires, and it runs the suites once per fault. CI replays
 * the recorded killers (`--replay`, below). The working tree is never written
 * but for the outcome file `--write` records. The copies live under the run
 * directory (`--dir=<path>`, else `FUZ_FAULTS_DIR`, else
 * `~/.cache/fuz_app_cell_faults`) and are refreshed from the working tree at the start of every run: `src/`, the
 * config files, and `node_modules` as a symlink. A copy drops the find-once
 * check (`cell_faults.test.ts`), which every planted fault fails. Each fault's
 * edits are applied to a copy and its files restored afterward, on error too.
 * A lockfile in the run directory refuses a second run on the same copies.
 *
 * A run first runs the suites with no fault planted and refuses to go on
 * unless they pass and ran a test, since a fault is killed only by a test that
 * passed without it; its skips are printed by file. A fault is `killed` when a
 * test fails; `error` when a file failed to load, the run gave no report, the
 * suites ran a different number of tests than the baseline did, a failure
 * says the database refused a statement (`BROKEN_SQL`), or a failure is the
 * planted edit throwing in JS (`BROKEN_JS`) — a fault that breaks loading,
 * registration, the SQL or the code itself kills nothing a check names;
 * `survived` otherwise.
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
 * line in the report. A fault with `killed_by` is a named killer mismatch when
 * it survives, when only other files kill it, or when its named killers'
 * pair-check failures (whose first line names each direction) go only the
 * other way from the fault's `direction`.
 *
 * Each fault's killer tests, per pass, are diffed against the committed
 * outcome (`CELL_FAULTS_OUTCOME_URL`, the cross pass only under `--cross`),
 * and a baseline running fewer tests of a file than recorded there refuses
 * the run, unless every such file is named: `--retiring=<file,...>` for a
 * file gone from the tree, `--shrinking=<file,...>` for one still in it that
 * runs fewer tests (a test removed or renamed), which prints the recorded
 * killer tests of the file the baseline no longer ran (`cell_faults_floor.ts`).
 * The departures show what each fault's kills moved to.
 * `--write` (with `--cross`) records the run's outcome in it instead: the
 * faults run, over their entries, and the faults no longer listed dropped, so
 * a filtered run can record a renamed fault. The run exits `1` on a
 * non-equivalent survivor, an error, a named killer mismatch, an equivalent
 * fault killed, or (without `--write`) a departure from the outcome; `0` when
 * none.
 *
 * `--replay` runs only each fault's cheapest recorded killer file
 * (`cell_faults_replay.ts`), so it takes a small part of a full pass's time.
 * A fault counts as killed only when a test recorded as its killer fails.
 * It writes no outcome and no report, leaves the cross pass and the equivalent
 * faults out, and exits `1` on a fault its recorded killer no longer kills, an
 * error, or a named killer mismatch. The `cell-faults` workflow runs it.
 *
 * Usage: `npm run test:faults -- [names...] [--form=sql|wire|shared]
 * [--jobs=<n>] [--cross] [--write] [--retiring=<file,...>] [--shrinking=<file,...>]
 * [--dir=<path>]`, or `[names...] [--form=...] [--jobs=<n>] [--dir=<path>] --replay`.
 *
 * Each spawned vitest runs without the variables that add or pick a
 * database driver leg (`DRIVER_ENV`: `FUZ_TEST_POSTGRES_URL`,
 * `PGLET_SERVER_BIN`, `FUZ_TEST_DB_DEFAULT`), since each leg's tests would
 * be killers of their own: the outcome is one driver matrix, pglite and
 * pglet-wasm, whatever the shell sets. PGlite is PostgreSQL's own engine, so an
 * equivalence is held to its semantics (how `NULL` compares), though not to
 * what more than one connection would show.
 *
 * Each spawned vitest's `TMPDIR` is a directory beside its copy, emptied after
 * each run (vitest leaves a directory behind per run). Each copy runs under
 * `vite.config.lane.ts`, written beside its `vite.config.ts`, which leaves out
 * the plugins that only slow a run's start (`DROPPED_PLUGINS`) and sets
 * vite's `cacheDir` to a directory of the lane's own in the run directory:
 * the default, `node_modules/.vite`, resolves through the copy's symlink to
 * the working tree's, where lanes starting at once delete and rebuild each
 * other's dependency cache. Each run's output goes to `vitest_<name>.log` in
 * the run directory, and a run that gave no report, or ran no test, names its
 * last lines.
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
import {
	CELL_FAULT_CROSS_PROJECT,
	CELL_FAULT_CROSS_SUITES,
	CELL_FAULT_SUITES,
	CELL_FAULTS,
	CELL_FAULTS_OUTCOME_URL,
	type CellFault,
	type CellFaultForm,
	type CellFaultOutcome,
	type CellFaultOutcomeEntry
} from './cell_faults.ts';
import { check_baseline_floor, shrunk_files } from './cell_faults_floor.ts';
import { plan_replay } from './cell_faults_replay.ts';

/**
 * What the run copies from the working tree, besides `node_modules`: `docs`
 * for the cell verb table's test, which reads `docs/security.md`.
 */
const COPIED_ENTRIES = ['src', 'docs', 'static', 'package.json', 'tsconfig.json', 'vite.config.ts'];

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

/**
 * A failure message saying the planted edit threw in JS — a renamed helper, a
 * read of `undefined` — rather than answering wrong: it kills nothing a check
 * names. The first line of a failure, as vitest prints a thrown error, read
 * as the edit's only when the throw's first frame is in an edited file: a
 * test reading a field of an answer the fault took away throws too, and that
 * is a kill.
 */
const BROKEN_JS =
	/^(?:TypeError|ReferenceError|SyntaxError): |\bis not a function\b|\bis not defined\b|Cannot read properties of (?:undefined|null)/;

/** A vitest run that takes longer is stopped and counted as an error. */
const VITEST_TIMEOUT_MS = 20 * 60_000;

const REPO_DIR = fileURLToPath(new URL('../../..', import.meta.url));

/** The working tree's `src/test/`, where `--retiring` and `--shrinking` look for a named file. */
const TEST_DIR_URL = new URL('../', import.meta.url);

interface FailedTest {
	/** `<file> > <full name>`, the file relative to `src/test/`. */
	readonly test: string;
	readonly file: string;
	/** The first line of the first failure message. */
	readonly message: string;
	/**
	 * The file under `src/lib/` of the failure's first stack frame in the copy's
	 * `src/`, `null` when that frame is a test's or there is none.
	 */
	readonly thrown_in: string | null;
}

interface SuiteRun {
	readonly passed: number;
	/** The tests passed, each `<file> > <full name>`. */
	readonly passed_tests: ReadonlyArray<string>;
	/** Tests passed, by file relative to `src/test/`. */
	readonly passed_by_file: Readonly<Record<string, number>>;
	/** Tests skipped, todo or pending, by file relative to `src/test/`. */
	readonly skipped: Readonly<Record<string, number>>;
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
	/** The killer tests of each pass, sorted, as the outcome file records them. */
	readonly outcome: CellFaultOutcomeEntry;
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
	/** Record this run's outcome in `CELL_FAULTS_OUTCOME_URL` (needs `--cross`). */
	readonly write: boolean;
	/**
	 * The test files being retired (relative to `src/test/`): their lost tests
	 * are printed, not refused, so long as each is gone from the tree and every
	 * file the baselines lost tests of is named.
	 */
	readonly retiring: ReadonlyArray<string>;
	/**
	 * The test files still in the tree that run fewer tests than recorded
	 * (relative to `src/test/`): accepted by name, with the recorded killer
	 * tests they no longer run printed.
	 */
	readonly shrinking: ReadonlyArray<string>;
	/** Run each fault's cheapest recorded killer file alone. */
	readonly replay: boolean;
}

const FORMS: ReadonlyArray<CellFaultForm> = ['sql', 'wire', 'shared'];

const parse_args = (argv: ReadonlyArray<string>): RunArgs => {
	const names: Array<string> = [];
	let form: CellFaultForm | null = null;
	let jobs = 1;
	let cross = false;
	let write = false;
	let replay = false;
	let retiring: Array<string> = [];
	let shrinking: Array<string> = [];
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
		} else if (arg === '--write') {
			write = true;
		} else if (arg === '--replay') {
			replay = true;
		} else if (arg.startsWith('--retiring=')) {
			retiring = arg
				.slice('--retiring='.length)
				.split(',')
				.filter((f) => f !== '');
			if (retiring.length === 0) throw new Error('--retiring names the retired test files');
		} else if (arg.startsWith('--shrinking=')) {
			shrinking = arg
				.slice('--shrinking='.length)
				.split(',')
				.filter((f) => f !== '');
			if (shrinking.length === 0) throw new Error('--shrinking names the shrinking test files');
		} else if (arg.startsWith('--dir=')) {
			dir = arg.slice('--dir='.length);
		} else if (arg.startsWith('--')) {
			throw new Error(`unknown option ${arg}`);
		} else {
			names.push(arg);
		}
	}
	if (write && !cross) throw new Error('--write records both passes, so it needs --cross');
	if (replay && (cross || write || retiring.length > 0 || shrinking.length > 0)) {
		throw new Error('--replay takes only names, --form, --jobs and --dir');
	}
	return { names, form, jobs, cross, dir, write, retiring, shrinking, replay };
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

/**
 * The variables that add a database driver leg to the `db` project (or pick
 * its default), each a leg whose tests would be killers of their own: the
 * outcome records killer tests, so every run spawns its suites without them
 * and records one driver matrix whatever the shell sets.
 */
const DRIVER_ENV: ReadonlyArray<string> = [
	'FUZ_TEST_POSTGRES_URL',
	'PGLET_SERVER_BIN',
	'FUZ_TEST_DB_DEFAULT'
];

const without_driver_env = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
	Object.fromEntries(Object.entries(env).filter(([k]) => !DRIVER_ENV.includes(k)));

interface SuiteSet {
	readonly label: string;
	/** The vitest arguments naming the suites. */
	readonly args: ReadonlyArray<string>;
	readonly env: Record<string, string>;
}

const IN_PROCESS: SuiteSet = { label: 'in-process', args: CELL_FAULT_SUITES, env: {} };

const CROSS: SuiteSet = {
	label: 'cross',
	args: ['--project', CELL_FAULT_CROSS_PROJECT, ...CELL_FAULT_CROSS_SUITES],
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

/** The config a lane's vitest loads: the copy's own, changed as `write_lane_config` says. */
const LANE_CONFIG = 'vite.config.lane.ts';

/**
 * The plugins a lane leaves out, by the start of their names: each reads the
 * whole package as vitest starts, most of a one-file run's time, for a check
 * and for styles no cell suite touches.
 */
const DROPPED_PLUGINS: ReadonlyArray<string> = [
	'vite-plugin-svelte-docinfo',
	'vite-plugin-fuz-css'
];

/**
 * Writes the copy's `LANE_CONFIG`: the copy's `vite.config.ts` with vite's
 * `cacheDir` at the lane's own and without `DROPPED_PLUGINS`. It throws when
 * one isn't there to drop, since a renamed plugin would only make runs slow.
 */
const write_lane_config = (lane: Lane): void => {
	writeFileSync(
		join(lane.copy_dir, LANE_CONFIG),
		// resolves a function or async config before merging, so a change to
		// `vite.config.ts`'s export can't silently drop the projects
		`import { defineConfig, mergeConfig } from 'vite';
import config from './vite.config.ts';

const flatten = async (value) => {
	const plugin = await value;
	return Array.isArray(plugin) ? (await Promise.all(plugin.map(flatten))).flat() : [plugin];
};

export default defineConfig(async (env) => {
	const base = await (typeof config === 'function' ? config(env) : config);
	let plugins = await flatten(base.plugins ?? []);
	for (const dropped of ${JSON.stringify(DROPPED_PLUGINS)}) {
		const kept = plugins.filter((p) => !p?.name?.startsWith(dropped));
		if (kept.length === plugins.length) throw new Error('no plugin to drop named ' + dropped);
		plugins = kept;
	}
	return mergeConfig({ ...base, plugins }, { cacheDir: ${JSON.stringify(lane.vite_cache_dir)} });
});
`
	);
};

/** How many of a log's last non-blank lines a missing report, or a run of no test, names. */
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
					...without_driver_env(process.env),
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
			passed_tests: [],
			passed_by_file: {},
			skipped: {},
			failed: [],
			file_errors: [],
			no_report: read_log_tail(log_file),
			ms
		};
	}
	let passed = 0;
	const passed_tests: Array<string> = [];
	const passed_by_file: Record<string, number> = {};
	const skipped: Record<string, number> = {};
	const failed: Array<FailedTest> = [];
	const file_errors: Array<string> = [];
	for (const file of report.testResults) {
		const rel = to_test_relative(file.name);
		let file_failed = false;
		for (const a of file.assertionResults) {
			if (a.status === 'passed') {
				passed++;
				passed_tests.push(`${rel} > ${a.fullName}`);
				passed_by_file[rel] = (passed_by_file[rel] ?? 0) + 1;
			} else if (a.status !== 'failed') skipped[rel] = (skipped[rel] ?? 0) + 1;
			if (a.status === 'failed') {
				const failure = a.failureMessages?.[0] ?? '';
				const message = failure.split('\n')[0] ?? '';
				failed.push({
					test: `${rel} > ${a.fullName}`,
					file: rel,
					message,
					thrown_in: to_thrown_in(failure)
				});
				file_failed = true;
			}
		}
		if (file.status === 'failed' && !file_failed) {
			file_errors.push(`${rel}: ${(file.message ?? '').split('\n')[0]}`);
		}
	}
	return {
		passed,
		passed_tests,
		passed_by_file,
		skipped,
		failed,
		file_errors,
		no_report: null,
		ms
	};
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

/** The first stack frame under a copy's `src/`: `lib` or `test`, and the path below it. */
const FIRST_SRC_FRAME = /\/src\/(lib|test)\/([^\s:()]+):\d+/;

/** `thrown_in` of a failure message (`FailedTest`). */
const to_thrown_in = (failure: string): string | null => {
	const frame = FIRST_SRC_FRAME.exec(failure);
	return frame?.[1] === 'lib' ? frame[2]! : null;
};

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
 * Runs a lane with no fault planted, and returns how many tests ran, in all
 * and by file, or the reasons it isn't green: a failure, a load error, no
 * report, or no test run. Its skips are printed by file, since a skipped
 * killer kills nothing.
 */
const run_baseline = async (
	lane: Lane
): Promise<{
	tests: number;
	by_file: Readonly<Record<string, number>>;
	ran: ReadonlySet<string>;
	problems: Array<string>;
}> => {
	const run = await run_suites(lane);
	const skipped = Object.entries(run.skipped);
	const skipped_count = skipped.reduce((sum, [, n]) => sum + n, 0);
	console.log(
		`baseline (${lane.set.label}, ${lane.name}): ${run.passed} passed, ${run.failed.length} failed, ` +
			`${skipped_count} skipped, ${run.file_errors.length} file errors, ${Math.round(run.ms / 1000)}s`
	);
	for (const [file, n] of skipped) console.log(`  skipped ${n} in ${file}`);
	const problems: Array<string> = [
		...(run.no_report !== null ? [`no report; the log ends:\n${run.no_report}`] : []),
		...(run.no_report === null && run.passed === 0 ? ['no test passed'] : []),
		...run.failed.map((f) => `${f.test}: ${f.message}`),
		...run.file_errors
	];
	return {
		tests: run.passed,
		by_file: run.passed_by_file,
		ran: new Set(run.passed_tests),
		problems
	};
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
		} else {
			const ran = run.passed + run.failed.length;
			if (ran !== baseline_tests) {
				errors.push(
					`${lane.set.label}: ${ran} tests ran, the baseline ran ${baseline_tests}` +
						(ran === 0 ? `; the log ends:\n${read_log_tail(lane.log_file)}` : '')
				);
			}
		}
	} catch (error) {
		errors.push(`${lane.set.label}: ${String(error)}`);
	} finally {
		for (const [path, text] of originals) writeFileSync(path, text);
	}
	return { label: lane.set.label, failed, errors, ms };
};

/** A pass's killer tests (`<file> > <full name>`), sorted; none for a pass that didn't run. */
const killer_tests = (pass: FaultPass | undefined): Array<string> =>
	[...new Set((pass?.failed ?? []).map((f) => f.test))].sort();

/** A fault's result from its passes, in-process first. */
const to_fault_result = (fault: CellFault, passes: ReadonlyArray<FaultPass>): FaultResult => {
	const failed = passes.flatMap((p) => p.failed);
	const errors = passes.flatMap((p) => p.errors);
	const broken = failed.find((f) => BROKEN_SQL.test(f.message));
	if (broken) errors.push(`the edit broke a statement: ${broken.test}: ${broken.message}`);
	const edited = new Set(fault.edits.map((e) => e.file));
	const threw = failed.find(
		(f) => BROKEN_JS.test(f.message) && f.thrown_in !== null && edited.has(f.thrown_in)
	);
	if (threw) errors.push(`the edit threw: ${threw.test}: ${threw.message}`);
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
		outcome: {
			in_process: killer_tests(passes[0]),
			cross: killer_tests(passes[1])
		},
		failed,
		errors,
		named_killer,
		ms: passes.reduce((sum, p) => sum + p.ms, 0),
		pass_ms: Object.fromEntries(passes.map((p) => [p.label, p.ms]))
	};
};

/**
 * The first line of a pair check's failure (`assert_no_pair_failures` in
 * `../cell_pairs.ts`): `<n> of <m> cases depart from the model (<form> <check>
 * <direction> <count>; …); the smallest:`. A change to that line changes this.
 */
const PAIR_SUMMARY = /depart from the model \((.*)\); the smallest/;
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
 * fits. The direction is the form's answer against the model's.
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

/** The recorded outcome, or `null` when none is committed yet. */
const read_outcome = (): CellFaultOutcome | null =>
	existsSync(CELL_FAULTS_OUTCOME_URL)
		? (JSON.parse(readFileSync(CELL_FAULTS_OUTCOME_URL, 'utf8')) as CellFaultOutcome)
		: null;

/** What `actual` lost and gained against `recorded`, by test, or `null` when they match. */
const diff_killers = (
	label: string,
	recorded: ReadonlyArray<string>,
	actual_killers: ReadonlyArray<string>
): string | null => {
	const lost = recorded.filter((f) => !actual_killers.includes(f));
	const gained = actual_killers.filter((f) => !recorded.includes(f));
	if (lost.length === 0 && gained.length === 0) return null;
	const parts = [
		...(lost.length > 0 ? [`lost ${lost.join(', ')}`] : []),
		...(gained.length > 0 ? [`gained ${gained.join(', ')}`] : [])
	];
	return `${label} killers ${parts.join('; ')}`;
};

/**
 * How a result departs from the recorded outcome, or `null` when it matches:
 * its killer tests per pass, the cross pass only when it ran.
 */
const outcome_departure = (
	r: FaultResult,
	recorded: CellFaultOutcome | null,
	cross: boolean
): string | null => {
	const entry = recorded?.faults[r.name];
	if (!entry) return 'not in the outcome file';
	const departures = [
		diff_killers('in-process', entry.in_process, r.outcome.in_process),
		...(cross ? [diff_killers('cross', entry.cross, r.outcome.cross)] : [])
	].filter((d) => d !== null);
	return departures.length > 0 ? departures.join('; ') : null;
};

/**
 * The outcome file with `results` recorded over `recorded`, in the list's
 * order; a fault no longer listed is dropped.
 */
const merge_outcome = (
	recorded: CellFaultOutcome | null,
	baselines: CellFaultOutcome['baselines'],
	results: ReadonlyArray<FaultResult>
): CellFaultOutcome => {
	const merged: Record<string, CellFaultOutcomeEntry> = { ...recorded?.faults };
	for (const r of results) merged[r.name] = r.outcome;
	const listed = CELL_FAULTS.map((f) => f.name);
	const faults: Record<string, CellFaultOutcomeEntry> = {};
	for (const name of listed) {
		const entry = merged[name];
		if (entry) faults[name] = entry;
	}
	return { baselines, faults };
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

/** Runs each fault's cheapest recorded killer file against it (`--replay`). */
const run_replay = async (args: RunArgs, faults: ReadonlyArray<CellFault>): Promise<number> => {
	const recorded = read_outcome();
	if (!recorded) {
		console.error(`no outcome file at ${fileURLToPath(CELL_FAULTS_OUTCOME_URL)} to replay`);
		return 2;
	}
	const { replays, equivalent, unrecorded } = plan_replay(faults, recorded);
	if (unrecorded.length > 0) {
		console.error(`no in-process killer recorded for ${unrecorded.join(', ')}`);
		return 2;
	}
	if (replays.length === 0) {
		console.error('every fault selected is equivalent, so there is no killer to replay');
		return 2;
	}
	if (equivalent.length > 0) {
		console.log(`left out, equivalent: ${equivalent.join(', ')}`);
	}
	const files = [...new Set(replays.map((r) => r.file))].sort();
	const to_set = (of: ReadonlyArray<string>): SuiteSet => ({
		...IN_PROCESS,
		args: of.map((file) => `src/test/${file}`)
	});
	const jobs = Math.min(args.jobs, replays.length);
	const max_workers = Math.max(1, Math.floor(availableParallelism() / jobs));
	const lanes = Array.from({ length: jobs }, (_, i) =>
		create_lane(args.dir, String(i), to_set(files), [`--maxWorkers=${max_workers}`])
	);
	const start = performance.now();
	for (const lane of lanes) refresh_copy(lane.copy_dir);

	// one copy's baseline speaks for all: they hold the same files
	const baseline = await run_baseline(lanes[0]!);
	const recorded_of_files = Object.fromEntries(
		files.map((file) => [file, recorded.baselines.in_process[file] ?? 0])
	);
	const not_green = [
		...baseline.problems,
		...shrunk_files('in_process', IN_PROCESS.label, recorded_of_files, baseline.by_file).map(
			(s) => s.line
		)
	];
	if (not_green.length > 0) {
		for (const line of not_green) console.error(`  ${line}`);
		console.error('the baseline is not green; refusing to plant faults');
		return 1;
	}

	const problems: Array<string> = [];
	let next = 0;
	let done = 0;
	const run_lane = async (lane: Lane): Promise<void> => {
		while (next < replays.length) {
			const { fault, file, killers } = replays[next++]!;
			const pass = await run_fault_pass(
				fault,
				{ ...lane, set: to_set([file]) },
				baseline.by_file[file]!
			);
			const result = to_fault_result(fault, [pass]);
			console.log(`${++done}/${replays.length} ${format_result(result)}`);
			if (result.status === 'error' || result.named_killer !== null) {
				problems.push(format_result(result));
			} else if (!result.failed.some((f) => killers.has(f.test))) {
				problems.push(`${fault.name}: ${file} no longer kills it by a recorded test`);
			}
		}
	};
	await settle_all(lanes.map(run_lane));
	console.log(
		`\nreplayed ${replays.length} faults in ${Math.round((performance.now() - start) / 1000)}s`
	);
	if (problems.length === 0) return 0;
	for (const line of problems) console.error(`  ${line}`);
	console.error('see what kills each now: npm run test:faults -- <names>');
	return 1;
};

const main = async (): Promise<number> => {
	const args = parse_args(process.argv.slice(2));
	const faults = select_faults(args);
	if (faults.length === 0) {
		console.error('no fault selected');
		return 2;
	}
	if (args.replay) {
		const lock = join(args.dir, 'lock');
		mkdirSync(args.dir, { recursive: true });
		acquire_lock(lock);
		try {
			return await run_replay(args, faults);
		} finally {
			rmSync(lock, { force: true });
		}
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
		const in_process_baseline = baselines[0]!.tests;
		const cross_baseline = cross_lane ? baselines.at(-1)!.tests : null;
		const recorded = read_outcome();
		if (recorded) {
			// a floor: a selection that shrank kills fewer faults, unnoticed
			const shrank = [
				...shrunk_files(
					'in_process',
					IN_PROCESS.label,
					recorded.baselines.in_process,
					baselines[0]!.by_file
				),
				...(cross_lane
					? shrunk_files('cross', CROSS.label, recorded.baselines.cross, baselines.at(-1)!.by_file)
					: [])
			];
			const floor = check_baseline_floor(shrank, {
				retiring: args.retiring,
				shrinking: args.shrinking,
				in_tree: (file) => existsSync(new URL(file, TEST_DIR_URL)),
				recorded,
				ran: {
					in_process: baselines[0]!.ran,
					cross: cross_lane ? baselines.at(-1)!.ran : new Set()
				}
			});
			for (const line of floor.printed) console.log(line);
			not_green.push(...floor.refused);
		} else if (!args.write) {
			console.log(
				`no outcome file at ${fileURLToPath(CELL_FAULTS_OUTCOME_URL)}; record one with --write`
			);
		}
		if (not_green.length > 0) {
			for (const line of not_green) console.error(`  ${line}`);
			console.error('the baseline is not green; refusing to plant faults');
			return 1;
		}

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
			while (next < faults.length) {
				if (stopping) return;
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
		const departed = results_done
			.filter((r) => r.status !== 'error')
			.map((r) => ({ name: r.name, departure: outcome_departure(r, recorded, args.cross) }))
			.filter((d) => d.departure !== null);
		if (departed.length > 0) {
			console.log(
				`${args.write ? 'recorded, departing' : 'departing'} from the outcome file: ${departed.length}`
			);
			for (const d of departed) console.log(`  ${d.name}: ${d.departure}`);
		}
		if (args.write) {
			const outcome = merge_outcome(
				recorded,
				{ in_process: baselines[0]!.by_file, cross: cross_lane ? baselines.at(-1)!.by_file : {} },
				results_done.filter((r) => r.status !== 'error')
			);
			writeFileSync(CELL_FAULTS_OUTCOME_URL, JSON.stringify(outcome, null, '\t') + '\n');
			console.log(`wrote ${fileURLToPath(CELL_FAULTS_OUTCOME_URL)}`);
		}
		// every finding fails the run, a departure only when it isn't being recorded
		const failing =
			survived.length +
			errored.length +
			mismatched.length +
			equivalent_killed.length +
			(args.write ? 0 : departed.length);
		return failing > 0 ? 1 : 0;
	} finally {
		rmSync(lock_file, { force: true });
	}
};

process.exitCode = await main();
