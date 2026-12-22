/**
 * Tests for `exit_cleanup.ts` — each runs a child process that registers
 * cleanups and ends, since what is under test is how a process ends. The
 * first goes through the two real spawners, with stand-ins for the backend and
 * for `pglet_server`.
 *
 * @module
 */

import { assert, describe, onTestFinished, test, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BackendConfig } from '#lib/testing/cross_backend/backend_config.ts';
import { in_process_capabilities } from '#lib/testing/cross_backend/capabilities.ts';

/**
 * Run `script` as a module, send `signal` once it prints `ready`, and wait for
 * its end.
 *
 * @returns the signal or code it ended with, and its other lines
 */
const run_script = (
	script: string,
	signal: NodeJS.Signals | null,
	args: ReadonlyArray<string> = []
): Promise<{ ended: string | number | null; lines: Array<string> }> =>
	new Promise((resolve, reject) => {
		const child = spawn(
			process.execPath,
			['--conditions=development', '--input-type=module', '-e', script, ...args],
			{ stdio: ['ignore', 'pipe', 'inherit'] }
		);
		onTestFinished(() => void child.kill('SIGKILL'));
		let output = '';
		let signalled = false;
		child.stdout.setEncoding('utf-8');
		child.stdout.on('data', (chunk: string) => {
			output += chunk;
			if (signal === null || signalled || !/^ready$/m.test(output)) return;
			signalled = true;
			child.kill(signal);
		});
		child.once('error', reject);
		child.once('close', (code, by) =>
			resolve({
				ended: by ?? code,
				lines: output.split('\n').filter((line) => line !== '' && line !== 'ready')
			})
		);
	});

const is_process_running = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

/** Prints the address it is given as `pglet_server` does, and stays up. */
const PGLET_STAND_IN = `#!${process.execPath}
console.log('pglet listening on 127.0.0.1:1');
setInterval(() => {}, 1000);
`;

/** Answers every request, once it has written the daemon token. */
const BACKEND_STAND_IN = `
require('node:fs').writeFileSync(process.env.TOKEN_PATH, JSON.stringify({ token: 't' }));
require('node:http').createServer((_, res) => res.end()).listen(Number(process.env.PORT), '127.0.0.1');
`;

/** Prints the pid of every process it spawned, found as its own children. */
const SPAWN_BOTH = `
import { execFileSync } from 'node:child_process';
import { spawn_backend } from '#lib/testing/cross_backend/spawn_backend.ts';
import { spawn_pglet_server } from '#lib/testing/cross_backend/test_database.ts';
const [pglet_bin, config] = process.argv.slice(1);
await spawn_pglet_server(pglet_bin);
const { child } = await spawn_backend(JSON.parse(config));
const children = execFileSync('ps', ['-o', 'pid=,comm=', '--ppid', String(process.pid)], { encoding: 'utf-8' });
const pids = children.split('\\n').filter((line) => line && !/ ps$/.test(line)).map((line) => parseInt(line, 10));
console.log(JSON.stringify({ pids, backend: child.pid }));
console.log('ready');
setInterval(() => {}, 1000);
`;

const free_port = async (): Promise<number> => {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address() as { port: number };
	await new Promise((resolve) => server.close(resolve));
	return port;
};

test('a signal stops a backend and its pglet server alike', async () => {
	const root = await mkdtemp(join(tmpdir(), 'exit_cleanup_test_'));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const pglet_bin = join(root, 'pglet_server');
	await writeFile(pglet_bin, PGLET_STAND_IN, { mode: 0o755 });
	const port = await free_port();
	const daemon_token_path = join(root, 'daemon_token');
	const config: BackendConfig = {
		name: 'exit_cleanup_stand_in',
		start_command: [process.execPath, '-e', BACKEND_STAND_IN],
		base_url: `http://127.0.0.1:${port}`,
		rpc_path: '/api/rpc',
		ws_path: '/api/ws',
		health_path: '/health',
		bootstrap_path: '/api/account/bootstrap',
		cookie_name: 'session',
		startup_timeout_ms: 5_000,
		env: { PORT: String(port), TOKEN_PATH: daemon_token_path },
		bootstrap: {
			token_path: join(root, 'bootstrap_token'),
			token: 'bootstrap_token_value',
			username: 'keeper',
			password: 'keeper_password',
			daemon_token_path
		},
		capabilities: in_process_capabilities
	};
	const { ended, lines } = await run_script(SPAWN_BOTH, 'SIGTERM', [
		pglet_bin,
		JSON.stringify(config)
	]);
	const { pids, backend } = JSON.parse(lines.at(-1)!) as { pids: Array<number>; backend: number };
	onTestFinished(() => {
		for (const pid of pids) if (is_process_running(pid)) process.kill(pid, 'SIGKILL');
	});
	assert.lengthOf(pids, 2);
	assert.include(pids, backend);
	assert.strictEqual(ended, 'SIGTERM');
	await vi.waitFor(() => assert.deepStrictEqual(pids.filter(is_process_running), []), {
		timeout: 3_000
	});
});

describe('register_exit_cleanup', () => {
	/** Registers from two instances of the module, as two projects of one vitest process may hold. */
	const script = (end: string): string => `
import { writeSync } from 'node:fs';
const { register_exit_cleanup } = await import('#lib/testing/cross_backend/exit_cleanup.ts');
const url = import.meta.resolve('#lib/testing/cross_backend/exit_cleanup.ts');
const other = await import(url + '?other');
if (other.register_exit_cleanup === register_exit_cleanup) throw new Error('one instance');
console.error = () => writeSync(1, 'logged\\n');
register_exit_cleanup(() => writeSync(1, 'first\\n'));
register_exit_cleanup(() => { throw new Error('a failed cleanup'); });
register_exit_cleanup(() => writeSync(1, 'unregistered\\n'))();
other.register_exit_cleanup(() => writeSync(1, 'last\\n'));
${end}
`;

	for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
		test(`${signal} runs every cleanup once, latest first, then ends the process by it`, async () => {
			assert.deepStrictEqual(
				await run_script(script("console.log('ready'); setInterval(() => {}, 1000);"), signal),
				{ ended: signal, lines: ['last', 'logged', 'first'] }
			);
		});
	}

	test('an exit runs every cleanup and keeps its code', async () => {
		assert.deepStrictEqual(await run_script(script('process.exit(3);'), null), {
			ended: 3,
			lines: ['last', 'logged', 'first']
		});
	});
});
