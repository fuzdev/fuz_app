/**
 * Tests for `cross_run_record.ts` — each reason a run is no evidence for a
 * release, each reason `npm run release:check` refuses, the pass of both, and
 * the git reads behind them.
 *
 * @module
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, assert, beforeAll, describe, test } from 'vitest';

import {
	list_binary_overrides,
	list_files_written_since,
	list_release_refusals,
	list_run_refusals,
	read_checkouts,
	resolve_checkout_dirs,
	to_run_record,
	type CheckoutState,
	type CrossRun,
	type PerCheckout
} from './cross_run_record.ts';

const checkouts: PerCheckout<CheckoutState> = {
	fuz_app: { dir: '/w/fuz_app', commit: 'a1', clean: true },
	fuz: { dir: '/w/fuz', commit: 'b1', clean: true }
};

const good: CrossRun = {
	postgres: true,
	binary_overrides: [],
	before: checkouts,
	after: checkouts,
	written: { fuz_app: [], fuz: [] },
	steps: [{ name: 'cross_x', outcome: 'passed', passed: 3 }]
};

const names = ['fuz_app', 'fuz'] as const;

const with_checkout = (
	name: (typeof names)[number],
	state: Partial<CheckoutState>
): PerCheckout<CheckoutState> => ({ ...checkouts, [name]: { ...checkouts[name], ...state } });

describe('list_run_refusals', () => {
	test('finds nothing against a clean run on PostgreSQL that passed', () => {
		assert.deepStrictEqual(list_run_refusals(good), []);
	});

	const rows: ReadonlyArray<[name: string, run: Partial<CrossRun>, refusal: string]> = [
		[
			'no PostgreSQL',
			{ postgres: false },
			'FUZ_TEST_POSTGRES_URL was unset, so the PostgreSQL-only steps did not run'
		],
		[
			'a binary it did not build',
			{ binary_overrides: ['FUZ_TESTING_NO_REBUILD'] },
			"FUZ_TESTING_NO_REBUILD was set, so the Rust binary tested may not be from fuz's commit"
		],
		...names.flatMap((name): Array<[string, Partial<CrossRun>, string]> => [
			[
				`${name} dirty at the start`,
				{ before: with_checkout(name, { clean: false }) },
				`${name} had uncommitted changes when the run started`
			],
			[
				`${name} dirty at the end`,
				{ after: with_checkout(name, { clean: false }) },
				`${name} had uncommitted changes when the run finished`
			],
			[
				`${name} moved`,
				{ before: with_checkout(name, { commit: 'z9' }) },
				`${name} moved during the run, from z9 to ${checkouts[name].commit}`
			],
			[
				`${name} written to`,
				{ written: { ...good.written, [name]: ['a', 'b', 'c', 'd', 'e'] } },
				`${name} had files written during the run: a, b, c and 2 more`
			]
		]),
		[
			'a failed step',
			{ steps: [...good.steps, { name: 'cross_y', outcome: 'timed out', passed: 2 }] },
			'cross_y did not pass: timed out'
		],
		[
			'a step with no passing test',
			{ steps: [...good.steps, { name: 'cross_y', outcome: 'passed', passed: 0 }] },
			'cross_y had no passing test'
		]
	];
	for (const [name, run, refusal] of rows) {
		test(`refuses ${name}`, () => {
			assert.deepStrictEqual(list_run_refusals({ ...good, ...run }), [refusal]);
		});
	}
});

describe('list_release_refusals', () => {
	const record = JSON.stringify(to_run_record(good));

	test("passes the commits of the last good run, each checkout's own", () => {
		assert.deepStrictEqual(list_release_refusals(record, checkouts, {}), []);
		const swapped = { fuz_app: checkouts.fuz, fuz: checkouts.fuz_app };
		assert.deepStrictEqual(list_release_refusals(record, swapped, {}), [
			'fuz_app is at b1, and the last good run tested a1',
			'fuz is at a1, and the last good run tested b1'
		]);
	});

	test('refuses with no record, and with one it cannot read', () => {
		assert.deepStrictEqual(list_release_refusals(null, checkouts, {}), [
			'there is no record of a good run'
		]);
		for (const text of ['{', 'null', '{"fuz_app":"a1"}']) {
			assert.deepStrictEqual(list_release_refusals(text, checkouts, {}), [
				'the record of the last good run is unreadable'
			]);
		}
	});

	for (const name of names) {
		test(`refuses ${name} dirty, and at another commit`, () => {
			assert.deepStrictEqual(
				list_release_refusals(record, with_checkout(name, { clean: false }), {}),
				[`${name} has uncommitted changes`]
			);
			assert.deepStrictEqual(
				list_release_refusals(record, with_checkout(name, { commit: 'z9' }), {}),
				[`${name} is at z9, and the last good run tested ${checkouts[name].commit}`]
			);
		});
	}

	test('refuses a fuz checkout named by the environment', () => {
		assert.deepStrictEqual(
			list_release_refusals(record, checkouts, {
				FUZ_RUST_SPINE_STUB_WORKSPACE_DIR: '/w/fuz'
			}),
			[
				'FUZ_RUST_SPINE_STUB_WORKSPACE_DIR is set, so the fuz checked may not be the checkout released: unset it'
			]
		);
	});
});

test('list_binary_overrides names what keeps the runner from building the stub', () => {
	assert.deepStrictEqual(list_binary_overrides({ FUZ_TESTING_NO_REBUILD: '0' }), []);
	assert.deepStrictEqual(
		list_binary_overrides({
			FUZ_TESTING_NO_REBUILD: '1',
			FUZ_TESTING_RUST_SPINE_STUB_BIN: '/bin/stub'
		}),
		['FUZ_TESTING_NO_REBUILD', 'FUZ_TESTING_RUST_SPINE_STUB_BIN']
	);
});

test('resolve_checkout_dirs names this checkout as fuz_app', () => {
	const { name } = JSON.parse(
		readFileSync(join(resolve_checkout_dirs().fuz_app, 'package.json'), 'utf-8')
	) as { name: string };
	assert.strictEqual(name, '@fuzdev/fuz_app');
});

describe('the git reads', () => {
	let root: string;
	let dirs: PerCheckout<string>;
	const git = (dir: string, ...args: Array<string>): string =>
		execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], {
			cwd: dir,
			encoding: 'utf-8'
		});

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), 'fuz_app_cross_run_record_'));
		dirs = { fuz_app: join(root, 'app'), fuz: join(root, 'rust') };
		for (const dir of [dirs.fuz_app, dirs.fuz]) {
			mkdirSync(dir);
			git(dir, 'init', '--quiet');
			// a setting that hides untracked files must not make a checkout look clean
			git(dir, 'config', 'status.showUntrackedFiles', 'no');
			writeFileSync(join(dir, '.gitignore'), '*.local.*\n');
			writeFileSync(join(dir, 'tracked'), 'one');
			git(dir, 'add', '.');
			git(dir, '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', dir);
		}
	});
	afterAll(() => rmSync(root, { recursive: true, force: true }));

	test("reads each checkout's own commit, and only an ignored file leaves it clean", () => {
		const head = (dir: string): string => git(dir, 'rev-parse', 'HEAD').trim();
		assert.notStrictEqual(head(dirs.fuz_app), head(dirs.fuz));
		writeFileSync(join(dirs.fuz_app, 'record.local.json'), '');
		const clean = {
			fuz_app: { dir: dirs.fuz_app, commit: head(dirs.fuz_app), clean: true },
			fuz: { dir: dirs.fuz, commit: head(dirs.fuz), clean: true }
		};
		assert.deepStrictEqual(read_checkouts(dirs), clean);
		writeFileSync(join(dirs.fuz, 'untracked'), '');
		assert.deepStrictEqual(read_checkouts(dirs), { ...clean, fuz: { ...clean.fuz, clean: false } });
		rmSync(join(dirs.fuz, 'untracked'));
		writeFileSync(join(dirs.fuz, 'tracked'), 'two');
		assert.isFalse(read_checkouts(dirs).fuz.clean);
		writeFileSync(join(dirs.fuz, 'tracked'), 'one');
	});

	test('an edit made and undone shows, and an untouched or ignored file does not', async () => {
		// the kernel stamps a ctime from a clock a few ms coarse
		await new Promise((resolve) => setTimeout(resolve, 20));
		const since = Date.now();
		await new Promise((resolve) => setTimeout(resolve, 20));
		writeFileSync(join(dirs.fuz_app, 'record.local.json'), 'again');
		assert.deepStrictEqual(list_files_written_since(dirs.fuz_app, since), []);
		writeFileSync(join(dirs.fuz_app, 'tracked'), 'two');
		writeFileSync(join(dirs.fuz_app, 'tracked'), 'one');
		assert.isTrue(read_checkouts(dirs).fuz_app.clean);
		assert.deepStrictEqual(list_files_written_since(dirs.fuz_app, since), ['tracked']);
	});
});
