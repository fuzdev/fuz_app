/**
 * Tests for `with_legible_setup_failure` — what it writes and throws for a
 * failed setup.
 *
 * @module
 */

import { describe, test, assert, vi, beforeEach, afterEach } from 'vitest';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';

import { with_legible_setup_failure } from '#lib/testing/cross_backend/legible_setup_failure.ts';

describe('with_legible_setup_failure', () => {
	let written: Array<string>;

	beforeEach(() => {
		written = [];
		vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
			written.push(String(chunk));
			return true;
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	test('passes the arguments in and the result out', async () => {
		const setup = with_legible_setup_failure('x', async (a: number, b: number) => a + b);
		assert.strictEqual(await setup(1, 2), 3);
		assert.deepStrictEqual(written, []);
	});

	test('writes and throws the label and the cause chain, with no stack to map', async () => {
		const setup = with_legible_setup_failure('x', async () => {
			throw new Error('outer', { cause: new Error('inner', { cause: 'root' }) });
		});
		const error = await assert_rejects(() => setup());
		const message = 'x global setup failed: outer\n  caused by: inner\n  caused by: "root"';
		assert.strictEqual(error.message, message);
		assert.strictEqual(error.stack, message);
		assert.deepStrictEqual(written, [`${message}\n`]);
	});

	test('a cause JSON has no form for is still reported, under the error it caused', async () => {
		const circular: Record<string, unknown> = {};
		circular.self = circular;
		for (const cause of [circular, 1n, Symbol('s'), () => 1]) {
			written.length = 0;
			const setup = with_legible_setup_failure('x', async () => {
				throw new Error('port taken', { cause });
			});
			const error = await assert_rejects(() => setup());
			assert.match(error.message, /^x global setup failed: port taken\n {2}caused by: ./);
			assert.strictEqual(error.stack, error.message);
			assert.deepStrictEqual(written, [`${error.message}\n`]);
		}
	});

	test('a setup that rejects with undefined still reports a value', async () => {
		// eslint-disable-next-line prefer-promise-reject-errors, @typescript-eslint/prefer-promise-reject-errors
		const setup = with_legible_setup_failure('x', () => Promise.reject(undefined));
		const error = await assert_rejects(() => setup());
		assert.strictEqual(error.message, 'x global setup failed: undefined');
		assert.deepStrictEqual(written, [`${error.message}\n`]);
	});

	test('a failure an inner wrapper reported passes through once', async () => {
		const inner = with_legible_setup_failure('inner', async () => {
			throw new Error('boom');
		});
		const error = await assert_rejects(() => with_legible_setup_failure('outer', inner)());
		assert.strictEqual(error.message, 'inner global setup failed: boom');
		assert.lengthOf(written, 1);
	});
});
