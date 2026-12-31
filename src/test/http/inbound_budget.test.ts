/**
 * Tests for inbound_budget - the in-flight budgets on inbound JSON.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';

import {
	assert_inbound_cap_fits_process_budget,
	inbound_bytes_budget_per_connection,
	inbound_charge,
	inbound_charge_max,
	INBOUND_BYTES_BUDGET_PER_CONNECTION_MIN,
	INBOUND_BYTES_BUDGET_PER_PROCESS,
	InboundBytesBudget,
	JSON_TOKEN_HEAP_BYTES,
	MAX_JSON_TOKENS
} from '#lib/http/inbound_budget.ts';
import { DEFAULT_WS_MAX_MESSAGE_BYTES } from '#lib/actions/transports.ts';

// the default HTTP body cap and WS message cap, 1 MiB on both spines
const DEFAULT_BODY_LIMIT_BYTES = 1024 * 1024;

describe('the constants', () => {
	test('hold the Rust spine values', () => {
		assert.strictEqual(MAX_JSON_TOKENS, 16_384);
		assert.strictEqual(JSON_TOKEN_HEAP_BYTES, 256);
		assert.strictEqual(INBOUND_BYTES_BUDGET_PER_CONNECTION_MIN, 16 * 1024 * 1024);
		assert.strictEqual(INBOUND_BYTES_BUDGET_PER_PROCESS, 128 * 1024 * 1024);
	});

	test('a message at the default cap fits an idle socket, and a socket fits the process', () => {
		assert.strictEqual(DEFAULT_WS_MAX_MESSAGE_BYTES, DEFAULT_BODY_LIMIT_BYTES);
		assert.isAtMost(
			inbound_charge_max(DEFAULT_BODY_LIMIT_BYTES),
			INBOUND_BYTES_BUDGET_PER_CONNECTION_MIN
		);
		assert.isAtMost(INBOUND_BYTES_BUDGET_PER_CONNECTION_MIN, INBOUND_BYTES_BUDGET_PER_PROCESS);
	});
});

describe('inbound_charge', () => {
	test('is the text plus the token estimate', () => {
		assert.strictEqual(inbound_charge(10, 3), 10 + 3 * 256);
		assert.strictEqual(inbound_charge_max(100), 100 + 100 * 256);
		assert.strictEqual(
			inbound_charge_max(DEFAULT_BODY_LIMIT_BYTES),
			1024 * 1024 + MAX_JSON_TOKENS * 256
		);
	});
});

describe('inbound_bytes_budget_per_connection', () => {
	test('is the floor up to the cap whose worst charge reaches it, and that worst charge past it', () => {
		assert.strictEqual(
			inbound_bytes_budget_per_connection(DEFAULT_BODY_LIMIT_BYTES),
			INBOUND_BYTES_BUDGET_PER_CONNECTION_MIN
		);
		const large = 16 * 1024 * 1024;
		assert.strictEqual(
			inbound_bytes_budget_per_connection(large),
			large + MAX_JSON_TOKENS * JSON_TOKEN_HEAP_BYTES
		);
		assert.isAtMost(inbound_bytes_budget_per_connection(large), INBOUND_BYTES_BUDGET_PER_PROCESS);
	});
});

describe('assert_inbound_cap_fits_process_budget', () => {
	test('admits a cap whose worst charge fits the process budget', () => {
		assert_inbound_cap_fits_process_budget(DEFAULT_BODY_LIMIT_BYTES, 'cap');
		const fits = INBOUND_BYTES_BUDGET_PER_PROCESS - MAX_JSON_TOKENS * JSON_TOKEN_HEAP_BYTES;
		assert_inbound_cap_fits_process_budget(fits, 'cap');
	});

	test('throws on a cap one byte past it', () => {
		const over = INBOUND_BYTES_BUDGET_PER_PROCESS - MAX_JSON_TOKENS * JSON_TOKEN_HEAP_BYTES + 1;
		assert.throws(
			() => assert_inbound_cap_fits_process_budget(over, 'the cap'),
			/the cap: .* past the process's in-flight budget/
		);
	});
});

describe('InboundBytesBudget', () => {
	test('charges, refuses past what is left, and credits on release', () => {
		const budget = new InboundBytesBudget();
		const held = budget.try_charge(INBOUND_BYTES_BUDGET_PER_PROCESS - 10);
		assert.ok(held);
		assert.strictEqual(budget.available, 10);
		assert.isNull(budget.try_charge(11));
		const small = budget.try_charge(10);
		assert.ok(small, 'fits exactly');
		assert.strictEqual(budget.available, 0);
		assert.isNull(budget.try_charge(1));
		// a zero charge always fits
		assert.ok(budget.try_charge(0));
		small.release();
		held.release();
		assert.strictEqual(budget.available, INBOUND_BYTES_BUDGET_PER_PROCESS);
	});

	test('a release credits once', () => {
		const budget = new InboundBytesBudget();
		const held = budget.try_charge(100);
		assert.ok(held);
		held.release();
		held.release();
		assert.strictEqual(budget.available, INBOUND_BYTES_BUDGET_PER_PROCESS);
	});

	test('a charge grows by what fits, and is released whole', () => {
		const budget = new InboundBytesBudget();
		const held = budget.try_charge(INBOUND_BYTES_BUDGET_PER_PROCESS - 10);
		assert.ok(held);
		assert.isTrue(held.try_grow(0));
		assert.isTrue(held.try_grow(4));
		assert.strictEqual(budget.available, 6);
		for (const more of [7, -1, Number.NaN]) {
			assert.isFalse(held.try_grow(more), String(more));
			assert.strictEqual(budget.available, 6);
		}
		assert.isTrue(held.try_grow(6));
		held.release();
		assert.strictEqual(budget.available, INBOUND_BYTES_BUDGET_PER_PROCESS);
		assert.isFalse(held.try_grow(1), 'a released charge holds nothing more');
		assert.strictEqual(budget.available, INBOUND_BYTES_BUDGET_PER_PROCESS);
	});

	test('never holds more than the whole budget, nor a malformed charge', () => {
		const budget = new InboundBytesBudget();
		assert.isNull(budget.try_charge(INBOUND_BYTES_BUDGET_PER_PROCESS + 1));
		assert.isNull(budget.try_charge(Number.POSITIVE_INFINITY));
		assert.isNull(budget.try_charge(Number.NaN));
		assert.isNull(budget.try_charge(-1));
		assert.strictEqual(budget.available, INBOUND_BYTES_BUDGET_PER_PROCESS);
	});
});
