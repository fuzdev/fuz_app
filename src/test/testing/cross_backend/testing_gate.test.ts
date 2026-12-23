/**
 * The test authorizers' gate: a key's split, and parking, waiting, and
 * releasing.
 *
 * @module
 */

import { assert, test, vi } from 'vitest';
import { parse } from '@fuzdev/fuz_schema/schema.ts';

import { JSONRPC_ERROR_CODES } from '#lib/http/jsonrpc_errors.ts';
import {
	ERROR_TESTING_GATE_WAIT_TIMEOUT,
	TESTING_GATE_WAIT_TIMEOUT_MS,
	TestingGate,
	split_testing_gate_key
} from '#lib/testing/cross_backend/testing_gate.ts';
import { TestingGateInput } from '#lib/testing/cross_backend/testing_reset_actions.ts';

test('a gated key splits into its name and its rest', () => {
	const rows: Array<[string, { name: string; rest: string } | null]> = [
		['gate:g1:open:a', { name: 'g1', rest: 'open:a' }],
		['gate:g1:', { name: 'g1', rest: '' }],
		['gate:g1:gate:g2:open:a', { name: 'g1', rest: 'gate:g2:open:a' }],
		['gate::open:a', null],
		['gate:g1', null],
		['gate:', null],
		['open:a', null],
		['gates:g1:open:a', null]
	];
	for (const [key, expected] of rows) {
		assert.deepStrictEqual(split_testing_gate_key(key), expected, key);
	}
});

test('the gate input is strict', () => {
	assert.ok(parse(TestingGateInput, { gate: 'g1', op: 'wait' }).ok);
	assert.ok(parse(TestingGateInput, { gate: 'g1', op: 'release' }).ok);
	for (const input of [
		{ gate: '', op: 'wait' },
		{ gate: 'a:b', op: 'wait' },
		{ gate: 'g1', op: 'open' },
		{ gate: 'g1' },
		{ op: 'wait' },
		{ gate: 'g1', op: 'wait', x: 1 },
		{ gate: 1, op: 'wait' },
		null
	]) {
		assert.ok(!parse(TestingGateInput, input).ok, JSON.stringify(input));
	}
});

test('a release frees what is parked then, and a wait answers once one parks', async () => {
	const gate = new TestingGate();
	const waited = gate.wait('g1');
	let first_done = false;
	const first = gate.park('g1').then(() => {
		first_done = true;
	});
	assert.strictEqual(await waited, 1);
	assert.strictEqual(await gate.wait('g1'), 1);
	const second = gate.park('g1');
	// another gate is apart
	const other = gate.park('g2');
	assert.strictEqual(gate.parked('g1'), 2);
	assert.strictEqual(gate.release('g1'), 2);
	await Promise.all([first, second]);
	assert.ok(first_done);
	assert.strictEqual(gate.parked('g1'), 0);
	assert.strictEqual(gate.release('g1'), 0);
	assert.strictEqual(gate.parked('g2'), 1);
	gate.release_all();
	await other;
	assert.strictEqual(gate.parked('g2'), 0);
});

test('a wait outlasts a request released as it parks, answering for the next one', async () => {
	const gate = new TestingGate();
	const waited = gate.wait('g1');
	const first = gate.park('g1');
	assert.strictEqual(gate.release('g1'), 1);
	await first;
	// past every microtask the first wake queued, so an early answer would be in
	await new Promise((resolve) => setTimeout(resolve, 0));
	const second = gate.park('g1');
	assert.strictEqual(await waited, 1);
	gate.release_all();
	await second;
});

test('a wait whose one request is gone refuses by its first deadline', async () => {
	vi.useFakeTimers();
	try {
		const gate = new TestingGate();
		const waited = gate.wait('g1').then(
			(parked) => assert.fail(`expected a timeout, got ${parked}`),
			(error: unknown) => error
		);
		await vi.advanceTimersByTimeAsync(TESTING_GATE_WAIT_TIMEOUT_MS - 1);
		const parked = gate.park('g1');
		gate.release('g1');
		await parked;
		await vi.advanceTimersByTimeAsync(1);
		const error = (await waited) as { data?: { reason?: unknown } };
		assert.strictEqual(error.data?.reason, ERROR_TESTING_GATE_WAIT_TIMEOUT);
	} finally {
		vi.useRealTimers();
	}
});

test('a wait with nothing parked refuses as a timeout', async () => {
	vi.useFakeTimers();
	try {
		const gate = new TestingGate();
		const waited = gate.wait('g1').then(
			() => assert.fail('expected a timeout'),
			(error: unknown) => error
		);
		await vi.advanceTimersByTimeAsync(TESTING_GATE_WAIT_TIMEOUT_MS);
		const error = (await waited) as { code?: unknown; data?: { reason?: unknown } };
		assert.strictEqual(error.code, JSONRPC_ERROR_CODES.timeout);
		assert.strictEqual(error.data?.reason, ERROR_TESTING_GATE_WAIT_TIMEOUT);
		// the timed-out wait is forgotten: a park later answers no stale waiter
		const parked = gate.park('g1');
		assert.strictEqual(gate.release('g1'), 1);
		await parked;
	} finally {
		vi.useRealTimers();
	}
});
