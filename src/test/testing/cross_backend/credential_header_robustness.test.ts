/**
 * Tests that the credential-header robustness suite's control-character case
 * can fail: run against a stand-in backend that lets any daemon token through,
 * and against one that refuses it.
 *
 * @module
 */

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, assert, describe, test, TestRunner, type RunnerTask } from 'vitest';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';

import { DAEMON_TOKEN_HEADER } from '#lib/auth/daemon_token.ts';
import { describe_credential_header_robustness_cross_tests } from '#lib/testing/cross_backend/credential_header_robustness.ts';

import { probe_registration } from '../collection_test_helpers.ts';

let admits_any_token = false;

// answers as the spine does: 401 to an anonymous caller, and to a valid daemon
// token 200 for `account_verify` and 400 for an unconfirmed `account_purge`
const server = createServer((req, res) => {
	let body = '';
	req.on('data', (chunk) => (body += chunk));
	req.on('end', () => {
		const authenticated =
			admits_any_token && req.headers[DAEMON_TOKEN_HEADER.toLowerCase()] !== undefined;
		const { method } = JSON.parse(body) as { method: string };
		res.statusCode = !authenticated ? 401 : method === 'account_verify' ? 200 : 400;
		res.end('{}');
	});
});
// listening before the suite is collected, since it takes its URL then
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
afterAll(() => new Promise((resolve) => server.close(resolve)));

probe_registration('collected and not run', () =>
	describe_credential_header_robustness_cross_tests({
		base_url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	})
);

/** Run the suite's control-character case, as collected in `task`. */
const run_control_char_case = async (task: RunnerTask): Promise<void> => {
	const find = (parent: RunnerTask): RunnerTask | undefined => {
		if (parent.type === 'test') {
			return parent.name.startsWith('control-char-injected') ? parent : undefined;
		}
		for (const child of parent.tasks) {
			const found = find(child);
			if (found) return found;
		}
		return undefined;
	};
	const found = find(task);
	assert.ok(found?.type === 'test', 'the suite registers its control-character case');
	await TestRunner.getTestFn(found)();
};

describe('the control-character case', () => {
	test('fails on a backend that authenticates the garbage token', async ({ task }) => {
		admits_any_token = true;
		await assert_rejects(
			() => run_control_char_case(task.file),
			/CRLF header-split: a malformed credential header must never authenticate \(got 200\)/
		);
	});

	test('passes on a backend that refuses it', async ({ task }) => {
		admits_any_token = false;
		await run_control_char_case(task.file);
	});
});
