/**
 * The record a good `npm run test:cross` leaves, and what
 * `npm run release:check` reads from it. The run judges itself
 * (`list_run_refusals`) and writes the record only when it is evidence for a
 * release, so the record is just the commits it tested. It is a per-machine
 * file outside git, since a committed one would move the commit it names.
 *
 * @module
 */

import { execFileSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';

import { object, parse, string, type Infer } from '@fuzdev/fuz_schema/schema.ts';

import {
	is_no_rebuild_requested,
	NO_REBUILD_ENV
} from '#lib/testing/cross_backend/cargo_binary.ts';
import { RUST_SPINE_STUB_BIN_ENV } from '#lib/testing/cross_backend/rust_spine_stub_backend_config.ts';
import { FUZ_TEST_POSTGRES_URL_ENV } from '#lib/testing/db.ts';

import {
	resolve_rust_spine_stub_workspace_dir,
	RUST_WORKSPACE_DIR_ENV
} from './global_setup_helpers.ts';

const FUZ_APP_DIR = join(import.meta.dirname, '../../..');

/** Where the record is, gitignored as `*.local.*`. */
export const CROSS_RUN_RECORD_PATH = join(FUZ_APP_DIR, 'cross_run.local.json');

/** The commit of each checkout a good run tested. */
export const CrossRunRecord = object({ fuz_app: string, fuz: string });
export type CrossRunRecord = Infer<typeof CrossRunRecord>;

const CHECKOUT_NAMES = ['fuz_app', 'fuz'] as const satisfies ReadonlyArray<keyof CrossRunRecord>;

/** One value for each checkout a run tests. */
export type PerCheckout<T> = Readonly<Record<keyof CrossRunRecord, T>>;

/** One checkout at one moment. */
export interface CheckoutState {
	readonly dir: string;
	readonly commit: string;
	/** No change to a tracked file, and no untracked file that isn't ignored. */
	readonly clean: boolean;
}

const git = (dir: string, ...args: ReadonlyArray<string>): string =>
	execFileSync('git', args, { cwd: dir, encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 });

/** Where each checkout is: this one, and the one the Rust stub is built from. */
export const resolve_checkout_dirs = (): PerCheckout<string> => ({
	fuz_app: FUZ_APP_DIR,
	fuz: resolve_rust_spine_stub_workspace_dir()
});

/** @throws Error when a directory is no git checkout */
export const read_checkouts = (dirs: PerCheckout<string>): PerCheckout<CheckoutState> => {
	const read = (dir: string): CheckoutState => ({
		dir,
		commit: git(dir, 'rev-parse', 'HEAD').trim(),
		// `--untracked-files` over a `status.showUntrackedFiles` that hides them
		clean: git(dir, 'status', '--porcelain', '--untracked-files=normal') === ''
	});
	return { fuz_app: read(dirs.fuz_app), fuz: read(dirs.fuz) };
};

/**
 * The tracked files of `dir` written since `since_ms`, by their ctime, which a
 * write moves and nothing can set back — so an edit already undone shows.
 */
export const list_files_written_since = (dir: string, since_ms: number): Array<string> =>
	git(dir, 'ls-files', '-z')
		.split('\0')
		.filter((path) => {
			if (path === '') return false;
			const stats = lstatSync(join(dir, path), { throwIfNoEntry: false });
			return stats === undefined || stats.ctimeMs > since_ms;
		});

/**
 * The variables set in `env` that keep a run from building the Rust binary it
 * spawns. Read it before `rebuild_rust_spine_stub`, which sets one itself.
 */
export const list_binary_overrides = (
	env: Readonly<Record<string, string | undefined>>
): Array<string> => [
	...(is_no_rebuild_requested(env[NO_REBUILD_ENV]) ? [NO_REBUILD_ENV] : []),
	...(env[RUST_SPINE_STUB_BIN_ENV] === undefined ? [] : [RUST_SPINE_STUB_BIN_ENV])
];

/** What a finished run knows of itself. */
export interface CrossRun {
	/** Whether it had `FUZ_TEST_POSTGRES_URL`, without which it leaves steps out. */
	readonly postgres: boolean;
	/** `list_binary_overrides` of its environment. */
	readonly binary_overrides: ReadonlyArray<string>;
	/** The checkouts read before the build. */
	readonly before: PerCheckout<CheckoutState>;
	/** The checkouts read once every step ended. */
	readonly after: PerCheckout<CheckoutState>;
	/** `list_files_written_since` its start. */
	readonly written: PerCheckout<ReadonlyArray<string>>;
	/** Each step, with the tests it reported passing. */
	readonly steps: ReadonlyArray<{
		readonly name: string;
		readonly outcome: string;
		readonly passed: number;
	}>;
}

/** Why a finished run is no evidence for a release of what it tested — empty when it is. */
export const list_run_refusals = (run: CrossRun): Array<string> => {
	const refusals: Array<string> = [];
	if (!run.postgres) {
		refusals.push(
			`${FUZ_TEST_POSTGRES_URL_ENV} was unset, so the PostgreSQL-only steps did not run`
		);
	}
	for (const variable of run.binary_overrides) {
		refusals.push(`${variable} was set, so the Rust binary tested may not be from fuz's commit`);
	}
	for (const name of CHECKOUT_NAMES) {
		const before = run.before[name];
		const after = run.after[name];
		const written = run.written[name];
		if (!before.clean) refusals.push(`${name} had uncommitted changes when the run started`);
		if (!after.clean) refusals.push(`${name} had uncommitted changes when the run finished`);
		if (before.commit !== after.commit) {
			refusals.push(`${name} moved during the run, from ${before.commit} to ${after.commit}`);
		}
		if (written.length > 0) {
			const more = written.length > 3 ? ` and ${written.length - 3} more` : '';
			refusals.push(
				`${name} had files written during the run: ${written.slice(0, 3).join(', ')}${more}`
			);
		}
	}
	for (const { name, outcome, passed } of run.steps) {
		if (outcome !== 'passed') refusals.push(`${name} did not pass: ${outcome}`);
		else if (passed === 0) refusals.push(`${name} had no passing test`);
	}
	return refusals;
};

/** The record of a run `list_run_refusals` finds nothing against. */
export const to_run_record = (run: CrossRun): CrossRunRecord => ({
	fuz_app: run.after.fuz_app.commit,
	fuz: run.after.fuz.commit
});

const parse_record = (text: string): CrossRunRecord | null => {
	try {
		const parsed = parse(CrossRunRecord, JSON.parse(text));
		return parsed.ok ? parsed.value : null;
	} catch {
		return null;
	}
};

/**
 * Why what is checked out now isn't cleared for a release — empty when it is.
 *
 * @param record_text - the record file's text, `null` when there is none
 * @param checkouts - the checkouts now
 * @param env - the environment `checkouts` was resolved in
 */
export const list_release_refusals = (
	record_text: string | null,
	checkouts: PerCheckout<CheckoutState>,
	env: Readonly<Record<string, string | undefined>>
): Array<string> => {
	const refusals: Array<string> = [];
	if (env[RUST_WORKSPACE_DIR_ENV] !== undefined) {
		refusals.push(
			`${RUST_WORKSPACE_DIR_ENV} is set, so the fuz checked may not be the checkout released: unset it`
		);
	}
	const record = record_text === null ? null : parse_record(record_text);
	if (record === null) {
		refusals.push(
			record_text === null
				? 'there is no record of a good run'
				: 'the record of the last good run is unreadable'
		);
	}
	for (const name of CHECKOUT_NAMES) {
		const { commit, clean } = checkouts[name];
		if (!clean) refusals.push(`${name} has uncommitted changes`);
		if (record !== null && record[name] !== commit) {
			refusals.push(`${name} is at ${commit}, and the last good run tested ${record[name]}`);
		}
	}
	return refusals;
};
