/**
 * The per-method budgets of `PerformActionDeps.action_method_rate_limiters`,
 * driven through `perform_action` directly: a budget stacks on its spec's
 * class limiter, is keyed as that class keys (the client IP's /64 for
 * `'ip'`, the account for `'account'` and `'mutation'`), is checked after
 * the class limiters, and a refusal on any axis records nothing on the
 * others. The refusal is the class refusal's 429.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';
import { literal, object, void as fuz_void } from '@fuzdev/fuz_schema/schema.ts';
import { Logger } from '@fuzdev/fuz_util/log.ts';

import { perform_action, type PerformActionDeps } from '#lib/actions/perform_action.ts';
import { noop_notification_sender } from '#lib/actions/notification_sender.ts';
import type { RequestResponseActionSpec } from '#lib/actions/action_spec.ts';
import { RateLimiter, type RateLimitKey } from '#lib/rate_limiter.ts';
import { rate_limit_ip_key } from '#lib/http/ip_canonical.ts';
import { JSONRPC_ERROR_CODES } from '#lib/http/jsonrpc_errors.ts';
import { create_stub_db } from '#lib/testing/stubs.ts';
import { create_test_actor, create_test_context } from '#lib/testing/entities.ts';
import { create_test_resolved_auth } from '#lib/testing/resolved_auth.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';

const log = new Logger('[method-rate-limit-test]', { level: 'off' });

const make_limiter = (max_attempts: number): RateLimiter =>
	new RateLimiter({ max_attempts, window_ms: 60_000, cleanup_interval_ms: 0, max_keys: null });

const make_spec = (method: string, rate_limit: RateLimitKey): RequestResponseActionSpec => ({
	method,
	kind: 'request_response',
	initiator: 'frontend',
	auth:
		rate_limit === 'ip'
			? { account: 'optional', actor: 'none' }
			: { account: 'required', actor: 'none' },
	side_effects: false,
	input: fuz_void,
	output: object({ ok: literal(true) }),
	async: true,
	description: `test — ${rate_limit}-class method`,
	rate_limit
});

const IP_SPEC = make_spec('thing_ip', 'ip');
const OTHER_IP_SPEC = make_spec('thing_ip_other', 'ip');
const MUTATION_SPEC = make_spec('thing_mutation', 'mutation');
const ACCOUNT_SPEC = make_spec('thing_account', 'account');
const BOTH_SPEC = make_spec('thing_both', 'both');

const second_account_context = () => {
	const base = create_test_context();
	return {
		...base,
		account: { ...base.account, id: 'acc_2' as Uuid, username: 'beta' },
		actor: create_test_actor({ id: 'act_2', account_id: 'acc_2' })
	};
};

interface Limiters {
	ip?: RateLimiter;
	account?: RateLimiter;
	mutation?: RateLimiter;
	methods?: Record<string, RateLimiter>;
}

const deps_for = (limiters: Limiters): PerformActionDeps => ({
	record_role_snapshot_refusal: null,
	db: create_stub_db(),
	pending_effects: [],
	post_commit_effects: [],
	log,
	notification_sender: noop_notification_sender,
	action_ip_rate_limiter: limiters.ip ?? null,
	action_account_rate_limiter: limiters.account ?? null,
	action_mutation_rate_limiter: limiters.mutation ?? null,
	action_method_rate_limiters: new Map(Object.entries(limiters.methods ?? {}))
});

/** Dispatch `spec` anonymously from `client_ip`. */
const call_anonymous = (
	spec: RequestResponseActionSpec,
	deps: PerformActionDeps,
	client_ip = '198.51.100.7'
) =>
	perform_action(
		{
			action: { spec, handler: () => ({ ok: true as const }) },
			raw_params: undefined,
			request_id: 1,
			credential: null,
			client_ip,
			signal: new AbortController().signal,
			notify: () => {},
			preset: { request_context: null }
		},
		deps
	);

/** Dispatch `spec` as `context`'s account from `client_ip`. */
const call_as = (
	spec: RequestResponseActionSpec,
	deps: PerformActionDeps,
	context = create_test_context(),
	client_ip = '198.51.100.7'
) =>
	perform_action(
		{
			action: { spec, handler: () => ({ ok: true as const }) },
			raw_params: undefined,
			request_id: 1,
			credential: create_test_resolved_auth({
				credential_type: 'session',
				account: context.account
			}),
			client_ip,
			signal: new AbortController().signal,
			notify: () => {},
			preset: { request_context: context }
		},
		deps
	);

/** The attempts `limiter` has recorded against `key`. */
const used = (limiter: RateLimiter, key: string, max_attempts: number): number =>
	max_attempts - limiter.check(key).remaining;

describe('an ip-class method budget', () => {
	test('refuses past its own cap while the class budget has room', async () => {
		const deps = deps_for({ ip: make_limiter(100), methods: { thing_ip: make_limiter(2) } });
		for (let i = 0; i < 2; i++) {
			assert.strictEqual((await call_anonymous(IP_SPEC, deps)).kind, 'ok', `call ${i}`);
		}
		const refused = await call_anonymous(IP_SPEC, deps);
		assert(refused.kind === 'error');
		assert.strictEqual(refused.status, 429);
		assert.strictEqual(refused.error.code, JSONRPC_ERROR_CODES.rate_limited);
		// another ip method shares the class budget, not this one
		assert.strictEqual((await call_anonymous(OTHER_IP_SPEC, deps)).kind, 'ok');
	});

	test('applies with the class limiter off', async () => {
		const deps = deps_for({ methods: { thing_ip: make_limiter(1) } });
		assert.strictEqual((await call_anonymous(IP_SPEC, deps)).kind, 'ok');
		assert.strictEqual((await call_anonymous(IP_SPEC, deps)).kind, 'error');
	});

	test('keys an IPv6 client by its /64', async () => {
		const deps = deps_for({ methods: { thing_ip: make_limiter(1) } });
		assert.strictEqual((await call_anonymous(IP_SPEC, deps, '2001:db8:1:2::1')).kind, 'ok');
		// the same /64, another host: the same budget
		assert.strictEqual((await call_anonymous(IP_SPEC, deps, '2001:db8:1:2:ffff::9')).kind, 'error');
		// another /64: its own budget
		assert.strictEqual((await call_anonymous(IP_SPEC, deps, '2001:db8:1:3::1')).kind, 'ok');
	});

	test('keys an authenticated caller by IP too, not by account', async () => {
		const deps = deps_for({ methods: { thing_ip: make_limiter(1) } });
		assert.strictEqual((await call_as(IP_SPEC, deps, create_test_context())).kind, 'ok');
		// another account from the same address draws on the same budget
		assert.strictEqual((await call_as(IP_SPEC, deps, second_account_context())).kind, 'error');
	});
});

describe('an account-keyed method budget', () => {
	test('keys a mutation-class method by account, whatever the address', async () => {
		const deps = deps_for({
			mutation: make_limiter(100),
			methods: { thing_mutation: make_limiter(1) }
		});
		const a = create_test_context();
		assert.strictEqual((await call_as(MUTATION_SPEC, deps, a, '198.51.100.1')).kind, 'ok');
		assert.strictEqual((await call_as(MUTATION_SPEC, deps, a, '203.0.113.9')).kind, 'error');
		assert.strictEqual(
			(await call_as(MUTATION_SPEC, deps, second_account_context(), '198.51.100.1')).kind,
			'ok'
		);
	});

	test('keys an account-class method by account', async () => {
		const deps = deps_for({
			account: make_limiter(100),
			methods: { thing_account: make_limiter(1) }
		});
		assert.strictEqual((await call_as(ACCOUNT_SPEC, deps)).kind, 'ok');
		assert.strictEqual((await call_as(ACCOUNT_SPEC, deps)).kind, 'error');
		assert.strictEqual((await call_as(ACCOUNT_SPEC, deps, second_account_context())).kind, 'ok');
	});
});

test("a direct caller's budget on a 'both' spec keys the IP bucket, as the Rust twin does", async () => {
	// assembly refuses this pairing; only a direct caller reaches it
	const method = make_limiter(1);
	const deps = deps_for({ methods: { thing_both: method } });
	assert.strictEqual((await call_as(BOTH_SPEC, deps, create_test_context())).kind, 'ok');
	assert.strictEqual(used(method, rate_limit_ip_key('198.51.100.7'), 1), 1);
	// another account from the same address draws on the same budget
	assert.strictEqual((await call_as(BOTH_SPEC, deps, second_account_context())).kind, 'error');
	// the same account from another address has its own
	assert.strictEqual(
		(await call_as(BOTH_SPEC, deps, create_test_context(), '203.0.113.9')).kind,
		'ok'
	);
});

describe('order and recording', () => {
	const IP = '198.51.100.7';
	const ip_key = rate_limit_ip_key(IP);

	test('a class refusal charges no method budget', async () => {
		const class_ip = make_limiter(1);
		const method = make_limiter(5);
		const deps = deps_for({ ip: class_ip, methods: { thing_ip: method } });
		assert.strictEqual((await call_anonymous(IP_SPEC, deps, IP)).kind, 'ok');
		for (let i = 0; i < 3; i++) {
			assert.strictEqual((await call_anonymous(IP_SPEC, deps, IP)).kind, 'error');
		}
		assert.strictEqual(used(method, ip_key, 5), 1);
	});

	test('a method refusal charges no class budget', async () => {
		const class_ip = make_limiter(10);
		const method = make_limiter(1);
		const deps = deps_for({ ip: class_ip, methods: { thing_ip: method } });
		assert.strictEqual((await call_anonymous(IP_SPEC, deps, IP)).kind, 'ok');
		for (let i = 0; i < 3; i++) {
			assert.strictEqual((await call_anonymous(IP_SPEC, deps, IP)).kind, 'error');
		}
		assert.strictEqual(used(class_ip, ip_key, 10), 1);
	});

	test('a method refusal on an account-keyed spec charges no class budget', async () => {
		const mutation = make_limiter(10);
		const method = make_limiter(1);
		const deps = deps_for({ mutation, methods: { thing_mutation: method } });
		const context = create_test_context();
		assert.strictEqual((await call_as(MUTATION_SPEC, deps, context)).kind, 'ok');
		assert.strictEqual((await call_as(MUTATION_SPEC, deps, context)).kind, 'error');
		assert.strictEqual(used(mutation, context.account.id, 10), 1);
	});

	test('when every axis passes, every axis records', async () => {
		const class_ip = make_limiter(10);
		const method = make_limiter(10);
		const deps = deps_for({ ip: class_ip, methods: { thing_ip: method } });
		for (let i = 0; i < 3; i++) await call_anonymous(IP_SPEC, deps, IP);
		assert.strictEqual(used(class_ip, ip_key, 10), 3);
		assert.strictEqual(used(method, ip_key, 10), 3);
	});

	test('the class refusal answers first when both are exhausted', async () => {
		const class_ip = make_limiter(1);
		const method = make_limiter(1);
		const deps = deps_for({ ip: class_ip, methods: { thing_ip: method } });
		await call_anonymous(IP_SPEC, deps, IP);
		// both exhausted: the refusal comes from the class limiter, so neither
		// records again
		assert.strictEqual((await call_anonymous(IP_SPEC, deps, IP)).kind, 'error');
		assert.strictEqual(used(class_ip, ip_key, 1), 1);
		assert.strictEqual(used(method, ip_key, 1), 1);
	});
});

test('a method refusal answers exactly as a class refusal does', async () => {
	const by_class = deps_for({ ip: make_limiter(1) });
	const by_method = deps_for({ methods: { thing_ip: make_limiter(1) } });
	await call_anonymous(IP_SPEC, by_class);
	await call_anonymous(IP_SPEC, by_method);
	const class_refusal = await call_anonymous(IP_SPEC, by_class);
	const method_refusal = await call_anonymous(IP_SPEC, by_method);
	assert(class_refusal.kind === 'error' && method_refusal.kind === 'error');
	assert.strictEqual(method_refusal.status, class_refusal.status);
	assert.strictEqual(method_refusal.status, 429);
	assert.deepEqual(
		{ ...method_refusal.error, data: Object.keys(method_refusal.error.data as object) },
		{ ...class_refusal.error, data: Object.keys(class_refusal.error.data as object) }
	);
	assert.strictEqual(
		typeof (method_refusal.error.data as { retry_after: unknown }).retry_after,
		'number'
	);
});

test('a spec with no class ignores a budget under its name', async () => {
	// assembly refuses this pairing; the gate itself never charges a classless spec
	const classless: RequestResponseActionSpec = { ...IP_SPEC };
	delete classless.rate_limit;
	const method = make_limiter(1);
	const deps = deps_for({ methods: { thing_ip: method } });
	for (let i = 0; i < 3; i++) {
		assert.strictEqual((await call_anonymous(classless, deps)).kind, 'ok');
	}
});

test('a void-input spec is still charged ahead of validation', async () => {
	// `fuz_void` input with junk params is a 400, yet the budget was charged first
	const deps = deps_for({ methods: { thing_ip: make_limiter(1) } });
	const junk = (params: unknown) =>
		perform_action(
			{
				action: { spec: IP_SPEC, handler: () => ({ ok: true as const }) },
				raw_params: params,
				request_id: 1,
				credential: null,
				client_ip: '198.51.100.7',
				signal: new AbortController().signal,
				notify: () => {},
				preset: { request_context: null }
			},
			deps
		);
	const first = await junk({ unexpected: true });
	assert(first.kind === 'error');
	assert.strictEqual(first.error.code, JSONRPC_ERROR_CODES.invalid_params);
	const second = await junk({ unexpected: true });
	assert(second.kind === 'error');
	assert.strictEqual(second.error.code, JSONRPC_ERROR_CODES.rate_limited);
});
