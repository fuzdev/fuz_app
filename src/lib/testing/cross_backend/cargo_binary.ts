import '../assert_dev_env.ts';

/**
 * Cargo-built test binaries for cross-backend projects — build before the
 * spawn, then spawn the binary itself.
 *
 * A config that spawns `cargo run` builds inside `spawn_backend`'s health
 * window, so a cold build can outlast the startup timeout, and the build's
 * output is held in the spawn's stderr tail rather than shown.
 * `prepare_cargo_binary` runs the build first, with its output inherited, as a
 * setup step before the spawn (`create_cross_backend_global_setup`'s
 * `cargo_binaries`), and the config's `start_command` names the built binary
 * (`resolve_cargo_binary_path`), so the spawn starts at once.
 *
 * @module
 */

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Env var skipping the build, for iteration on a known-current binary: `1`, or
 * `true` in any case, skips it, and any other value (`0`, `false`, empty) builds.
 */
export const NO_REBUILD_ENV = 'FUZ_TESTING_NO_REBUILD';

/** Whether a `NO_REBUILD_ENV` value asks to skip the build. */
export const is_no_rebuild_requested = (value: string | undefined): boolean =>
	value === '1' || value?.toLowerCase() === 'true';

/** Options naming one Cargo-built binary. */
export interface CargoBinaryOptions {
	/** The Cargo workspace (or package) directory the build runs in. */
	readonly workspace_dir: string;
	/** The Cargo package holding the binary (`cargo build -p`). */
	readonly package: string;
	/** The binary target (`cargo build --bin`). Default the package name. */
	readonly bin?: string;
	/** The Cargo profile. Default `'dev'`, whose output is `debug/`. */
	readonly profile?: string;
}

/**
 * The directory under the target directory a profile's output lands in —
 * `debug` for `dev` and `test`, `release` for `release` and `bench`, a custom
 * profile's own name otherwise.
 */
export const to_cargo_profile_dir = (profile: string): string => {
	if (profile === 'dev' || profile === 'test') return 'debug';
	if (profile === 'bench') return 'release';
	return profile;
};

/**
 * The absolute path `cargo build --profile <profile> --bin <bin>` writes when no
 * `build.target` is configured, from `cargo metadata --no-deps --format-version 1`
 * output.
 *
 * @throws Error when the output carries no `target_directory`
 */
export const to_cargo_binary_path = (
	metadata_json: string,
	bin: string,
	profile: string
): string => {
	const metadata = JSON.parse(metadata_json) as { target_directory?: unknown };
	if (typeof metadata.target_directory !== 'string' || !metadata.target_directory) {
		throw new Error('`cargo metadata` output has no `target_directory`');
	}
	return join(metadata.target_directory, to_cargo_profile_dir(profile), bin);
};

/**
 * Per-process memo of each workspace's `cargo metadata` output. On
 * `globalThis` rather than in module scope, so every project's `globalSetup` in
 * one vitest process shares it whether or not they share this module's
 * instance.
 */
const CARGO_METADATA_MEMO_KEY = '__fuz_app_cargo_metadata_memo';

const get_metadata_memo = (): Map<string, string> => {
	const holder = globalThis as unknown as Record<string, Map<string, string> | undefined>;
	return (holder[CARGO_METADATA_MEMO_KEY] ??= new Map());
};

/**
 * How long `cargo metadata` may take (ms). Usually well under a second, but
 * the first run in a checkout can have rustup install the pinned toolchain.
 */
const CARGO_METADATA_TIMEOUT_MS = 120_000;

/**
 * Throw naming the workspace when its directory is missing — a spawn with a
 * missing `cwd` otherwise fails as `spawnSync cargo ENOENT`, which reads as
 * cargo not being installed.
 */
const assert_workspace_dir = (workspace_dir: string): void => {
	if (!existsSync(workspace_dir)) {
		throw new Error(`the Cargo workspace ${workspace_dir} does not exist`);
	}
};

const read_cargo_metadata = (workspace_dir: string): string => {
	const memo = get_metadata_memo();
	let metadata_json = memo.get(workspace_dir);
	if (metadata_json === undefined) {
		assert_workspace_dir(workspace_dir);
		try {
			metadata_json = execFileSync('cargo', ['metadata', '--no-deps', '--format-version', '1'], {
				cwd: workspace_dir,
				encoding: 'utf-8',
				stdio: ['ignore', 'pipe', 'inherit'],
				maxBuffer: 64 * 1024 * 1024,
				timeout: CARGO_METADATA_TIMEOUT_MS
			});
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			throw new Error(
				code === 'ETIMEDOUT'
					? `\`cargo metadata\` in ${workspace_dir} took over ${CARGO_METADATA_TIMEOUT_MS}ms`
					: `\`cargo metadata\` in ${workspace_dir} failed: ${(error as Error).message}`,
				{ cause: error }
			);
		}
		memo.set(workspace_dir, metadata_json);
	}
	return metadata_json;
};

/**
 * The absolute path of a Cargo-built binary, without building it — what a
 * config's `start_command` names. It is under the target directory `cargo metadata`
 * reports, so `CARGO_TARGET_DIR` and `build.target-dir` are honoured. A configured
 * `build.target` is not: Cargo then writes to a directory this path leaves out.
 *
 * Runs `cargo metadata`, so it needs cargo on PATH. The output is memoized per
 * workspace for the life of the process.
 *
 * @throws Error when the workspace is missing, or `cargo metadata` fails or names no `target_directory`
 */
export const resolve_cargo_binary_path = (options: CargoBinaryOptions): string => {
	const { workspace_dir, package: pkg, bin = pkg, profile = 'dev' } = options;
	return to_cargo_binary_path(read_cargo_metadata(workspace_dir), bin, profile);
};

/**
 * Build a Cargo binary before its backend spawns, unless `NO_REBUILD_ENV`
 * asks to skip it, and return its path (`resolve_cargo_binary_path`). The
 * build's output is inherited, so a cold build shows its progress. A failed
 * build throws rather than leaving a stale binary to spawn.
 *
 * With the build skipped, nothing checks that the binary exists.
 *
 * @throws Error when the workspace is missing, the build fails, or `cargo metadata` fails
 */
export const prepare_cargo_binary = (options: CargoBinaryOptions): string => {
	const { workspace_dir, package: pkg, bin = pkg, profile = 'dev' } = options;
	if (!is_no_rebuild_requested(process.env[NO_REBUILD_ENV])) {
		assert_workspace_dir(workspace_dir);
		execFileSync('cargo', ['build', '-p', pkg, '--bin', bin, '--profile', profile], {
			cwd: workspace_dir,
			stdio: 'inherit'
		});
	}
	return resolve_cargo_binary_path(options);
};
