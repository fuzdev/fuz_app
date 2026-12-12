/**
 * Tests for the presence verbs (`actions/presence_actions.ts`) and their wire
 * (`actions/presence_action_specs.ts`): the specs' shapes, the batch bound,
 * each refusal's code and reason, watch and hold around the authorizer — a
 * set denied or reached by an eviction absent, a repeated hold answered with
 * no read, a cancelled or socket-closed batch admitting nothing, a wrong
 * verdict count admitting none — and the revocation helpers. The twin of the
 * Rust `fuz_actions::presence` unit tests and `tests/presence_ws.rs`.
 *
 * The handlers are driven directly, with a hand-built context: a real
 * `ConnectionRegistry` holding fake sockets, and an authorizer the case
 * scripts.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';

import { ConnectionRegistry } from '#lib/actions/connection_registry.ts';
import {
	all_presence_action_specs,
	presence_notification_action_specs,
	to_presence_action_specs
} from '#lib/actions/presence_action_specs.ts';
import {
	create_presence_actions,
	queue_presence_evict,
	queue_presence_withdraw,
	to_bounded_presence_set_ids,
	to_presence_jsonrpc_error,
	type PresenceAuthorize,
	type PresenceAuthorizeInput,
	type PresenceVerdict
} from '#lib/actions/presence_actions.ts';
import { PresenceRegistry, type PresenceError } from '#lib/actions/presence_registry.ts';
import type { ActionContext } from '#lib/actions/action_types.ts';
import { JSONRPC_ERROR_CODES, ThrownJsonrpcError } from '#lib/http/jsonrpc_errors.ts';
import { dispatch_with_post_commit_rollback } from '#lib/http/pending_effects.ts';
import { TransactionCommitError } from '#lib/db/db.ts';
import { create_uuid, type Uuid } from '#lib/primitive_schemas.ts';
import { create_fake_ws } from '#lib/testing/ws_round_trip.ts';
import { create_test_identity } from './connection_identity_helpers.ts';

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('the presence specs', () => {
	test('are WS verbs with their gates, and the notifications are named', () => {
		assert.deepStrictEqual(
			all_presence_action_specs.map((s) => s.method),
			['presence_watch', 'presence_unwatch', 'presence_hold', 'presence_release']
		);
		for (const spec of all_presence_action_specs) {
			const admits = spec.method === 'presence_watch' || spec.method === 'presence_hold';
			assert.strictEqual(spec.side_effects, false, spec.method);
			assert.deepStrictEqual(spec.auth, { account: 'required', actor: 'required' }, spec.method);
			assert.strictEqual(
				(spec as { rate_limit?: string }).rate_limit,
				admits ? 'account' : undefined,
				spec.method
			);
		}
		const gated = to_presence_action_specs({ admit_credential_types: ['session'] });
		for (const spec of gated) {
			const admits = spec.method === 'presence_watch' || spec.method === 'presence_hold';
			assert.deepStrictEqual(
				(spec.auth as { credential_types?: unknown }).credential_types,
				admits ? ['session'] : undefined,
				spec.method
			);
		}
		// an empty list is refused, never read as any credential
		assert.throws(
			() => to_presence_action_specs({ admit_credential_types: [] }),
			/admit_credential_types is empty/
		);
		assert.deepStrictEqual(
			presence_notification_action_specs.map((s) => s.method),
			['presence_joined', 'presence_left', 'presence_watch_ended', 'presence_hold_lost']
		);
	});
});

describe('to_bounded_presence_set_ids and to_presence_jsonrpc_error', () => {
	test('a batch is bounded with repeats, then deduplicated in order', () => {
		assert.deepStrictEqual(to_bounded_presence_set_ids(['b', 'a', 'b', 'c'], 4), ['b', 'a', 'c']);
		try {
			to_bounded_presence_set_ids(['a', 'a', 'a'], 2);
			assert.fail('expected a refusal');
		} catch (error) {
			assert.instanceOf(error, ThrownJsonrpcError);
			assert.strictEqual(error.code, JSONRPC_ERROR_CODES.invalid_params);
			assert.deepStrictEqual(error.data, { reason: 'presence_set_ids_too_many' });
		}
	});

	test('each refusal names its code and reason', () => {
		const answer = (error: PresenceError) => {
			const thrown = to_presence_jsonrpc_error(error);
			return [thrown.code, (thrown.data as { reason?: string } | undefined)?.reason];
		};
		assert.deepStrictEqual(answer('connection_closed'), [
			JSONRPC_ERROR_CODES.request_cancelled,
			undefined
		]);
		assert.deepStrictEqual(answer('watch_limit'), [
			JSONRPC_ERROR_CODES.conflict,
			'presence_watch_limit'
		]);
		assert.deepStrictEqual(answer('hold_limit'), [
			JSONRPC_ERROR_CODES.conflict,
			'presence_hold_limit'
		]);
	});

	test('create_presence_actions checks its batch bound', () => {
		const registry = new PresenceRegistry(new ConnectionRegistry({ log: null }));
		const authorize: PresenceAuthorize = { authorize: () => [] };
		for (const max of [0, -1, 1.5]) {
			assert.throws(() =>
				create_presence_actions(
					{ registry, authorize },
					{ admit_credential_types: null, max_set_ids_per_request: max }
				)
			);
		}
	});
});

/**
 * The suite's authorizer, by each set id's prefix, one read per batch:
 * `ok:<scope>:` allowed under the scope, `zero:` allowed with a cap of 0,
 * `short:` answering one verdict too few, anything else denied. A batch
 * waits while `hold()` is set, until `release()`.
 */
const create_batch_authorize = () => {
	const reads: Array<PresenceAuthorizeInput> = [];
	let held = false;
	let release: (() => void) | null = null;
	const authorize: PresenceAuthorize = {
		authorize: async (input) => {
			reads.push(input);
			if (held) await new Promise<void>((resolve) => (release = resolve));
			const short = input.set_ids.some((s) => s.startsWith('short:'));
			return input.set_ids.slice(short ? 1 : 0).map((set_id): PresenceVerdict => {
				if (set_id.startsWith('ok:')) return { allow: true, scope: set_id.split(':')[1] };
				if (set_id.startsWith('zero:')) return { allow: true, max_present: 0 };
				return { allow: false };
			});
		}
	};
	return {
		authorize,
		reads,
		hold: () => {
			held = true;
		},
		release: () => release?.()
	};
};

describe('the presence verbs around the authorizer', () => {
	const setup = (max_set_ids_per_request = 4) => {
		const connections = new ConnectionRegistry({ log: null });
		const registry = new PresenceRegistry(connections, {
			max_watches_per_connection: 3,
			max_holds_per_connection: 3
		});
		const batch = create_batch_authorize();
		const actions = create_presence_actions(
			{ registry, authorize: batch.authorize },
			{ admit_credential_types: null, max_set_ids_per_request }
		);
		const by_method = new Map(actions.map((action) => [action.spec.method, action]));
		const connect = () => {
			const controller = new AbortController();
			const id = connections.add_connection(
				create_fake_ws().ws,
				create_test_identity({ account_id: create_uuid() }),
				controller
			);
			return { id, controller };
		};
		/** Call `method` as `actor` on `connection`, with the request's own signal. */
		const run = (
			method: string,
			set_ids: Array<string>,
			connection: { id: Uuid | undefined; signal: AbortSignal },
			actor: Uuid = create_uuid()
		): Promise<unknown> => {
			const logged: Array<unknown> = [];
			const ctx = {
				auth: { account: { id: create_uuid() }, actor: { id: actor }, role_grants: [] },
				connection_id: connection.id,
				db: {},
				signal: connection.signal,
				log: { error: (...args: Array<unknown>) => logged.push(args) }
			} as unknown as ActionContext;
			return new Promise((resolve) => resolve(by_method.get(method)!.handler({ set_ids }, ctx)));
		};
		return { registry, batch, connect, run };
	};

	const assert_thrown = async (promise: Promise<unknown>, code: number, reason?: string) => {
		try {
			await promise;
		} catch (error) {
			assert.instanceOf(error, ThrownJsonrpcError);
			assert.strictEqual(error.code, code);
			assert.strictEqual((error.data as { reason?: string } | undefined)?.reason, reason);
			return;
		}
		assert.fail('expected a refusal');
	};

	test('watch and hold answer the allowed sets, in order, each once', async () => {
		const { registry, batch, connect, run } = setup();
		const a = connect();
		const on_a = { id: a.id, signal: a.controller.signal };
		assert.deepStrictEqual(await run('presence_watch', ['ok:g:a', 'no:x', 'ok:g:a'], on_a), {
			snapshots: [{ set_id: 'ok:g:a', seq: 0, members: [] }]
		});
		assert.strictEqual(batch.reads.length, 1);
		const actor = create_uuid();
		assert.deepStrictEqual(await run('presence_hold', ['ok:g:a', 'no:x', 'zero:z'], on_a, actor), {
			set_ids: ['ok:g:a']
		});
		assert.deepStrictEqual(batch.reads[1]!.access, 'hold');
		assert.deepStrictEqual(registry.snapshot('ok:g:a')?.members, [{ actor_id: actor }]);
		// a repeat on the same connection is answered held with no read
		assert.deepStrictEqual(await run('presence_hold', ['ok:g:a'], on_a, actor), {
			set_ids: ['ok:g:a']
		});
		assert.strictEqual(batch.reads.length, 2);
		assert.deepStrictEqual(await run('presence_release', ['ok:g:a', 'ok:g:b'], on_a, actor), {
			set_ids: ['ok:g:a']
		});
		assert.deepStrictEqual(await run('presence_unwatch', ['ok:g:a', 'ok:g:b'], on_a), {
			set_ids: ['ok:g:a']
		});
		assert.isNull(registry.snapshot('ok:g:a'));
		// an empty batch reads nothing
		assert.deepStrictEqual(await run('presence_watch', [], on_a), { snapshots: [] });
		assert.strictEqual(batch.reads.length, 2);
	});

	test('the bounds refuse whole, with their reasons', async () => {
		const { registry, connect, run } = setup();
		const a = connect();
		const on_a = { id: a.id, signal: a.controller.signal };
		for (const method of all_presence_action_specs.map((s) => s.method)) {
			await assert_thrown(
				run(method, Array(5).fill('ok:g:a'), on_a),
				JSONRPC_ERROR_CODES.invalid_params,
				'presence_set_ids_too_many'
			);
		}
		await run('presence_watch', ['ok:g:a', 'ok:g:b'], on_a);
		await assert_thrown(
			run('presence_watch', ['ok:g:c', 'ok:g:d'], on_a),
			JSONRPC_ERROR_CODES.conflict,
			'presence_watch_limit'
		);
		const b = connect();
		const on_b = { id: b.id, signal: b.controller.signal };
		await run('presence_hold', ['ok:g:a', 'ok:g:b'], on_b);
		await assert_thrown(
			run('presence_hold', ['ok:g:c', 'ok:g:d'], on_b),
			JSONRPC_ERROR_CODES.conflict,
			'presence_hold_limit'
		);
		assert.isNull(registry.snapshot('ok:g:c'));
		assert.strictEqual(registry.in_flight, 0);
	});

	test('a wrong verdict count is a bug: internal_error, nothing admitted', async () => {
		const { registry, connect, run } = setup();
		const a = connect();
		await assert_thrown(
			run('presence_hold', ['short:x', 'ok:g:y'], { id: a.id, signal: a.controller.signal }),
			JSONRPC_ERROR_CODES.internal_error
		);
		assert.isNull(registry.snapshot('ok:g:y'));
		assert.strictEqual(registry.in_flight, 0);
	});

	test('a cancelled or socket-closed batch admits nothing', async () => {
		const { registry, batch, connect, run } = setup();
		const a = connect();
		const request = new AbortController();
		batch.hold();
		const held = run('presence_hold', ['ok:g:x'], {
			id: a.id,
			signal: AbortSignal.any([a.controller.signal, request.signal])
		});
		await settle();
		request.abort();
		batch.release();
		await assert_thrown(held, JSONRPC_ERROR_CODES.request_cancelled);
		assert.isNull(registry.snapshot('ok:g:x'));

		const b = connect();
		const watched = run('presence_watch', ['ok:g:y'], {
			id: b.id,
			signal: new AbortController().signal
		});
		await settle();
		b.controller.abort();
		batch.release();
		await assert_thrown(watched, JSONRPC_ERROR_CODES.request_cancelled);
		assert.isNull(registry.snapshot('ok:g:y'));
		assert.strictEqual(registry.in_flight, 0);
	});

	test('an eviction landing mid-authorizer leaves its set out', async () => {
		const { registry, batch, connect, run } = setup();
		const a = connect();
		batch.hold();
		const held = run('presence_hold', ['ok:g1:x', 'ok:g2:y'], {
			id: a.id,
			signal: a.controller.signal
		});
		await settle();
		assert.strictEqual(registry.evict({ kind: 'scope', scope: 'g1' }, 'removed').pending, 2);
		batch.release();
		assert.deepStrictEqual(await held, { set_ids: ['ok:g2:y'] });
	});

	test('a set held before the read and lost during it is left out', async () => {
		const { registry, batch, connect, run } = setup();
		const a = connect();
		const on_a = { id: a.id, signal: a.controller.signal };
		const actor = create_uuid();
		assert.deepStrictEqual(await run('presence_hold', ['ok:g1:x'], on_a, actor), {
			set_ids: ['ok:g1:x']
		});
		batch.hold();
		const held = run('presence_hold', ['ok:g1:x', 'ok:g2:y'], on_a, actor);
		await settle();
		// the set-aside `ok:g1:x` loses its hold while `ok:g2:y` is read
		assert.strictEqual(registry.withdraw(actor, 'ok:g1:x').holds, 1);
		batch.release();
		assert.deepStrictEqual(await held, { set_ids: ['ok:g2:y'] });
		assert.isFalse(registry.holds(a.id, actor, 'ok:g1:x'));
	});

	test('without a connection the verbs answer method_not_found', async () => {
		const { run } = setup();
		for (const method of all_presence_action_specs.map((s) => s.method)) {
			await assert_thrown(
				run(method, ['ok:g:a'], { id: undefined, signal: new AbortController().signal }),
				JSONRPC_ERROR_CODES.method_not_found
			);
		}
	});
});

describe('queue_presence_evict and queue_presence_withdraw', () => {
	/** A registry with one actor holding `group`, and a check that it still does. */
	const held_registry = () => {
		const connections = new ConnectionRegistry({ log: null });
		const registry = new PresenceRegistry(connections);
		const id = connections.add_connection(
			create_fake_ws().ws,
			create_test_identity({ account_id: create_uuid() }),
			new AbortController()
		);
		const actor_id = create_uuid();
		const hold = () => {
			const pending = registry.reserve_holds(id, actor_id, ['group']);
			assert.ok(pending.ok);
			assert.ok(registry.admit_holds(pending.value.map((p) => ({ pending: p }))).ok);
		};
		hold();
		const present = () => (registry.snapshot('group')?.members.length ?? 0) > 0;
		return { registry, actor_id, hold, present };
	};

	/** Dispatch a handler that runs `queue` then ends as `outcome`, and flush what stays queued. */
	const dispatch = async (
		queue: (ctx: { post_commit_effects: Array<() => void | Promise<void>> }) => void,
		outcome: 'commit' | 'commit_failed' | 'throw'
	): Promise<void> => {
		const post_commit_effects: Array<() => void | Promise<void>> = [];
		try {
			await dispatch_with_post_commit_rollback(post_commit_effects, () => {
				queue({ post_commit_effects });
				if (outcome === 'commit_failed') {
					throw new TransactionCommitError({ cause: new Error('connection lost') });
				}
				if (outcome === 'throw') throw new Error('handler boom');
			});
		} catch {
			// the dispatcher answers the error; the flush still runs
		}
		for (const fn of post_commit_effects) void fn();
	};

	test('a commit and a failed commit step end the holds; a handler throw does not', async () => {
		for (const make of [
			(r: PresenceRegistry) => (ctx: { post_commit_effects: Array<() => void | Promise<void>> }) =>
				queue_presence_evict(ctx, r, { kind: 'set', set_id: 'group' }, 'closed'),
			(r: PresenceRegistry, actor_id: Uuid) =>
				(ctx: { post_commit_effects: Array<() => void | Promise<void>> }) =>
					queue_presence_withdraw(ctx, r, actor_id, 'group')
		]) {
			const { registry, actor_id, hold, present } = held_registry();
			const queue = make(registry, actor_id);
			await dispatch(queue, 'throw');
			assert.isTrue(present(), 'a rollback ends nothing');
			await dispatch(queue, 'commit_failed');
			assert.isFalse(present(), 'a failed commit step ends the holds');
			hold();
			await dispatch(queue, 'commit');
			assert.isFalse(present(), 'a commit ends the holds');
		}
	});
});
