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
import { is } from '@fuzdev/fuz_schema/schema.ts';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';
import { Logger } from '@fuzdev/fuz_util/log.ts';
import { wait } from '@fuzdev/fuz_util/async.ts';

import { ConnectionRegistry } from '#lib/actions/connection_registry.ts';
import {
	PRESENCE_SET_IDS_MAX,
	PresenceAdmitInput,
	PresenceEndInput,
	all_presence_action_specs,
	presence_notification_action_specs,
	to_presence_action_specs
} from '#lib/actions/presence_action_specs.ts';
import {
	create_presence_actions,
	queue_presence_evict,
	queue_presence_publish,
	queue_presence_withdraw,
	to_presence_jsonrpc_error,
	type PresenceAuthorize,
	type PresenceAuthorizeInput,
	type PresenceVerdict
} from '#lib/actions/presence_actions.ts';
import { PresenceRegistry, type PresenceError } from '#lib/actions/presence_registry.ts';
import type { ActionContext } from '#lib/actions/action_types.ts';
import { JSONRPC_ERROR_CODES, ThrownJsonrpcError } from '#lib/http/jsonrpc_errors.ts';
import {
	dispatch_with_post_commit_rollback,
	flush_post_commit_effects,
	is_post_commit_effects_sealed,
	transaction_with_post_commit_rollback
} from '#lib/http/pending_effects.ts';
import { expect_logged_error } from '#lib/testing/logged_errors.ts';
import { TransactionCommitError, type Db } from '#lib/db/db.ts';
import { create_uuid, type Uuid } from '#lib/primitive_schemas.ts';
import { create_fake_ws } from '#lib/testing/ws_round_trip.ts';
import { create_test_identity } from './connection_identity_helpers.ts';

const log = new Logger('test', { level: 'off' });

/** A request's queue with the logger `queue_presence_evict` reports on. */
const with_log = (ctx: { post_commit_effects: Array<() => void | Promise<void>> }) => ({
	post_commit_effects: ctx.post_commit_effects,
	log
});

describe('the presence specs', () => {
	test('are WS verbs with their gates, and the notifications are named', () => {
		assert.deepStrictEqual(
			all_presence_action_specs.map((s) => s.method),
			['presence_watch', 'presence_unwatch', 'presence_hold', 'presence_release']
		);
		for (const spec of all_presence_action_specs) {
			const admits = spec.method === 'presence_watch' || spec.method === 'presence_hold';
			assert.strictEqual(spec.side_effects, false, spec.method);
			// the verbs that admit take a session only, as declared
			assert.deepStrictEqual(
				spec.auth,
				admits
					? { account: 'required', actor: 'required', credential_types: ['session'] }
					: { account: 'required', actor: 'required' },
				spec.method
			);
			assert.strictEqual(
				(spec as { rate_limit?: string }).rate_limit,
				admits ? 'account' : undefined,
				spec.method
			);
		}
		// omitted, the specs as declared; null widens watch and hold to any
		assert.deepStrictEqual(to_presence_action_specs(), [...all_presence_action_specs]);
		for (const spec of to_presence_action_specs({ admit_credential_types: null })) {
			assert.isUndefined(
				(spec.auth as { credential_types?: unknown }).credential_types,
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

describe('the batch bound and to_presence_jsonrpc_error', () => {
	test('a batch is bounded in the input schemas, repeats included', () => {
		for (const input of [PresenceAdmitInput, PresenceEndInput]) {
			const copies = (n: number) => ({ set_ids: Array<string>(n).fill('a') });
			assert.ok(is(input, copies(PRESENCE_SET_IDS_MAX)));
			assert.ok(!is(input, copies(PRESENCE_SET_IDS_MAX + 1)));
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

	// the family's lists as one: that each verb declares what it throws isn't checked
	test('the verbs together declare exactly the reasons to_presence_jsonrpc_error gives', () => {
		// a `Record`, so the compiler refuses a `PresenceError` this leaves out
		const presence_errors: Record<PresenceError, true> = {
			connection_closed: true,
			watch_limit: true,
			hold_limit: true
		};
		const answered = new Set<string>();
		for (const error of Object.keys(presence_errors) as Array<PresenceError>) {
			// answered `request_cancelled`, a standard error with no reason
			if (error === 'connection_closed') continue;
			const { reason } = to_presence_jsonrpc_error(error).data as { reason: string };
			assert.isString(reason, error);
			answered.add(reason);
		}
		const declared = new Set(
			all_presence_action_specs.flatMap((spec) =>
				'error_reasons' in spec ? spec.error_reasons : []
			)
		);
		assert.deepStrictEqual([...declared].sort(), [...answered].sort());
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
	const setup = () => {
		const connections = new ConnectionRegistry({ log: null });
		const registry = new PresenceRegistry(connections, {
			max_watches_per_connection: 3,
			max_holds_per_connection: 3
		});
		const batch = create_batch_authorize();
		const actions = create_presence_actions({ registry, authorize: batch.authorize });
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

	test("the registry's bounds refuse whole, with their reasons", async () => {
		const { registry, connect, run } = setup();
		const a = connect();
		const on_a = { id: a.id, signal: a.controller.signal };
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
		const refused = run('presence_hold', ['short:x', 'ok:g:y'], {
			id: a.id,
			signal: a.controller.signal
		});
		await assert_thrown(refused, JSONRPC_ERROR_CODES.internal_error);
		// the text of any unexpected failure, with the cause in the log alone
		const error = await refused.then(
			() => null,
			(thrown: Error) => thrown
		);
		assert.strictEqual(error?.message, 'internal server error');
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
		await wait();
		request.abort();
		batch.release();
		await assert_thrown(held, JSONRPC_ERROR_CODES.request_cancelled);
		assert.isNull(registry.snapshot('ok:g:x'));

		const b = connect();
		const watched = run('presence_watch', ['ok:g:y'], {
			id: b.id,
			signal: new AbortController().signal
		});
		await wait();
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
		await wait();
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
		await wait();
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
		queue: (ctx: {
			post_commit_effects: Array<() => void | Promise<void>>;
		}) => void | Promise<void>,
		outcome: 'commit' | 'commit_failed' | 'throw'
	): Promise<void> => {
		const post_commit_effects: Array<() => void | Promise<void>> = [];
		try {
			await dispatch_with_post_commit_rollback(post_commit_effects, async () => {
				await queue({ post_commit_effects });
				if (outcome === 'commit_failed') {
					throw new TransactionCommitError({ cause: new Error('connection lost') });
				}
				if (outcome === 'throw') throw new Error('handler boom');
			});
		} catch {
			// the dispatcher answers the error; the flush still runs
		}
		await flush_post_commit_effects(post_commit_effects, log);
	};

	test('a commit and a failed commit step end the holds; a handler throw does not', async () => {
		for (const make of [
			(r: PresenceRegistry) => (ctx: { post_commit_effects: Array<() => void | Promise<void>> }) =>
				queue_presence_evict(with_log(ctx), r, {
					fence: ['group'],
					targets: [{ kind: 'set', set_id: 'group' }],
					reason: 'closed'
				}),
			(r: PresenceRegistry, actor_id: Uuid) =>
				(ctx: { post_commit_effects: Array<() => void | Promise<void>> }) =>
					queue_presence_withdraw(ctx, r, actor_id, ['group'])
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

describe('the publish fence through the effect queue', () => {
	type Effects = Array<() => void | Promise<void>>;
	interface Ctx {
		post_commit_effects: Effects;
	}

	/** A registry, a set, and two watchers of it: one a removal takes out, one who stays. */
	const fenced = (registry_class: typeof PresenceRegistry = PresenceRegistry) => {
		const connections = new ConnectionRegistry({ log: null });
		const registry = new registry_class(connections);
		const watcher = () => {
			const fake = create_fake_ws();
			const id = connections.add_connection(
				fake.ws,
				create_test_identity({ account_id: create_uuid() }),
				new AbortController()
			);
			const actor_id = create_uuid();
			const pending = registry.reserve_watches(id, actor_id, ['group']);
			assert.ok(pending.ok);
			assert.ok(registry.admit_watches(pending.value.map((p) => ({ pending: p }))).ok);
			let read = fake.sends.length;
			/** The methods sent to this watcher since the last read. */
			const methods = async (): Promise<Array<string>> => {
				await wait();
				const fresh = fake.sends.slice(read);
				read = fake.sends.length;
				return fresh.map((text) => (JSON.parse(text) as { method: string }).method);
			};
			return { actor_id, methods };
		};
		const gone = watcher();
		const stays = watcher();
		/** Queue `gone`'s removal, fenced, as a removal does last in its transaction. */
		const queue_removal = (ctx: Ctx): Promise<void> =>
			queue_presence_evict(with_log(ctx), registry, {
				fence: ['group'],
				targets: [{ kind: 'actor_in_set', actor_id: gone.actor_id, set_id: 'group' }],
				reason: 'removed'
			});
		return { registry, gone, stays, queue_removal };
	};

	/** Dispatch a handler that runs `queue` then ends as `outcome`; what stays queued. */
	const dispatch = async (
		queue: (ctx: Ctx) => void | Promise<void>,
		outcome: 'commit' | 'commit_failed' | 'throw'
	): Promise<Effects> => {
		const post_commit_effects: Effects = [];
		try {
			await dispatch_with_post_commit_rollback(post_commit_effects, async () => {
				await queue({ post_commit_effects });
				if (outcome === 'commit_failed') {
					throw new TransactionCommitError({ cause: new Error('connection lost') });
				}
				if (outcome === 'throw') throw new Error('handler boom');
			});
		} catch {
			// the dispatcher answers the error; the flush still runs
		}
		return post_commit_effects;
	};

	/** The dispatchers' own flush. */
	const flush = (effects: Effects): Promise<void> => flush_post_commit_effects(effects, log);

	test('a publish waits out a committed fenced removal', async () => {
		const { registry, gone, stays, queue_removal } = fenced();
		const effects = await dispatch(queue_removal, 'commit');
		const publishing = registry.publish('group', 'app_event', {});
		await wait();
		assert.deepStrictEqual(await gone.methods(), [], 'the removal holds the fence');
		await flush(effects);
		assert.strictEqual(await publishing, 1);
		assert.deepStrictEqual(await gone.methods(), ['presence_watch_ended']);
		assert.deepStrictEqual(await stays.methods(), ['app_event']);
		assert.strictEqual(registry.fenced_sets, 0);
	});

	test('a handler throw releases the fence unevicted, and the waiting publish lands', async () => {
		const { registry, gone, stays, queue_removal } = fenced();
		const publishing: Array<Promise<number>> = [];
		const effects = await dispatch(async (ctx) => {
			await queue_removal(ctx);
			publishing.push(registry.publish('group', 'app_event', {}));
		}, 'throw');
		assert.deepStrictEqual(effects, [], 'the eviction is discarded');
		assert.strictEqual(await publishing[0], 2);
		assert.deepStrictEqual(await gone.methods(), ['app_event']);
		assert.deepStrictEqual(await stays.methods(), ['app_event']);
		assert.strictEqual(registry.fenced_sets, 0);
	});

	test('a failed commit step evicts, then releases; its own publish never goes out', async () => {
		const { registry, gone, stays, queue_removal } = fenced();
		const effects = await dispatch(async (ctx) => {
			await queue_removal(ctx);
			queue_presence_publish(ctx, registry, 'group', null, 'app_own', {});
		}, 'commit_failed');
		assert.strictEqual(effects.length, 1, 'only the revocation stays');
		const publishing = registry.publish('group', 'app_event', {});
		await wait();
		assert.deepStrictEqual(await stays.methods(), [], 'the removal holds the fence');
		await flush(effects);
		assert.strictEqual(await publishing, 1);
		assert.deepStrictEqual(await gone.methods(), ['presence_watch_ended']);
		assert.deepStrictEqual(await stays.methods(), ['app_event']);
		assert.strictEqual(registry.fenced_sets, 0);
	});

	test('a throwing eviction still releases its fences', async () => {
		class ThrowingRegistry extends PresenceRegistry {
			override evict(): never {
				throw new Error('evict boom');
			}
		}
		const { registry, gone, queue_removal } = fenced(ThrowingRegistry);
		const effects = await dispatch(queue_removal, 'commit');
		const publishing = registry.publish('group', 'app_event', {});
		expect_logged_error('evict boom');
		await flush(effects);
		assert.strictEqual(await publishing, 2, 'released, the publish lands');
		assert.deepStrictEqual(await gone.methods(), ['app_event']);
		assert.strictEqual(registry.fenced_sets, 0);
	});

	test('a removal publishing to its own set lands after its eviction, whichever it queued first', async () => {
		for (const publish_first of [true, false]) {
			const { registry, gone, stays, queue_removal } = fenced();
			const publish = (ctx: Ctx) =>
				queue_presence_publish(ctx, registry, 'group', null, 'app_own', {});
			const effects = await dispatch(async (ctx) => {
				if (publish_first) publish(ctx);
				await queue_removal(ctx);
				if (!publish_first) publish(ctx);
			}, 'commit');
			await flush(effects);
			assert.deepStrictEqual(await gone.methods(), ['presence_watch_ended']);
			assert.deepStrictEqual(await stays.methods(), ['app_own']);
		}
	});

	test('a second fence of a set in one request throws instead of waiting on itself', async () => {
		const { registry, queue_removal } = fenced();
		const ctx: Ctx = { post_commit_effects: [] };
		await queue_removal(ctx);
		await assert_rejects(() => queue_removal(ctx), /already fences "group"/);
		// nothing more was queued or fenced; another request may fence it after
		assert.strictEqual(ctx.post_commit_effects.length, 1);
		await flush(ctx.post_commit_effects);
		assert.strictEqual(registry.fenced_sets, 0);
		const next: Ctx = { post_commit_effects: [] };
		await queue_removal(next);
		await flush(next.post_commit_effects);
		assert.strictEqual(registry.fenced_sets, 0);
	});

	test('an unawaited call that outlives its flushed request evicts at once, releases, and logs', async () => {
		const { registry, gone, queue_removal } = fenced();
		const ctx: Ctx = { post_commit_effects: [] };
		expect_logged_error('the request settled before its fences were held');
		// the bug: called without an await, then the request settles and flushes
		const stranded = queue_removal(ctx);
		await flush(ctx.post_commit_effects);
		assert.isTrue(is_post_commit_effects_sealed(ctx.post_commit_effects));
		await stranded; // resolves: nothing awaits it in the bug, so it never rejects
		assert.deepStrictEqual(ctx.post_commit_effects, [], 'nothing queued on a sealed queue');
		assert.deepStrictEqual(await gone.methods(), ['presence_watch_ended'], 'evicted at once');
		assert.strictEqual(registry.fenced_sets, 0);
		// a later fence of the set is granted at once
		const later = await registry.fence('group');
		later.release();
	});

	test("an unawaited call outliving its request's throw evicts at once, releases, and logs", async () => {
		const { registry, gone, queue_removal } = fenced();
		// another request's removal holds the set, so the stranded call's fence
		// comes only after its own request has thrown
		const ahead = await registry.fence('group');
		let stranded: Promise<void> | null = null;
		const effects = await dispatch((ctx) => {
			stranded = queue_removal(ctx);
		}, 'throw');
		assert.isTrue(is_post_commit_effects_sealed(effects), 'the dispatch sealed it');
		expect_logged_error('the request settled before its fences were held');
		ahead.release();
		await stranded!;
		assert.deepStrictEqual(effects, []);
		assert.deepStrictEqual(await gone.methods(), ['presence_watch_ended'], 'evicted at once');
		assert.strictEqual(registry.fenced_sets, 0);
	});

	test('a throwing eviction in the sealed branch still resolves, releases, and logs both errors', async () => {
		class ThrowingRegistry extends PresenceRegistry {
			override evict(): never {
				throw new Error('evict boom');
			}
		}
		const { registry, queue_removal } = fenced(ThrowingRegistry);
		const ctx: Ctx = { post_commit_effects: [] };
		expect_logged_error('eviction failed after the request settled');
		expect_logged_error('the request settled before its fences were held');
		const stranded = queue_removal(ctx);
		await flush(ctx.post_commit_effects);
		await stranded; // resolves: an unawaited call must never reject
		assert.deepStrictEqual(ctx.post_commit_effects, []);
		assert.strictEqual(registry.fenced_sets, 0);
		const later = await registry.fence('group');
		later.release();
	});

	test("a rolled-back inner transaction's fence leaves the record, so its retry fences again", async () => {
		const { registry, gone, queue_removal } = fenced();
		const db = { transaction: (fn: (tx: Db) => Promise<unknown>) => fn(db) } as unknown as Db;
		const ctx = { db, pending_effects: [], post_commit_effects: [] as Effects };
		await assert_rejects(
			() =>
				transaction_with_post_commit_rollback(ctx, async (tx_ctx) => {
					await queue_removal(tx_ctx);
					throw new Error('inner boom');
				}),
			/inner boom/
		);
		assert.isFalse(is_post_commit_effects_sealed(ctx.post_commit_effects), 'the request goes on');
		assert.strictEqual(registry.fenced_sets, 0, 'released by the discard');
		// the retry, in a fresh transaction of the same request
		await queue_removal(ctx);
		assert.strictEqual(ctx.post_commit_effects.length, 1);
		await flush(ctx.post_commit_effects);
		assert.deepStrictEqual(await gone.methods(), ['presence_watch_ended']);
		assert.strictEqual(registry.fenced_sets, 0);
	});

	test('fences go in set-id order, so removals naming them in either order never wait on each other', async () => {
		const { registry } = fenced();
		const rounds = Array.from({ length: 50 }, async (_, i) => {
			const effects = await dispatch(
				(ctx) =>
					queue_presence_evict(with_log(ctx), registry, {
						fence: i % 2 === 0 ? ['a', 'b', 'a'] : ['b', 'a'],
						targets: [],
						reason: 'removed'
					}),
				'commit'
			);
			await wait();
			await flush(effects);
		});
		await Promise.all(rounds);
		assert.strictEqual(registry.fenced_sets, 0);
	});

	test('a queued publish runs on a commit, narrowed to its audience; a throw sends nothing', async () => {
		const { registry, gone, stays } = fenced();
		const queue = (ctx: Ctx) =>
			queue_presence_publish(ctx, registry, 'group', new Set([gone.actor_id]), 'app_event', {});
		await flush(await dispatch(queue, 'throw'));
		await flush(await dispatch(queue, 'commit'));
		assert.deepStrictEqual(await gone.methods(), ['app_event']);
		assert.deepStrictEqual(await stays.methods(), []);
	});

	test('one withdrawal spans its sets, and nothing to do queues nothing', async () => {
		const connections = new ConnectionRegistry({ log: null });
		const registry = new PresenceRegistry(connections);
		const id = connections.add_connection(
			create_fake_ws().ws,
			create_test_identity({ account_id: create_uuid() }),
			new AbortController()
		);
		const actor_id = create_uuid();
		const pending = registry.reserve_holds(id, actor_id, ['a', 'b']);
		assert.ok(pending.ok);
		assert.ok(registry.admit_holds(pending.value.map((p) => ({ pending: p }))).ok);
		const ctx: Ctx = { post_commit_effects: [] };
		queue_presence_withdraw(ctx, registry, actor_id, ['a', 'b']);
		assert.strictEqual(ctx.post_commit_effects.length, 1);
		await flush(ctx.post_commit_effects);
		assert.isNull(registry.snapshot('a'));
		assert.isNull(registry.snapshot('b'));

		const empty: Ctx = { post_commit_effects: [] };
		queue_presence_withdraw(empty, registry, actor_id, []);
		await queue_presence_evict(with_log(empty), registry, {
			fence: [],
			targets: [],
			reason: 'removed'
		});
		assert.deepStrictEqual(empty.post_commit_effects, []);
		// fences alone still queue their release, which a throw runs as its discard
		const effects = await dispatch(
			(ctx) =>
				queue_presence_evict(with_log(ctx), registry, {
					fence: ['a'],
					targets: [],
					reason: 'removed'
				}),
			'throw'
		);
		assert.deepStrictEqual(effects, []);
		assert.strictEqual(registry.fenced_sets, 0);
	});
});
