/**
 * Tests for `default_backend_configs.ts` — the daemon-token directory a
 * binary is pointed at, from the path the harness reads the token from, and
 * the repo-namespaced default tmpdir, and the log level a TS backend gets.
 *
 * @module
 */

import { describe, test, assert, vi, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	make_default_rust_backend_config,
	make_default_ts_backend_config,
	rust_default_capabilities,
	to_daemon_token_dir,
	ts_default_capabilities,
	TS_BACKEND_LOG_LEVEL
} from '#lib/testing/cross_backend/default_backend_configs.ts';
import { SPINE_CROSS_SUITE_BACKEND_ERRORS } from '#lib/testing/cross_backend/backend_log.ts';
import {
	build_test_backend_paths,
	default_test_backend_paths
} from '#lib/testing/cross_backend/build_test_backend_paths.ts';
import {
	REFERENCE_POLICY_CAPABILITIES,
	in_process_capabilities,
	to_reference_spine_capabilities,
	type ConsumerCapabilities,
	type FamilyDefaultCapabilities
} from '#lib/testing/cross_backend/capabilities.ts';
import {
	CONSUMER_TESTING_BACKDOOR_METHODS,
	PRESENCE_TESTING_BACKDOOR_METHODS,
	REFERENCE_TESTING_BACKDOOR_METHODS,
	ROOM_TESTING_BACKDOOR_METHODS,
	TESTING_BACKDOOR_METHODS,
	TESTING_GATE_BACKDOOR_METHODS
} from '#lib/testing/cross_backend/spine_surface_constants.ts';
import {
	ts_spine_bun_backend_config,
	ts_spine_node_backend_config
} from '#lib/testing/cross_backend/ts_spine_backend_config.ts';
import { rust_spine_stub_backend_config } from '#lib/testing/cross_backend/rust_spine_stub_backend_config.ts';

const make = (daemon_token_path?: string) =>
	make_default_rust_backend_config({
		name: 'daemon_token_dir_probe',
		port: 1,
		start_command: ['true'],
		database_url: 'postgres://localhost/x',
		capabilities: {
			...in_process_capabilities,
			...rust_default_capabilities,
			testing_backdoors: []
		},
		daemon_token_dir_env: 'PROBE_DAEMON_TOKEN_DIR',
		...(daemon_token_path === undefined ? {} : { bootstrap_overrides: { daemon_token_path } })
	});

describe('to_daemon_token_dir', () => {
	test('is the {dir} of a {dir}/run/daemon_token path', () => {
		assert.strictEqual(to_daemon_token_dir('/tmp/x/run/daemon_token'), '/tmp/x');
	});

	test('throws for a path in another layout', () => {
		for (const path of ['/tmp/x/daemon_token', '/tmp/x/run/token', '/tmp/x/var/daemon_token']) {
			assert.throws(() => to_daemon_token_dir(path), /\{dir\}\/run\/daemon_token/);
		}
	});
});

describe('default tmpdir', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	/** The default-path TS and Rust configs for backend `name`, built from `cwd`. */
	const tokens_from = (cwd: string, name: string): Array<string> => {
		vi.spyOn(process, 'cwd').mockReturnValue(cwd);
		const shared = { name, port: 1, start_command: ['true'] };
		return [
			make_default_rust_backend_config({
				...shared,
				database_url: 'postgres://localhost/x',
				capabilities: {
					...in_process_capabilities,
					...rust_default_capabilities,
					testing_backdoors: []
				}
			}),
			make_default_ts_backend_config({
				...shared,
				capabilities: {
					...in_process_capabilities,
					...ts_default_capabilities,
					testing_backdoors: []
				}
			})
		].map((config) => config.bootstrap.token_path);
	};

	test('is namespaced by the running repo, so one backend name in two repos never collides', () => {
		const [cord_rust, cord_ts] = tokens_from('/home/dev/cord', 'rust');
		const [dotted_rust, dotted_ts] = tokens_from('/home/dev/example.org', 'rust');
		assert.strictEqual(cord_rust, join(tmpdir(), 'cord_rust', 'bootstrap', 'bootstrap_token'));
		assert.strictEqual(cord_ts, cord_rust);
		assert.strictEqual(
			dotted_rust,
			join(tmpdir(), 'example.org_rust', 'bootstrap', 'bootstrap_token')
		);
		assert.strictEqual(dotted_ts, dotted_rust);
	});

	test('an explicit prefix is taken as given', () => {
		vi.spyOn(process, 'cwd').mockReturnValue('/home/dev/fuz_forge');
		assert.strictEqual(
			build_test_backend_paths('fuz_forge_cross_rust').root,
			join(tmpdir(), 'fuz_forge_cross_rust')
		);
	});
});

describe('TS backend log level', () => {
	const make_ts = (extra_env?: Record<string, string>) =>
		make_default_ts_backend_config({
			name: 'log_level_probe',
			port: 1,
			start_command: ['true'],
			capabilities: {
				...in_process_capabilities,
				...ts_default_capabilities,
				testing_backdoors: []
			},
			...(extra_env === undefined ? {} : { extra_env })
		});

	/**
	 * The default level of a `Logger` built in a child spawned as `spawn_backend`
	 * spawns it, whose root configures fuz_util's logging from its env as the
	 * spine test binaries' roots do.
	 */
	const child_logger_level = (env: Record<string, string>): string => {
		const result = spawnSync(
			process.execPath,
			[
				'--input-type=module',
				'-e',
				"import {Logger, configure_log_from_env} from '@fuzdev/fuz_util/log.js'; configure_log_from_env(process.env, {}); process.stdout.write(new Logger('x').level);"
			],
			{ env: { ...process.env, ...env }, encoding: 'utf-8' }
		);
		assert.strictEqual(result.status, 0, result.stderr);
		return result.stdout;
	};

	test('the env sets every `Logger` in the spawned binary to the level', () => {
		const { env } = make_ts();
		assert.strictEqual(env.PUBLIC_LOG_LEVEL, TS_BACKEND_LOG_LEVEL);
		assert.strictEqual(child_logger_level(env), TS_BACKEND_LOG_LEVEL);
	});

	test('the backend log defaults under the temp root, with the shipped allowances, and can be turned off', () => {
		const { log } = make_ts();
		assert.ok(log);
		assert.strictEqual(
			log.path,
			join(default_test_backend_paths('log_level_probe').root, 'backend.log')
		);
		assert.deepStrictEqual(log.allow_errors, SPINE_CROSS_SUITE_BACKEND_ERRORS);
		const extra = { pattern: 'mine', reason: 'my suite provokes it' };
		const with_extra = make_default_ts_backend_config({
			name: 'log_level_probe',
			port: 1,
			start_command: ['true'],
			capabilities: {
				...in_process_capabilities,
				...ts_default_capabilities,
				testing_backdoors: []
			},
			log_allow_errors: [extra]
		});
		assert.deepStrictEqual(with_extra.log?.allow_errors, [
			...SPINE_CROSS_SUITE_BACKEND_ERRORS,
			extra
		]);
		const off = make_default_ts_backend_config({
			name: 'log_level_probe',
			port: 1,
			start_command: ['true'],
			capabilities: {
				...in_process_capabilities,
				...ts_default_capabilities,
				testing_backdoors: []
			},
			log_path: null
		});
		assert.strictEqual(off.log, undefined);
	});

	test('extra_env overrides it', () => {
		assert.strictEqual(make_ts({ PUBLIC_LOG_LEVEL: 'debug' }).env.PUBLIC_LOG_LEVEL, 'debug');
	});
});

describe('daemon_token_dir_env', () => {
	test('names the directory that puts the token at the default path', () => {
		const config = make();
		const paths = default_test_backend_paths('daemon_token_dir_probe');
		assert.strictEqual(config.bootstrap.daemon_token_path, paths.daemon_token_path);
		assert.strictEqual(config.env.PROBE_DAEMON_TOKEN_DIR, paths.root);
	});

	test('follows an overridden daemon_token_path', () => {
		const config = make('/elsewhere/app/run/daemon_token');
		assert.strictEqual(config.env.PROBE_DAEMON_TOKEN_DIR, '/elsewhere/app');
	});

	test('throws on an override in another layout', () => {
		assert.throws(() => make('/elsewhere/token.json'));
	});
});

describe('testing_backdoors has no family default', () => {
	/** Every mount flag, stated, as a config spreading a family default must. */
	const mount_flags = {
		ws: false,
		sse: false,
		cell_crud: false,
		cell_relations: false,
		fact_serving: false,
		fact_serving_admin_hash: false,
		ready: false,
		peer_request: false,
		ws_account_actions: false,
		ws_role_gated: false
	} as const;
	const options = {
		name: 'backdoor_declaration_probe',
		port: 1,
		start_command: ['true'],
		database_url: 'postgres://localhost/x'
	};

	test('a config states it, and only known backdoors', () => {
		const config = make_default_rust_backend_config({
			...options,
			capabilities: {
				...rust_default_capabilities,
				...mount_flags,
				testing_backdoors: ['_testing_reset', '_testing_drain_effects']
			}
		});
		assert.deepStrictEqual(config.capabilities.testing_backdoors, [
			'_testing_reset',
			'_testing_drain_effects'
		]);
		make_default_rust_backend_config({
			...options,
			// @ts-expect-error - a config leaving the backdoor list out fails typecheck
			capabilities: { ...rust_default_capabilities, ...mount_flags }
		});
		make_default_rust_backend_config({
			...options,
			capabilities: {
				...rust_default_capabilities,
				...mount_flags,
				// @ts-expect-error - a consumer seam is not a known backdoor
				testing_backdoors: ['_testing_app_invite_expire']
			}
		});
	});

	test('the family defaults carry none', () => {
		assert.ok(!('testing_backdoors' in rust_default_capabilities));
		assert.ok(!('testing_backdoors' in ts_default_capabilities));
		const family: FamilyDefaultCapabilities = {
			...ts_default_capabilities,
			// @ts-expect-error - a family default can't carry the backdoor list
			testing_backdoors: []
		};
		assert.ok(family);
	});
});

describe('reference policies are the spine’s', () => {
	const options = {
		name: 'reference_policy_probe',
		port: 1,
		start_command: ['true'],
		database_url: 'postgres://localhost/x'
	};
	const declared: ConsumerCapabilities = {
		...in_process_capabilities,
		...rust_default_capabilities,
		testing_backdoors: ['_testing_reset', '_testing_drain_effects']
	};

	test('a consumer config has every reference policy false', () => {
		const config = make_default_rust_backend_config({ ...options, capabilities: declared });
		for (const flag of REFERENCE_POLICY_CAPABILITIES) {
			assert.strictEqual(config.capabilities[flag], false, flag);
		}
		const ts_config = make_default_ts_backend_config({
			...options,
			capabilities: {
				...in_process_capabilities,
				...ts_default_capabilities,
				testing_backdoors: []
			}
		});
		for (const flag of REFERENCE_POLICY_CAPABILITIES) {
			assert.strictEqual(ts_config.capabilities[flag], false, flag);
		}
	});

	test('a consumer can’t declare one, nor a reference-spine backdoor', () => {
		make_default_rust_backend_config({
			...options,
			capabilities: {
				...declared,
				// @ts-expect-error - a reference policy is no consumer's to declare
				rooms: false
			}
		});
		make_default_rust_backend_config({
			...options,
			capabilities: {
				...declared,
				// @ts-expect-error - a reference-spine backdoor is no consumer's to declare
				testing_backdoors: ['_testing_reset', '_testing_room_evict']
			}
		});
		const family: FamilyDefaultCapabilities = {
			...rust_default_capabilities,
			// @ts-expect-error - a family default can't carry a reference policy
			presence: false
		};
		assert.ok(family);
	});

	test('a reference spine has every one true, and the reference backdoors besides', () => {
		const reference = to_reference_spine_capabilities(declared);
		for (const flag of REFERENCE_POLICY_CAPABILITIES) {
			assert.strictEqual(reference[flag], true, flag);
		}
		assert.deepStrictEqual(reference.testing_backdoors, [
			'_testing_reset',
			'_testing_drain_effects',
			...REFERENCE_TESTING_BACKDOOR_METHODS
		]);
	});

	test('the reference presets have every one true, and every reference backdoor', () => {
		const presets = {
			ts_spine_node: ts_spine_node_backend_config({ name: 'p', port: 1 }),
			ts_spine_bun: ts_spine_bun_backend_config({ name: 'p', port: 1 }),
			rust_spine_stub: rust_spine_stub_backend_config({
				binary_path: 'stub',
				database_url: 'postgres://x/y'
			})
		};
		for (const [name, { capabilities }] of Object.entries(presets)) {
			for (const flag of REFERENCE_POLICY_CAPABILITIES) {
				assert.strictEqual(capabilities[flag], true, `${name}: ${flag}`);
			}
			for (const method of REFERENCE_TESTING_BACKDOOR_METHODS) {
				assert.include(capabilities.testing_backdoors, method, `${name}: ${method}`);
			}
		}
	});

	test('the consumer and reference backdoor lists split the known ones', () => {
		assert.deepStrictEqual(
			[...CONSUMER_TESTING_BACKDOOR_METHODS, ...REFERENCE_TESTING_BACKDOOR_METHODS],
			[...TESTING_BACKDOOR_METHODS]
		);
		assert.deepStrictEqual(
			[...REFERENCE_TESTING_BACKDOOR_METHODS].sort(),
			[
				...ROOM_TESTING_BACKDOOR_METHODS,
				...PRESENCE_TESTING_BACKDOOR_METHODS,
				...TESTING_GATE_BACKDOOR_METHODS
			].sort()
		);
	});
});
