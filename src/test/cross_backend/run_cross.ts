/**
 * `npm run test:cross` — every `cross_backend_*` project at once, and the
 * `db` project on Postgres, behind one summary.
 *
 * vitest runs the projects of one invocation one after another (see the
 * comment in `vite.config.ts`), so this runs each project in a `vitest`
 * invocation of its own, all concurrently — which the projects' disjoint
 * ports, databases and temp directories allow (`cross_backend_projects.ts`) —
 * or at most `--jobs=<n>` at a time, where memory is short. A committed `.only`
 * fails its step (`--allowOnly=false`).
 * The Rust stub is rebuilt once first (`rebuild_rust_spine_stub`, skipped by
 * `FUZ_TESTING_NO_REBUILD=1` as usual), and so is the `pglet_server` its
 * projects' databases run on (`prepare_pglet_server_binary`); every
 * invocation is handed `FUZ_TESTING_NO_REBUILD=1` and both binary paths, so
 * no two builds race on Cargo's lock.
 *
 * `FUZ_TEST_POSTGRES_URL` decides the engine. Unset, every Rust-backed
 * project runs on `pglet_server`s, and the PostgreSQL-only projects
 * (`POSTGRES_ONLY_PROJECTS`) are reported "not run (postgres-only)", as the
 * Rust spine's ignored tests are. Set, every project's databases are
 * PostgreSQL databases of their own on that server, and beside the projects
 * runs the `db` project with the variable passed on (the `db_postgres` step),
 * so the PostgreSQL halves a plain `gro test` skips — the race, lock-order and
 * row-order suites of `create_describe_postgres_only`, the
 * `FUZ_TEST_POSTGRES_URL` suites, and every four-driver suite's `pg` leg — run
 * with the matrix, each on databases of its own. Selected by tag
 * (`DB_POSTGRES_TAGS_FILTER`) rather than a list of files, so a PostgreSQL-only
 * suite added later runs here with no list to keep, and the other legs `gro
 * test` already ran are not run again; `db_tags.test.ts` fails a
 * PostgreSQL-dependent file that carries no tag, which this step would skip. The Rust
 * spine's `#[ignore]` Postgres suites are the fuz workspace's own gate
 * (`cargo test -- --include-ignored`), not run here: they build every test
 * target of the spine crates in another profile than the stub's, and the
 * parity project's lock pins already hold both spines' locks over the wire.
 *
 * Each invocation's output is held and printed whole when it finishes, with
 * one line naming the projects still running; an invocation still running
 * after `CHILD_TIMEOUT_MS` is stopped and reported as timed out. A summary
 * then lists every project's counts and failed tests. Exits nonzero when any
 * invocation fails.
 *
 * Runs on plain Node (type stripping, with the `development` condition the
 * testing modules assert). A `SIGINT`, `SIGTERM` or `SIGHUP`
 * here is passed to every invocation, whose backends' own handlers tear them
 * down, and the runner also stops them when
 * its parent goes away (npm's `sh -c` layer dies on `SIGTERM` without passing
 * it on). On Ctrl+C, npm returns the prompt before the runner prints its
 * summary, which lands after it.
 *
 * The timeout's `SIGKILL` reaches only the vitest process: its backends run in
 * process groups of their own, so a vitest that ignored `SIGTERM` would leave
 * them running. That takes a wedged event loop, since a live one runs the
 * `SIGTERM` teardown.
 *
 * A run that is evidence for a release leaves a record of the commits it tested
 * (`cross_run_record.ts`), which `npm run release:check` reads. Any other run
 * prints why it isn't, and the last record is deleted as a run starts.
 *
 * Refuses to start when `FUZ_TEST_SPINE_SUITES` is set: every invocation
 * inherits this process's env, so a shell exporting it would narrow
 * `spine_suites.cross.test.ts` in every project with no sign in the summary.
 *
 * Usage: `npm run test:cross -- [--jobs=<n>]`.
 *
 * @module
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';

import { map_concurrent } from '@fuzdev/fuz_util/async.ts';

import { NO_REBUILD_ENV } from '#lib/testing/cross_backend/cargo_binary.ts';
import {
	PGLET_SERVER_BIN_ENV,
	prepare_pglet_server_binary
} from '#lib/testing/cross_backend/test_database.ts';
import { FUZ_TEST_POSTGRES_URL_ENV, to_test_postgres_url } from '#lib/testing/db.ts';
import { FUZ_TEST_CROSS_BACKEND_ENV } from '#lib/testing/cross_backend/make_cross_backend_project.ts';

import {
	CROSS_BACKEND_PROJECTS,
	POSTGRES_ONLY_PROJECTS,
	type CrossProjectName
} from './cross_backend_projects.ts';
import {
	CROSS_RUN_RECORD_PATH,
	list_binary_overrides,
	list_files_written_since,
	list_run_refusals,
	read_checkouts,
	resolve_checkout_dirs,
	to_run_record,
	type CrossRun
} from './cross_run_record.ts';
import {
	rebuild_rust_spine_stub,
	RUST_SPINE_STUB_CRATE,
	to_rust_spine_pglet_server
} from './global_setup_helpers.ts';
import { SPINE_SUITES_ENV } from './spine_suite_selection.ts';
import { POSTGRES_ONLY_TAG, to_driver_tag } from '../db_tags.ts';

/** The summary's name for the `db` project run with `FUZ_TEST_POSTGRES_URL`. */
const DB_POSTGRES_STEP = 'db_postgres';

/** The `db_postgres` step's selection: the `pg` leg and every PostgreSQL-only suite. */
const DB_POSTGRES_TAGS_FILTER = `${to_driver_tag('pg')} || ${POSTGRES_ONLY_TAG}`;

/**
 * How long one step's invocation may run (ms) before it is stopped and
 * reported as timed out — well past the slowest step's run, so only a hang
 * reaches it.
 */
const CHILD_TIMEOUT_MS = 10 * 60_000;

/**
 * How long a stopped invocation gets after `SIGTERM` (ms) before `SIGKILL` —
 * room for vitest to run its global teardowns, which stop the backends.
 */
const CHILD_KILL_GRACE_MS = 15_000;

/** How often the runner checks that its parent is still there (ms). */
const PARENT_POLL_INTERVAL_MS = 1_000;

/** What one project's invocation ended with. */
interface ProjectRun {
	readonly name: string;
	readonly outcome: 'passed' | 'failed' | 'timed out' | 'interrupted';
	/** `exit N`, `signal SIG`, a spawn failure, or `not started`. */
	readonly exit: string;
	readonly duration_ms: number;
	readonly report: VitestJsonReport | null;
}

/** The fields read from vitest's `json` reporter output. */
interface VitestJsonReport {
	readonly numTotalTests: number;
	readonly numPassedTests: number;
	readonly numFailedTests: number;
	readonly numPendingTests: number;
	readonly numTodoTests: number;
	readonly testResults: ReadonlyArray<{
		readonly name: string;
		readonly message?: string;
		readonly assertionResults: ReadonlyArray<{
			readonly fullName: string;
			readonly status: string;
		}>;
	}>;
}

if (process.env[SPINE_SUITES_ENV] !== undefined) {
	console.error(
		`run_cross: ${SPINE_SUITES_ENV} is set ('${process.env[SPINE_SUITES_ENV]}'), which selects ` +
			'a subset of the spine suites in every project; unset it to run the whole matrix'
	);
	process.exit(2);
}

const [jobs_arg, ...other_args] = process.argv.slice(2);
const jobs = jobs_arg === undefined ? Infinity : Number(/^--jobs=([1-9]\d*)$/.exec(jobs_arg)?.[1]);
if (Number.isNaN(jobs) || other_args.length > 0) {
	console.error('run_cross: takes only --jobs=<n>, a positive integer');
	process.exit(2);
}

const vitest_bin = join(
	dirname(createRequire(import.meta.url).resolve('vitest/package.json')),
	'vitest.mjs'
);

const live_children: Map<ChildProcess, string> = new Map();

/** The steps `--jobs` holds back. */
const waiting: Set<string> = new Set();

/** Set once a signal (or the parent's exit) stops the run. */
let interrupted = false;

const format_seconds = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;

const run_project = (
	name: string,
	project: string,
	report_path: string,
	env: NodeJS.ProcessEnv,
	args: ReadonlyArray<string>
): Promise<ProjectRun> =>
	new Promise((resolve) => {
		waiting.delete(name);
		if (interrupted) {
			resolve({ name, outcome: 'interrupted', exit: 'not started', duration_ms: 0, report: null });
			return;
		}
		const started_at = performance.now();
		const child = spawn(
			process.execPath,
			[
				vitest_bin,
				'run',
				'--project',
				project,
				'--allowOnly=false',
				'--reporter=default',
				'--reporter=json',
				`--outputFile.json=${report_path}`,
				...args
			],
			{ env, stdio: ['ignore', 'pipe', 'pipe'] }
		);
		live_children.set(child, name);
		const output: Array<Buffer> = [];
		child.stdout.on('data', (chunk: Buffer) => output.push(chunk));
		child.stderr.on('data', (chunk: Buffer) => output.push(chunk));

		let timed_out = false;
		let kill_timer: NodeJS.Timeout | undefined;
		const timeout_timer = setTimeout(() => {
			timed_out = true;
			child.kill('SIGTERM');
			kill_timer = setTimeout(() => child.kill('SIGKILL'), CHILD_KILL_GRACE_MS);
		}, CHILD_TIMEOUT_MS);

		let finished = false;
		const finish = async (exit: string, exited_ok: boolean): Promise<void> => {
			// `'error'` and `'close'` can both fire for one child
			if (finished) return;
			finished = true;
			clearTimeout(timeout_timer);
			clearTimeout(kill_timer);
			live_children.delete(child);
			const duration_ms = performance.now() - started_at;
			let report: VitestJsonReport | null = null;
			try {
				report = JSON.parse(await readFile(report_path, 'utf-8')) as VitestJsonReport;
			} catch {
				// no report — the invocation failed or was stopped before its reporter wrote one
			}
			const outcome: ProjectRun['outcome'] = timed_out
				? 'timed out'
				: exited_ok
					? 'passed'
					: interrupted
						? 'interrupted'
						: 'failed';
			console.log(`\n── ${name} (${exit}, ${format_seconds(duration_ms)}) ──`);
			process.stdout.write(Buffer.concat(output));
			const still_running = [...live_children.values()];
			console.log(
				`done ${name} (${outcome}, ${format_seconds(duration_ms)}) — ` +
					(still_running.length ? `still running: ${still_running.join(', ')}` : 'none running') +
					(waiting.size ? `; waiting: ${[...waiting].join(', ')}` : '')
			);
			resolve({ name, outcome, exit, duration_ms, report });
		};
		child.once('error', (error) => void finish(`failed to spawn: ${error.message}`, false));
		child.once(
			'close',
			(code, signal) => void finish(signal ? `signal ${signal}` : `exit ${code}`, code === 0)
		);
	});

/**
 * A step's counts as its JSON report gives them. vitest's `numPassedTests`
 * counts a `test.fails` case that failed as expected as passed, and the
 * report carries no field that tells one apart (an assertion result has no
 * `fails` flag), so the passed count here includes the expected fails the
 * step's own summary line lists separately.
 */
const format_counts = (report: VitestJsonReport | null): string => {
	if (!report) return 'no report';
	const skipped = report.numPendingTests + report.numTodoTests;
	return (
		`${report.numPassedTests} passed` +
		(report.numFailedTests ? `, ${report.numFailedTests} failed` : '') +
		(skipped ? `, ${skipped} skipped` : '') +
		` (${report.numTotalTests})`
	);
};

/** The failed tests and failed files without tests (an import or hook error), paths cwd-relative. */
const list_failures = (report: VitestJsonReport | null): Array<string> => {
	if (!report) return [];
	const failures: Array<string> = [];
	for (const file of report.testResults) {
		const path = relative(process.cwd(), file.name);
		const failed = file.assertionResults.filter((a) => a.status === 'failed');
		for (const assertion of failed) failures.push(`${path} > ${assertion.fullName}`);
		if (failed.length === 0 && file.message) {
			failures.push(`${path}: ${file.message.split('\n')[0]}`);
		}
	}
	return failures;
};

/** Stop every invocation; each passes the signal on to its backends' teardown. */
const stop_children = (signal: NodeJS.Signals): void => {
	interrupted = true;
	for (const child of live_children.keys()) child.kill(signal);
};
process.once('SIGINT', () => stop_children('SIGINT'));
process.once('SIGTERM', () => stop_children('SIGTERM'));
process.once('SIGHUP', () => stop_children('SIGHUP'));

// a parent that dies without signalling (a `SIGKILL`, a wrapper that forwards
// nothing) reparents this process — stop the run rather than leave it orphaned
const parent_pid = process.ppid;
const parent_poll = setInterval(() => {
	if (process.ppid !== parent_pid && !interrupted) {
		console.error(`run_cross: parent ${parent_pid} is gone, stopping the run`);
		stop_children('SIGTERM');
	}
}, PARENT_POLL_INTERVAL_MS);
parent_poll.unref();

const started_at = performance.now();

const postgres_url = to_test_postgres_url(process.env[FUZ_TEST_POSTGRES_URL_ENV]);

await rm(CROSS_RUN_RECORD_PATH, { force: true });

// read before the build, so an edit made while it compiles shows
const binary_overrides = list_binary_overrides(process.env);
const checkout_dirs = resolve_checkout_dirs();
const checkouts_read_at = Date.now();
const checkouts_before = read_checkouts(checkout_dirs);

// one build for every Rust-backed project; it also defaults the binary path
// in this process's env, which every invocation inherits
rebuild_rust_spine_stub({ crate: RUST_SPINE_STUB_CRATE });
const env: NodeJS.ProcessEnv = {
	...process.env,
	[FUZ_TEST_CROSS_BACKEND_ENV]: '1',
	[NO_REBUILD_ENV]: '1',
	// on PostgreSQL no project spawns a pglet server
	...(postgres_url
		? {}
		: { [PGLET_SERVER_BIN_ENV]: prepare_pglet_server_binary(to_rust_spine_pglet_server()) })
};

// the `db` step, only on PostgreSQL: the caller's env without the cross switch
const db_postgres_env: NodeJS.ProcessEnv = { ...process.env };
delete db_postgres_env[FUZ_TEST_CROSS_BACKEND_ENV];

/** The projects not run: the PostgreSQL-only ones, without a PostgreSQL server. */
const not_run = CROSS_BACKEND_PROJECTS.map((project) => project.name).filter(
	(name) => !postgres_url && POSTGRES_ONLY_PROJECTS.has(name as CrossProjectName)
);

/** Each step: its summary name, the vitest project it runs, and its env. */
const steps: ReadonlyArray<{
	name: string;
	project: string;
	env: NodeJS.ProcessEnv;
	args: ReadonlyArray<string>;
}> = [
	...CROSS_BACKEND_PROJECTS.filter((project) => !not_run.includes(project.name)).map((project) => ({
		name: project.name,
		project: project.name,
		env,
		args: []
	})),
	...(postgres_url
		? [
				{
					name: DB_POSTGRES_STEP,
					project: 'db',
					env: db_postgres_env,
					args: ['--tags-filter', DB_POSTGRES_TAGS_FILTER]
				}
			]
		: [])
];
const names = steps.map((step) => step.name);
console.log(
	`running ${names.length} steps, ${jobs < names.length ? `${jobs} at a time` : 'all at once'}: ${names.join(', ')}` +
		(not_run.length
			? ` — not run (postgres-only, ${FUZ_TEST_POSTGRES_URL_ENV} unset): ${not_run.join(', ')}`
			: '')
);

const report_dir = await mkdtemp(join(tmpdir(), 'fuz_app_cross_'));
let runs: Array<ProjectRun>;
try {
	for (const name of names) waiting.add(name);
	runs = await map_concurrent(steps, jobs, (step) =>
		run_project(step.name, step.project, join(report_dir, `${step.name}.json`), step.env, step.args)
	);
} finally {
	await rm(report_dir, { recursive: true, force: true });
}

const width = Math.max(...[...names, ...not_run].map((name) => name.length));
console.log('\n── test:cross summary ──');
for (const run of runs) {
	const ok = run.outcome === 'passed';
	console.log(
		`${ok ? 'pass' : 'FAIL'}  ${run.name.padEnd(width)}  ${format_seconds(run.duration_ms).padStart(6)}  ${format_counts(run.report)}` +
			(ok ? '' : `  [${run.outcome}: ${run.exit}]`)
	);
	const failures = list_failures(run.report);
	for (const failure of failures) console.log(`        ${failure}`);
	if (!ok && failures.length === 0) {
		const note =
			run.outcome === 'timed out'
				? `timed out after ${format_seconds(CHILD_TIMEOUT_MS)}`
				: run.outcome === 'interrupted' || run.exit.startsWith('signal')
					? 'interrupted'
					: 'no failed test reported — see its output above';
		console.log(`        ${note}`);
	}
}
for (const name of not_run) {
	console.log(`skip  ${name.padEnd(width)}  not run (postgres-only)`);
}
const failed = runs.filter((run) => run.outcome !== 'passed');
console.log(
	`${failed.length === 0 ? 'all passed' : `${failed.length} of ${runs.length} failed`} in ${format_seconds(performance.now() - started_at)}`
);
if (failed.length > 0 || interrupted) process.exitCode = 1;

const run: CrossRun = {
	postgres: postgres_url !== undefined,
	binary_overrides,
	before: checkouts_before,
	after: read_checkouts(checkout_dirs),
	written: {
		fuz_app: list_files_written_since(checkout_dirs.fuz_app, checkouts_read_at),
		fuz: list_files_written_since(checkout_dirs.fuz, checkouts_read_at)
	},
	steps: runs.map(({ name, outcome, report }) => ({
		name,
		outcome,
		passed: report?.numPassedTests ?? 0
	}))
};
const refusals = list_run_refusals(run);
if (refusals.length === 0) {
	await writeFile(CROSS_RUN_RECORD_PATH, `${JSON.stringify(to_run_record(run), null, '\t')}\n`);
	console.log('recorded for `npm run release:check`');
} else {
	console.log('not recorded, since this run clears no release:');
	for (const refusal of refusals) console.log(`  - ${refusal}`);
}
