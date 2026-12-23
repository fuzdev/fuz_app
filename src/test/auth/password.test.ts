/**
 * Tests for backend_password.ts - Argon2id password hashing.
 *
 * @module
 */

import { describe, assert, test } from 'vitest';
import { is } from '@fuzdev/fuz_schema/schema.ts';

import { hash } from '@node-rs/argon2';

import {
	DUMMY_HASH,
	WorkGate,
	argon2_permit_count,
	has_production_params,
	hash_password,
	verify_password,
	verify_dummy
} from '#lib/auth/password_argon2.ts';
import {
	ServiceUnavailableError,
	is_service_unavailable_error
} from '#lib/http/service_unavailable.ts';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';
import {
	PASSWORD_LENGTH_MIN,
	PASSWORD_LENGTH_MAX,
	Password,
	PasswordProvided
} from '#lib/auth/password.ts';

/**
 * The PHC prefix production hashes carry: algorithm, version and cost, spelled
 * out rather than read off either constant so a drift of one fails. Twin of the
 * Rust `PRODUCTION_PREFIX`.
 */
const PRODUCTION_PREFIX = '$argon2id$v=19$m=19456,t=2,p=1$';

/** A PHC tail: a 16-byte salt and a 32-byte digest, as unpadded base64. */
const PHC_TAIL = /^[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/;

describe('production parameters', () => {
	test('a hash carries the pinned parameters and lengths', async () => {
		const hashed = await hash_password('pinned-parameters-Qm4');
		assert.ok(hashed.startsWith(PRODUCTION_PREFIX), hashed);
		assert.match(hashed.slice(PRODUCTION_PREFIX.length), PHC_TAIL);
	});

	test('the dummy hash carries the same, so a lookup miss costs a real verify', () => {
		assert.ok(DUMMY_HASH.startsWith(PRODUCTION_PREFIX), DUMMY_HASH);
		assert.match(DUMMY_HASH.slice(PRODUCTION_PREFIX.length), PHC_TAIL);
	});
});

describe('hash_password', () => {
	test('returns an Argon2id hash string', async () => {
		const hashed = await hash_password('test_password_123');
		assert.ok(hashed.startsWith('$argon2id$'));
	});

	test('produces different hashes for the same password', async () => {
		const hash1 = await hash_password('test_password_123');
		const hash2 = await hash_password('test_password_123');
		assert.notStrictEqual(hash1, hash2);
	});

	test('produces different hashes for different passwords', async () => {
		const hash1 = await hash_password('password_one_12');
		const hash2 = await hash_password('password_two_12');
		assert.notStrictEqual(hash1, hash2);
	});
});

describe('verify_password', () => {
	test('returns true for matching password', async () => {
		const hashed = await hash_password('correct_password');
		assert.strictEqual(await verify_password('correct_password', hashed), true);
	});

	test('returns false for wrong password', async () => {
		const hashed = await hash_password('correct_password');
		assert.strictEqual(await verify_password('wrong_password_!', hashed), false);
	});

	test('returns false for invalid hash', async () => {
		assert.strictEqual(await verify_password('any_password_!!', 'not-a-valid-hash'), false);
	});

	test('returns false for empty hash', async () => {
		assert.strictEqual(await verify_password('any_password_!!', ''), false);
	});
});

describe('verify_dummy', () => {
	test('always returns false', async () => {
		assert.strictEqual(await verify_dummy('any_password_!!'), false);
	});

	test('always returns false on repeated calls', async () => {
		assert.strictEqual(await verify_dummy('another_password'), false);
		assert.strictEqual(await verify_dummy('yet_another_pass'), false);
	});

	test('takes measurable time (not a no-op)', async () => {
		// verify_dummy must do real Argon2 work for timing attack resistance
		const start = performance.now();
		await verify_dummy('timing_test_password');
		const elapsed = performance.now() - start;
		assert.ok(
			elapsed > 1,
			`verify_dummy completed in ${elapsed.toFixed(1)}ms — should take >1ms for Argon2`
		);
	});
});

describe('PASSWORD_LENGTH_MIN', () => {
	test('is 12 per OWASP recommendation', () => {
		assert.strictEqual(PASSWORD_LENGTH_MIN, 12);
	});
});

describe('PASSWORD_LENGTH_MAX', () => {
	test('is 300 to cap hashing cost against DoS', () => {
		assert.strictEqual(PASSWORD_LENGTH_MAX, 300);
	});
});

describe('Password schema', () => {
	test('accepts valid password at minimum length', () => {
		assert.ok(is(Password, 'a'.repeat(PASSWORD_LENGTH_MIN)));
	});

	test('accepts valid password at maximum length', () => {
		assert.ok(is(Password, 'a'.repeat(PASSWORD_LENGTH_MAX)));
	});

	test('rejects password below minimum length', () => {
		assert.ok(!is(Password, 'a'.repeat(PASSWORD_LENGTH_MIN - 1)));
	});

	test('rejects password above maximum length', () => {
		assert.ok(!is(Password, 'a'.repeat(PASSWORD_LENGTH_MAX + 1)));
	});

	test('rejects empty string', () => {
		assert.ok(!is(Password, ''));
	});
});

describe('PasswordProvided schema', () => {
	test('accepts single character (minimal validation for login)', () => {
		assert.ok(is(PasswordProvided, 'a'));
	});

	test('accepts password at maximum length', () => {
		assert.ok(is(PasswordProvided, 'a'.repeat(PASSWORD_LENGTH_MAX)));
	});

	test('rejects empty string', () => {
		assert.ok(!is(PasswordProvided, ''));
	});

	test('rejects password above maximum length', () => {
		assert.ok(!is(PasswordProvided, 'a'.repeat(PASSWORD_LENGTH_MAX + 1)));
	});
});

describe('WorkGate', () => {
	test('a full queue refuses at once and its work never runs', async () => {
		const gate = new WorkGate(1, 1, 60_000);
		let release_held!: () => void;
		const held = gate.run(() => new Promise<void>((r) => (release_held = r)));
		const waiter = gate.run(() => Promise.resolve('waited'));
		assert.strictEqual(gate.waiting, 1);
		let ran = false;
		const err = await assert_rejects(() =>
			gate.run(() => {
				ran = true;
				return Promise.resolve();
			})
		);
		assert.ok(err instanceof ServiceUnavailableError);
		assert.ok(is_service_unavailable_error(err));
		assert.ok(!ran);
		release_held();
		await held;
		assert.strictEqual(await waiter, 'waited');
		assert.strictEqual(gate.waiting, 0);
	});

	test('a wait past its bound is refused and leaves the waiters', async () => {
		const gate = new WorkGate(1, 4, 20);
		let release_held!: () => void;
		const held = gate.run(() => new Promise<void>((r) => (release_held = r)));
		const err = await assert_rejects(() => gate.run(() => Promise.resolve()));
		assert.ok(err instanceof ServiceUnavailableError);
		assert.strictEqual(gate.waiting, 0);
		release_held();
		await held;
		assert.strictEqual(await gate.run(() => Promise.resolve(1)), 1);
	});

	test('a permit is released when the work throws', async () => {
		const gate = new WorkGate(1, 0, 60_000);
		await assert_rejects(() => gate.run(() => Promise.reject(new Error('boom'))));
		assert.strictEqual(await gate.run(() => Promise.resolve(2)), 2);
	});
});

describe('stored hash parameters', () => {
	test('the dummy hash and a fresh hash name the production parameters', async () => {
		assert.ok(has_production_params(DUMMY_HASH));
		assert.ok(has_production_params(await hash_password('production-params-Qm4')));
		// the parameter order is the encoder's, not part of the rule
		assert.ok(has_production_params(DUMMY_HASH.replace('m=19456,t=2,p=1', 'p=1,t=2,m=19456')));
	});

	test('a stored hash off the production parameters is refused', async () => {
		const password = 'off-parameters-Qm4';
		// the binding's default algorithm is Argon2id
		const weak = await hash(password, { memoryCost: 8, timeCost: 1, parallelism: 1 });
		assert.ok(weak.startsWith('$argon2id$v=19$m=8,t=1,p=1$'), weak);
		assert.ok(!has_production_params(weak));
		assert.ok(!(await verify_password(password, weak)), 'the right password on a weak hash');
		for (const off of [
			DUMMY_HASH.replace('m=19456', 'm=4194304'),
			DUMMY_HASH.replace('$argon2id$', '$argon2i$'),
			DUMMY_HASH.replace('$v=19$', '$v=16$'),
			DUMMY_HASH.replace('m=19456,t=2,p=1', 'm=19456,t=2,p=1,keyid=AA'),
			DUMMY_HASH.replace('m=19456,t=2,p=1', 'm=19456,m=19456,p=1'),
			DUMMY_HASH.slice(0, -1),
			'x'
		]) {
			assert.ok(!has_production_params(off), off);
		}
	});
});

describe('argon2_permit_count', () => {
	test('one per core, less than the libuv pool, at least one', () => {
		assert.strictEqual(argon2_permit_count(2), 2);
		assert.strictEqual(argon2_permit_count(16), 3);
		assert.strictEqual(argon2_permit_count(16, '9'), 8);
		assert.strictEqual(argon2_permit_count(4, '9'), 4);
		assert.strictEqual(argon2_permit_count(16, '1'), 1);
	});

	// what libuv makes of each: `atoi` as unsigned, 0 as 1, at most 1024
	const pools: Array<[value: string, permits: number]> = [
		['', 1],
		['x', 1],
		['0', 1],
		['0x10', 1],
		['1e1', 1],
		['2abc', 1],
		['4.9', 3],
		[' 8', 7],
		['+8', 7],
		['-1', 1023],
		['5000', 1023]
	];
	test.each(pools)('reads a pool size of %j as libuv does', (value, permits) => {
		assert.strictEqual(argon2_permit_count(5000, value), permits);
	});
});
