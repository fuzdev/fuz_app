/**
 * Tests for `create_audit_emitter` — resilience of the bound fire-and-forget
 * audit emitter, and when its listeners hear about a row: a failure row as
 * soon as it is written, a success row only from the request's post-commit
 * queue.
 *
 * @module
 */

import { describe, test, assert, vi, afterEach } from 'vitest';
import { wait } from '@fuzdev/fuz_util/async.ts';
import { Logger } from '@fuzdev/fuz_util/log.ts';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';

import { meta } from '@fuzdev/fuz_schema/meta.ts';
import * as s from '@fuzdev/fuz_schema/schema.ts';
import type {} from '#lib/sensitivity.ts';

import {
	create_audit_emitter,
	get_audit_success_outside_transaction,
	get_audit_write_failures,
	reset_audit_success_outside_transaction,
	reset_audit_write_failures,
	type AuditEmitter,
	type AuditEmitterContext
} from '#lib/auth/audit_emitter.ts';
import { flush_pending_effects, flush_post_commit_effects } from '#lib/http/pending_effects.ts';
import {
	get_audit_metadata_validation_failures,
	get_audit_unknown_event_type_failures,
	reset_audit_metadata_validation_failures,
	reset_audit_unknown_event_type_failures
} from '#lib/auth/audit_log_queries.ts';
import {
	create_audit_log_config,
	type AuditLogEvent,
	type AuditLogInput
} from '#lib/auth/audit_log_schema.ts';
import type { Db } from '#lib/db/db.ts';
import { create_uuid, type Uuid } from '#lib/primitive_schemas.ts';
import { expect_logged_error } from '#lib/testing/logged_errors.ts';

const log = new Logger('test', { level: 'error' });
const noop = (): void => {};

afterEach(() => {
	vi.restoreAllMocks();
});

/** A failure row — the one an `emit` writes on the pool. */
const create_input = (): AuditLogInput => ({
	event_type: 'login',
	outcome: 'failure',
	account_id: 'acct-1' as Uuid
});

/** A success row — written in the request's transaction, so `emit` needs one. */
const create_success_input = (): AuditLogInput => ({
	event_type: 'login',
	outcome: 'success',
	account_id: 'acct-1' as Uuid
});

const FAKE_EVENT: AuditLogEvent = {
	id: '00000000-0000-4000-8000-000000000001' as Uuid,
	seq: 1,
	event_type: 'login',
	outcome: 'success',
	actor_id: null,
	account_id: 'acct-1' as Uuid,
	target_account_id: null,
	target_actor_id: null,
	ip: null,
	created_at: '2025-01-01T00:00:00Z',
	metadata: null
};

/** Stub `Db` whose `query` is a configurable mock. */
const create_mock_db = (mock_query?: ReturnType<typeof vi.fn>): Db => {
	const query = mock_query ?? vi.fn(() => Promise.resolve([FAKE_EVENT]));
	return { query, query_one: vi.fn() } as any;
};

/** A mock transaction-scoped `Db`: `in_transaction` answers `true`. */
const create_mock_tx_db = (mock_query?: ReturnType<typeof vi.fn>): Db =>
	({ ...(create_mock_db(mock_query) as object), in_transaction: true }) as Db;

const create_ctx = (db: Db = create_mock_db()): AuditEmitterContext => ({
	db,
	pending_effects: [],
	post_commit_effects: []
});

/**
 * Drain both of `ctx`'s queues the way a dispatch site does once the handler
 * has returned: the eager writes, then the post-commit thunks.
 */
const flush_ctx = async (ctx: AuditEmitterContext): Promise<void> => {
	await flush_pending_effects(ctx.pending_effects, log);
	await flush_post_commit_effects(ctx.post_commit_effects, log);
};

describe('create_audit_emitter — emit', () => {
	test('does not throw when query rejects', async () => {
		expect_logged_error('audit row dropped: {"event_type":"login"');
		const db = create_mock_db(vi.fn(() => Promise.reject(new Error('DB connection lost'))));
		const audit = create_audit_emitter({ db, log, on_audit_event: noop });
		const ctx = create_ctx();
		const spy_error = vi.spyOn(console, 'error').mockImplementation(() => {});

		// should not throw
		await audit.emit(ctx, create_input());

		// wait for the rejected promise to settle
		await wait();

		assert.ok(spy_error.mock.calls.length > 0);
	});

	test('a rejected write is counted, on emit and on emit_pool', async () => {
		expect_logged_error('audit row dropped: {"event_type":"login"');
		reset_audit_write_failures();
		const db = create_mock_db(vi.fn(() => Promise.reject(new Error('DB connection lost'))));
		const audit = create_audit_emitter({ db, log, on_audit_event: noop });
		const ctx = create_ctx();
		vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			await audit.emit(ctx, create_input());
			await flush_ctx(ctx);
			assert.strictEqual(get_audit_write_failures(), 1);

			await audit.emit_pool(create_input());
			assert.strictEqual(get_audit_write_failures(), 2);
		} finally {
			reset_audit_write_failures();
		}
	});

	test('a write that lands leaves the write-failure counter alone', async () => {
		reset_audit_write_failures();
		const audit = create_audit_emitter({ db: create_mock_db(), log, on_audit_event: noop });
		const ctx = create_ctx();
		await audit.emit(ctx, create_input());
		await flush_ctx(ctx);
		await audit.emit_pool(create_input());
		assert.strictEqual(get_audit_write_failures(), 0);
	});

	test('returns immediately without awaiting the query promise', async () => {
		let resolve_query: ((value: Array<AuditLogEvent>) => void) | undefined;
		const query_promise = new Promise<Array<AuditLogEvent>>((resolve) => {
			resolve_query = resolve;
		});
		const mock_query = vi.fn(() => query_promise);
		const db = create_mock_db(mock_query);
		const audit = create_audit_emitter({ db, log, on_audit_event: noop });
		const ctx = create_ctx();

		await audit.emit(ctx, create_input());

		// query was called but its promise is still pending — function returned without awaiting
		assert.strictEqual(mock_query.mock.calls.length, 1);
		resolve_query!([FAKE_EVENT]);
	});

	test('forwards input to query_audit_log()', async () => {
		// the INSERT's `RETURNING` row — an empty answer would drop the row
		const mock_query = vi.fn(() => Promise.resolve([FAKE_EVENT]));
		const db = create_mock_db(mock_query);
		const audit = create_audit_emitter({ db, log, on_audit_event: noop });
		const ctx = create_ctx();
		const input = create_input();

		await audit.emit(ctx, input);
		await wait();

		assert.strictEqual(mock_query.mock.calls.length, 1);
		const call_args = mock_query.mock.calls[0] as unknown as Array<unknown>;
		// query_audit_log passes the SQL string as arg 0 and params as arg 1
		assert.ok(typeof call_args[0] === 'string');
		const params = call_args[1] as Array<unknown>;
		assert.strictEqual(params[0], input.event_type);
		assert.strictEqual(params[1], input.outcome);
		assert.strictEqual(params[3], input.account_id);
	});

	test('successful query produces no console.error', async () => {
		const audit = create_audit_emitter({ db: create_mock_db(), log, on_audit_event: noop });
		const ctx = create_ctx();
		const spy_error = vi.spyOn(console, 'error').mockImplementation(() => {});

		await audit.emit(ctx, create_input());

		await wait();

		assert.strictEqual(spy_error.mock.calls.length, 0);
	});

	test('pushes promise to pending_effects', async () => {
		const audit = create_audit_emitter({ db: create_mock_db(), log, on_audit_event: noop });
		const ctx = create_ctx();

		await audit.emit(ctx, create_input());

		assert.strictEqual(ctx.pending_effects.length, 1);
	});

	test('calls on_audit_event listener with inserted row after successful write', async () => {
		const received: Array<AuditLogEvent> = [];
		const audit = create_audit_emitter({
			db: create_mock_db(),
			log,
			on_audit_event: (event) => {
				received.push(event);
			}
		});
		const ctx = create_ctx();

		await audit.emit(ctx, create_input());

		await flush_ctx(ctx);

		assert.strictEqual(received.length, 1);
		assert.strictEqual(received[0]!.id, FAKE_EVENT.id);
		assert.strictEqual(received[0]!.event_type, FAKE_EVENT.event_type);
	});

	test('a success row is announced only from the post-commit queue', async () => {
		const received: Array<AuditLogEvent> = [];
		const audit = create_audit_emitter({
			db: create_mock_db(),
			log,
			on_audit_event: (event) => {
				received.push(event);
			}
		});
		const ctx = create_ctx(create_mock_tx_db());

		await audit.emit(ctx, create_success_input());

		// the write has landed in the transaction…
		assert.strictEqual(ctx.pending_effects.length, 0, 'nothing on the pool');
		await wait();
		// …but no listener has heard of it: the transaction has not committed
		assert.strictEqual(received.length, 0);
		assert.strictEqual(ctx.post_commit_effects.length, 1);

		await flush_post_commit_effects(ctx.post_commit_effects, log);
		assert.strictEqual(received.length, 1);
	});

	test('a success row with outcome omitted is post-commit too', async () => {
		const received: Array<AuditLogEvent> = [];
		const audit = create_audit_emitter({
			db: create_mock_db(),
			log,
			on_audit_event: (event) => {
				received.push(event);
			}
		});
		const ctx = create_ctx(create_mock_tx_db());

		await audit.emit(ctx, { event_type: 'logout', account_id: 'acct-1' as Uuid });
		await wait();

		assert.strictEqual(received.length, 0);
		await flush_post_commit_effects(ctx.post_commit_effects, log);
		assert.strictEqual(received.length, 1);
	});

	test('a success row is never announced when the post-commit queue is discarded', async () => {
		// a rolled-back transaction: the dispatch site truncates the queue, so
		// the row (rolled back with it) reaches no listener, and no connection
		// closes for a revocation that rolled back
		const tx_query = vi.fn(() => Promise.resolve([FAKE_EVENT]));
		const received: Array<AuditLogEvent> = [];
		const audit = create_audit_emitter({
			db: create_mock_db(),
			log,
			on_audit_event: (event) => {
				received.push(event);
			}
		});
		const ctx = create_ctx(create_mock_tx_db(tx_query));

		await audit.emit(ctx, create_success_input());
		ctx.post_commit_effects.length = 0;
		await flush_ctx(ctx);
		await wait();

		assert.strictEqual(tx_query.mock.calls.length, 1, 'written in the transaction');
		assert.strictEqual(received.length, 0);
	});

	test('a failure row is announced as soon as it is written, with no commit to wait for', async () => {
		const received: Array<AuditLogEvent> = [];
		const audit = create_audit_emitter({
			db: create_mock_db(),
			log,
			on_audit_event: (event) => {
				received.push(event);
			}
		});
		const ctx = create_ctx();

		await audit.emit(ctx, { ...create_input(), outcome: 'failure' });

		assert.strictEqual(ctx.post_commit_effects.length, 0, 'nothing is deferred');
		await flush_pending_effects(ctx.pending_effects, log);
		assert.strictEqual(received.length, 1);
	});

	test('does not call listener when query rejects', async () => {
		expect_logged_error('audit row dropped: {"event_type":"login"');
		const received: Array<AuditLogEvent> = [];
		const audit = create_audit_emitter({
			db: create_mock_db(vi.fn(() => Promise.reject(new Error('DB down')))),
			log,
			on_audit_event: (event) => {
				received.push(event);
			}
		});
		const ctx = create_ctx();
		vi.spyOn(console, 'error').mockImplementation(() => {});

		await audit.emit(ctx, create_input());

		await flush_ctx(ctx);

		assert.strictEqual(received.length, 0);
	});

	test('listener error does not break the promise chain', async () => {
		expect_logged_error('Audit log listener failed: Error: callback boom');
		const audit = create_audit_emitter({
			db: create_mock_db(),
			log,
			on_audit_event: () => {
				throw new Error('callback boom');
			}
		});
		const ctx = create_ctx();
		const spy_error = vi.spyOn(console, 'error').mockImplementation(() => {});

		await audit.emit(ctx, create_input());

		// the write settled without rejecting (fire-and-forget is resilient),
		// and the listener's throw is contained by `notify`
		assert.strictEqual(ctx.pending_effects.length, 1);
		await flush_ctx(ctx);
		// error was logged with the correct message (not "write failed")
		const error_calls = spy_error.mock.calls;
		const has_callback_error = error_calls.some((call) =>
			call.some((arg: unknown) => String(arg).includes('listener failed'))
		);
		assert.ok(has_callback_error, 'should log listener error, not write error');
	});

	test('listener error is distinguished from write error', async () => {
		expect_logged_error('Audit log listener failed: Error: callback boom');
		const audit = create_audit_emitter({
			db: create_mock_db(),
			log,
			on_audit_event: () => {
				throw new Error('callback boom');
			}
		});
		const ctx = create_ctx();
		const spy_error = vi.spyOn(console, 'error').mockImplementation(() => {});

		await audit.emit(ctx, create_input());

		await flush_ctx(ctx);

		const all_args = spy_error.mock.calls.flat().map((arg: unknown) => String(arg));
		assert.ok(
			all_args.some((msg) => msg.includes('listener failed')),
			'the listener threw, so its error was logged'
		);
		assert.ok(
			!all_args.some((msg) => msg.includes('write failed')),
			'should not say "write failed" when the callback failed'
		);
	});

	test('omitted audit_log_config defaults to BUILTIN — builtin event_type emits no drift counter bump', async () => {
		reset_audit_unknown_event_type_failures();
		reset_audit_metadata_validation_failures();
		try {
			vi.spyOn(console, 'error').mockImplementation(() => {});
			const audit = create_audit_emitter({ db: create_mock_db(), log, on_audit_event: noop });
			const ctx = create_ctx();

			await audit.emit(ctx, create_input());
			await wait();

			assert.strictEqual(get_audit_unknown_event_type_failures(), 0);
			assert.strictEqual(get_audit_metadata_validation_failures(), 0);
		} finally {
			reset_audit_unknown_event_type_failures();
			reset_audit_metadata_validation_failures();
		}
	});

	test('unknown event_type bumps unknown-event counter when audit_log_config is omitted', async () => {
		expect_logged_error("[audit_log] unknown event_type 'classroom_create'");
		reset_audit_unknown_event_type_failures();
		try {
			vi.spyOn(console, 'error').mockImplementation(() => {});
			const audit = create_audit_emitter({ db: create_mock_db(), log, on_audit_event: noop });
			const ctx = create_ctx();

			await audit.emit(ctx, {
				event_type: 'classroom_create',
				outcome: 'failure',
				metadata: { ok: true }
			});
			await wait();

			assert.strictEqual(get_audit_unknown_event_type_failures(), 1);
		} finally {
			reset_audit_unknown_event_type_failures();
		}
	});

	test('audit_log_config carrying the event_type suppresses the unknown-event counter bump', async () => {
		reset_audit_unknown_event_type_failures();
		try {
			vi.spyOn(console, 'error').mockImplementation(() => {});
			const audit_log_config = create_audit_log_config({
				extra_events: { classroom_create: null }
			});
			const audit = create_audit_emitter({
				db: create_mock_db(),
				log,
				on_audit_event: noop,
				audit_log_config
			});
			const ctx = create_ctx();

			await audit.emit(ctx, {
				event_type: 'classroom_create',
				outcome: 'failure',
				metadata: { ok: true }
			});
			await wait();

			assert.strictEqual(get_audit_unknown_event_type_failures(), 0);
		} finally {
			reset_audit_unknown_event_type_failures();
		}
	});

	test('metadata mismatch against a fuz_schema audit_log_config schema bumps the metadata counter', async () => {
		expect_logged_error("[audit_log] metadata mismatch for 'classroom_create'");
		reset_audit_metadata_validation_failures();
		try {
			vi.spyOn(console, 'error').mockImplementation(() => {});
			const audit_log_config = create_audit_log_config({
				extra_events: {
					classroom_create: s.loose_object({ classroom_id: s.string, name: s.string })
				}
			});
			const audit = create_audit_emitter({
				db: create_mock_db(),
				log,
				on_audit_event: noop,
				audit_log_config
			});
			const ctx = create_ctx();

			await audit.emit(ctx, {
				event_type: 'classroom_create',
				outcome: 'failure',
				metadata: { classroom_id: 'c1', name: 'Period 3' }
			});
			await wait();
			assert.strictEqual(get_audit_metadata_validation_failures(), 0, 'matching metadata');

			await audit.emit(ctx, {
				event_type: 'classroom_create',
				outcome: 'failure',
				metadata: { classroom_id: 42, name: 'Period 3' }
			});
			await wait();
			assert.strictEqual(get_audit_metadata_validation_failures(), 1);
		} finally {
			reset_audit_metadata_validation_failures();
		}
	});

	test('metadata mismatch against audit_log_config schema bumps the metadata counter', async () => {
		expect_logged_error("[audit_log] metadata mismatch for 'classroom_create'");
		reset_audit_metadata_validation_failures();
		try {
			vi.spyOn(console, 'error').mockImplementation(() => {});
			const audit_log_config = create_audit_log_config({
				extra_events: {
					classroom_create: s.loose_object({ classroom_id: s.string, name: s.string })
				}
			});
			const audit = create_audit_emitter({
				db: create_mock_db(),
				log,
				on_audit_event: noop,
				audit_log_config
			});
			const ctx = create_ctx();

			await audit.emit(ctx, {
				event_type: 'classroom_create',
				outcome: 'failure',
				metadata: { classroom_id: 42, name: 'Period 3' }
			});
			await wait();

			assert.strictEqual(get_audit_metadata_validation_failures(), 1);
		} finally {
			reset_audit_metadata_validation_failures();
		}
	});
});

describe('create_audit_emitter — a dropped pool write', () => {
	test('masks a secret field of a fuz_schema metadata schema, under a nullable too', async () => {
		reset_audit_write_failures();
		const lines: Array<string> = [];
		const capture = {
			error: (...args: Array<unknown>) => lines.push(args.map(String).join(' '))
		} as unknown as Logger;
		const audit_log_config = create_audit_log_config({
			extra_events: {
				probe_event: s.nullable(
					s.loose_object({
						label: s.string,
						secret_thing: meta(s.string, { sensitivity: 'secret' })
					})
				)
			}
		});
		const db = create_mock_db(vi.fn(() => Promise.reject(new Error('checkout timed out'))));
		const audit = create_audit_emitter({ db, log: capture, audit_log_config });
		try {
			await audit.emit_pool({
				event_type: 'probe_event',
				outcome: 'failure',
				metadata: { label: 'kept', secret_thing: 'hunter2', constructor: 'kept too' }
			});
			assert.strictEqual(lines.length, 1, 'one line');
			assert.include(
				lines[0],
				'"metadata":{"label":"kept","secret_thing":"***","constructor":"kept too"}'
			);
			assert.notInclude(lines[0], 'hunter2');
		} finally {
			reset_audit_write_failures();
		}
	});

	test('logs the whole row as one error line, secret metadata masked', async () => {
		reset_audit_write_failures();
		const lines: Array<string> = [];
		const capture = {
			error: (...args: Array<unknown>) => lines.push(args.map(String).join(' '))
		} as unknown as Logger;
		const audit_log_config = create_audit_log_config({
			extra_events: {
				probe_event: s.loose_object({
					label: s.string,
					secret_thing: meta(s.string, { sensitivity: 'secret' })
				})
			}
		});
		const db = create_mock_db(vi.fn(() => Promise.reject(new Error('checkout timed out'))));
		const audit = create_audit_emitter({ db, log: capture, audit_log_config });
		try {
			await audit.emit_pool({
				event_type: 'probe_event',
				outcome: 'failure',
				account_id: 'acct-1' as Uuid,
				ip: '203.0.113.9',
				metadata: { label: 'kept', secret_thing: 'hunter2' }
			});
			assert.strictEqual(lines.length, 1, 'one line');
			assert.strictEqual(
				lines[0],
				'audit row dropped: {"event_type":"probe_event","outcome":"failure","actor_id":null,"account_id":"acct-1","target_account_id":null,"target_actor_id":null,"ip":"203.0.113.9","metadata":{"label":"kept","secret_thing":"***"}} error: checkout timed out'
			);
			assert.notInclude(lines[0], 'hunter2');
			assert.strictEqual(get_audit_write_failures(), 1);
		} finally {
			reset_audit_write_failures();
		}
	});
	test('a character that does not print is logged escaped, the row still JSON', async () => {
		reset_audit_write_failures();
		const lines: Array<string> = [];
		const capture = {
			error: (...args: Array<unknown>) => lines.push(args.map(String).join(' '))
		} as unknown as Logger;
		// DEL, a one-character CSI, a bidi override, a no-break space, a tag past the
		// BMP, a combining mark, two blanks that are a letter and a symbol by category,
		// then what prints as it is, a halfwidth sound mark included
		const label = 'a\u{7f}\u{9b}2J\u{202e}\u{a0}\u{e0041}e\u{301}\u{3164}\u{2800}\n"\\ é\u{ff9e}';
		const db = create_mock_db(vi.fn(() => Promise.reject(new Error('bad "\u{9b}2J\nforged"'))));
		const audit_log_config = create_audit_log_config({ extra_events: { probe_event: null } });
		const audit = create_audit_emitter({ db, log: capture, audit_log_config });
		try {
			await audit.emit_pool({ event_type: 'probe_event', outcome: 'failure', metadata: { label } });
			assert.strictEqual(lines.length, 1, 'one line');
			const [, row_json, error] = /^audit row dropped: (.*) error: (.*)$/.exec(lines[0]!)!;
			assert.include(
				row_json,
				'"a\\u007f\\u009b2J\\u202e\\u00a0\\udb40\\udc41e\\u0301\\u3164\\u2800\\n\\"\\\\ é\u{ff9e}"'
			);
			assert.strictEqual(JSON.parse(row_json!).metadata.label, label);
			assert.strictEqual(error, 'bad "\\u009b2J\\u000aforged"');
		} finally {
			reset_audit_write_failures();
		}
	});
	test('a metadata key that is an inherited name is logged, masked by the schema alone', async () => {
		// `JSON.parse` makes `__proto__` an own key, as a request body would; a
		// mask that reads `constructor` and the rest through a prototype throws,
		// losing the line
		const metadata: Record<string, unknown> = JSON.parse(
			'{"__proto__":1,"constructor":"c","toString":"t","undeclared":"u","label":"kept","secret_thing":"hunter2"}'
		);
		const schema = s.loose_object({
			label: s.string,
			secret_thing: meta(s.string, { sensitivity: 'secret' })
		});
		reset_audit_write_failures();
		const lines: Array<string> = [];
		const capture = {
			error: (...args: Array<unknown>) => lines.push(args.map(String).join(' '))
		} as unknown as Logger;
		const audit_log_config = create_audit_log_config({ extra_events: { probe_event: schema } });
		const db = create_mock_db(vi.fn(() => Promise.reject(new Error('checkout timed out'))));
		const audit = create_audit_emitter({ db, log: capture, audit_log_config });
		try {
			await audit.emit_pool({
				event_type: 'probe_event',
				outcome: 'failure',
				metadata
			});
			assert.strictEqual(lines.length, 1, 'one line');
			const [, row_json] = /^audit row dropped: (.*) error: checkout timed out$/.exec(lines[0]!)!;
			const row = JSON.parse(row_json!);
			assert.deepEqual(Object.entries(row.metadata), [
				['__proto__', 1],
				['constructor', 'c'],
				['toString', 't'],
				['undeclared', 'u'],
				['label', 'kept'],
				['secret_thing', '***']
			]);
			assert.notInclude(lines[0], 'hunter2');
			assert.strictEqual(get_audit_write_failures(), 1);
		} finally {
			reset_audit_write_failures();
		}
	});
});

describe('create_audit_emitter — routing by outcome and transaction', () => {
	test('a success row inside a transaction is written through the request db, not the pool', async () => {
		const pool_query = vi.fn(() => Promise.resolve([FAKE_EVENT]));
		const tx_query = vi.fn(() => Promise.resolve([FAKE_EVENT]));
		const heard: Array<AuditLogEvent> = [];
		const audit = create_audit_emitter({
			db: create_mock_db(pool_query),
			log,
			on_audit_event: (e) => heard.push(e)
		});
		const ctx = create_ctx(create_mock_tx_db(tx_query));

		await audit.emit(ctx, create_success_input());

		assert.strictEqual(tx_query.mock.calls.length, 1, 'written in the transaction');
		assert.strictEqual(pool_query.mock.calls.length, 0, 'never on the pool');
		assert.strictEqual(ctx.pending_effects.length, 0, 'nothing in flight on the pool');
		assert.deepStrictEqual(heard, [], 'not announced before the commit');
		await flush_ctx(ctx);
		assert.deepStrictEqual(heard, [FAKE_EVENT], 'announced from the post-commit queue');
	});

	test('a failed in-transaction write rejects emit and is not counted as a lost pool write', async () => {
		reset_audit_write_failures();
		const audit = create_audit_emitter({ db: create_mock_db(), log, on_audit_event: noop });
		const ctx = create_ctx(
			create_mock_tx_db(vi.fn(() => Promise.reject(new Error('insert refused'))))
		);

		await assert_rejects(() => audit.emit(ctx, create_success_input()), /insert refused/);
		assert.strictEqual(get_audit_write_failures(), 0);
		assert.strictEqual(ctx.post_commit_effects.length, 0, 'no fan-out queued');
	});

	test('a failure row inside a transaction is written on the pool', async () => {
		const pool_query = vi.fn(() => Promise.resolve([FAKE_EVENT]));
		const tx_query = vi.fn(() => Promise.resolve([FAKE_EVENT]));
		const audit = create_audit_emitter({ db: create_mock_db(pool_query), log });
		const ctx = create_ctx(create_mock_tx_db(tx_query));

		await audit.emit(ctx, create_input());
		await flush_ctx(ctx);

		assert.strictEqual(pool_query.mock.calls.length, 1, 'survives the rollback');
		assert.strictEqual(tx_query.mock.calls.length, 0);
	});

	test('a success row with no transaction open is refused, written nowhere, and counted', async () => {
		reset_audit_success_outside_transaction();
		const pool_query = vi.fn(() => Promise.resolve([FAKE_EVENT]));
		const request_query = vi.fn(() => Promise.resolve([FAKE_EVENT]));
		const audit = create_audit_emitter({ db: create_mock_db(pool_query), log });
		const ctx = create_ctx(create_mock_db(request_query));
		try {
			await assert_rejects(() => audit.emit(ctx, create_success_input()), /no transaction open/);
			await flush_ctx(ctx);

			assert.strictEqual(pool_query.mock.calls.length, 0);
			assert.strictEqual(request_query.mock.calls.length, 0);
			assert.strictEqual(ctx.post_commit_effects.length, 0);
			assert.strictEqual(get_audit_success_outside_transaction(), 1);
		} finally {
			reset_audit_success_outside_transaction();
		}
	});
});

describe('create_audit_emitter — emit_pool', () => {
	test('writes then notifies, whatever the outcome — there is no transaction to wait for', async () => {
		const received: Array<AuditLogEvent> = [];
		const audit = create_audit_emitter({
			db: create_mock_db(),
			log,
			on_audit_event: (event) => {
				received.push(event);
			}
		});

		reset_audit_success_outside_transaction();
		try {
			await audit.emit_pool(create_success_input());
			assert.strictEqual(received.length, 1);
			// a success row on the pool is counted for the drift guard
			assert.strictEqual(get_audit_success_outside_transaction(), 1);
			await audit.emit_pool(create_input());
			assert.strictEqual(received.length, 2);
			assert.strictEqual(get_audit_success_outside_transaction(), 1, 'a failure row is not');
		} finally {
			reset_audit_success_outside_transaction();
		}
	});

	test('resolves without notifying when the write fails', async () => {
		expect_logged_error('audit row dropped: {"event_type":"login"');
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const received: Array<AuditLogEvent> = [];
		const audit = create_audit_emitter({
			db: create_mock_db(vi.fn(() => Promise.reject(new Error('DB down')))),
			log,
			on_audit_event: (event) => {
				received.push(event);
			}
		});

		await audit.emit_pool(create_input());
		assert.strictEqual(received.length, 0);
	});
});

describe('create_audit_emitter — add_listener', () => {
	test('registered listener fires alongside the initial subscriber', async () => {
		const initial: Array<AuditLogEvent> = [];
		const appended: Array<AuditLogEvent> = [];
		const audit = create_audit_emitter({
			db: create_mock_db(),
			log,
			on_audit_event: (event) => initial.push(event)
		});
		audit.add_listener((event) => appended.push(event));
		const ctx = create_ctx();

		await audit.emit(ctx, create_input());
		await flush_ctx(ctx);

		assert.strictEqual(initial.length, 1);
		assert.strictEqual(appended.length, 1);
	});

	test('listener_count reflects the initial subscriber plus registrations', () => {
		const audit = create_audit_emitter({
			db: create_mock_db(),
			log,
			on_audit_event: () => {}
		});
		assert.strictEqual(audit.listener_count(), 1);
		audit.add_listener(() => {});
		audit.add_listener(() => {});
		assert.strictEqual(audit.listener_count(), 3);
	});

	test('add_listener returns a remover for that registration, idempotent', () => {
		const audit = create_audit_emitter({ db: create_mock_db(), log, on_audit_event: noop });
		const heard: Array<string> = [];
		const remove_a = audit.add_listener(() => heard.push('a'));
		audit.add_listener(() => heard.push('b'));
		assert.strictEqual(audit.listener_count(), 3);

		remove_a();
		assert.strictEqual(audit.listener_count(), 2);
		audit.notify(FAKE_EVENT);
		assert.deepStrictEqual(heard, ['b']);

		// a second call is a no-op — it removes nothing else
		remove_a();
		assert.strictEqual(audit.listener_count(), 2);
	});

	test('the same function registered twice is two registrations, each with its own remover', () => {
		const audit = create_audit_emitter({ db: create_mock_db(), log });
		const heard: Array<string> = [];
		const twice = (): void => {
			heard.push('twice');
		};
		audit.add_listener(twice);
		audit.add_listener(() => heard.push('between'));
		const remove_second = audit.add_listener(twice);

		audit.notify(FAKE_EVENT);
		assert.deepStrictEqual(heard, ['twice', 'between', 'twice'], 'fires once per registration');

		// the remover takes out its own registration — the later one — and
		// leaves the earlier one in place and in order
		remove_second();
		heard.length = 0;
		audit.notify(FAKE_EVENT);
		assert.deepStrictEqual(heard, ['twice', 'between']);
		assert.strictEqual(audit.listener_count(), 2);
	});

	test('listener throw in earlier slot does not skip later listeners', async () => {
		expect_logged_error('Audit log listener failed: Error: first listener boom');
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const reached: Array<AuditLogEvent> = [];
		const audit = create_audit_emitter({
			db: create_mock_db(),
			log,
			on_audit_event: () => {
				throw new Error('first listener boom');
			}
		});
		audit.add_listener((event) => reached.push(event));
		const ctx = create_ctx();

		await audit.emit(ctx, create_input());
		await flush_ctx(ctx);

		assert.strictEqual(reached.length, 1);
	});
});

describe('create_audit_emitter — notify', () => {
	test('fans pre-written event to every registered listener', () => {
		const a: Array<AuditLogEvent> = [];
		const b: Array<AuditLogEvent> = [];
		const audit = create_audit_emitter({
			db: create_mock_db(),
			log,
			on_audit_event: (event) => a.push(event)
		});
		audit.add_listener((event) => b.push(event));

		audit.notify(FAKE_EVENT);

		assert.strictEqual(a.length, 1);
		assert.strictEqual(b.length, 1);
	});
});

describe('create_audit_emitter — frozen shape', () => {
	// The emitter is frozen, so assigning to a method slot throws a TypeError. The
	// listener list is closure-private, so `add_listener` keeps working post-build
	// without exposing a mutable array.
	test('returned object is frozen', () => {
		const audit = create_audit_emitter({ db: create_mock_db(), log });
		assert.strictEqual(Object.isFrozen(audit), true);
	});

	test('assignment to emit slot throws in strict mode', () => {
		const audit = create_audit_emitter({ db: create_mock_db(), log });
		// `Object.freeze` is a runtime guard — the `emit` slot's interface
		// shape happens to be method-compatible with the replacement, so
		// TypeScript wouldn't flag the write. The freeze still throws at
		// runtime under strict mode (ESM modules are always strict).
		assert.throws(() => {
			(audit as unknown as { emit: () => void }).emit = () => undefined;
		}, TypeError);
	});

	test('add_listener continues to work post-build', () => {
		// `create_app_server` relies on this — freezing the emitter must not
		// block post-assembly listener registration or the production SSE /
		// WS guard composition breaks at server assembly.
		const audit = create_audit_emitter({ db: create_mock_db(), log });
		const received: Array<AuditLogEvent> = [];
		audit.add_listener((event) => received.push(event));
		audit.notify(FAKE_EVENT);
		assert.strictEqual(received.length, 1);
	});

	test('notify snapshots the listener list — a listener registered mid-fan-out fires only next time', () => {
		// A listener that registers another listener during `notify` must not
		// have the newcomer fire for the in-flight event — `notify` iterates a
		// snapshot copy (converges with the Rust twin's cloned vec). The
		// newcomer picks up on the next `notify`.
		const audit = create_audit_emitter({ db: create_mock_db(), log });
		const late: Array<AuditLogEvent> = [];
		audit.add_listener(() => {
			audit.add_listener((event) => late.push(event));
		});

		audit.notify(FAKE_EVENT);
		// The late listener was registered during the first fan-out but must
		// not have fired for `FAKE_EVENT`.
		assert.strictEqual(late.length, 0);

		audit.notify(FAKE_EVENT);
		// Now it fires for the second event. The first listener also ran again,
		// registering a *third* listener, but that one likewise waits — so the
		// late array grows by exactly one per `notify`.
		assert.strictEqual(late.length, 1);
	});
});

describe('create_audit_emitter — notify removal', () => {
	test('a listener removed mid-fan-out still hears the in-flight event, and not the next', () => {
		const audit = create_audit_emitter({ db: create_mock_db(), log });
		const heard: Array<string> = [];
		let remove_late: (() => void) | null = null;
		audit.add_listener(() => {
			heard.push('first');
			remove_late?.();
		});
		remove_late = audit.add_listener(() => heard.push('late'));

		audit.notify(FAKE_EVENT);
		assert.deepStrictEqual(heard, ['first', 'late'], 'notify iterates a snapshot');
		audit.notify(FAKE_EVENT);
		assert.deepStrictEqual(heard, ['first', 'late', 'first']);
	});
});

describe('create_audit_emitter — emit_role_grant_target', () => {
	// Verifies the lift wrapper actually delegates to the inner `emit`
	// and forwards the role-grant-shape envelope unchanged. Direct
	// coverage was missing before the `emit_decorator` refactor — adding
	// it now so a future change to the lift logic surfaces here instead
	// of inside an integration suite.
	const create_auth = (): {
		account: { id: Uuid };
		actor: { id: Uuid };
	} => ({
		account: { id: 'acct-rg' as Uuid },
		actor: { id: 'actor-rg' as Uuid }
	});

	test('delegates to inner emit, a success row written in the transaction', async () => {
		const db = create_mock_tx_db();
		const audit = create_audit_emitter({ db: create_mock_db(), log });
		const ctx = { ...create_ctx(db), client_ip: '203.0.113.1' };
		const auth = create_auth();

		await audit.emit_role_grant_target(ctx, auth as never, {
			event_type: 'role_grant_create',
			target_account_id: 'tgt-acct' as Uuid,
			target_actor_id: 'tgt-actor' as Uuid,
			metadata: { role: 'admin', scope_id: null }
		});

		assert.strictEqual(ctx.pending_effects.length, 0, 'nothing on the pool');
		// `db.query` is the underlying insert path — one call per emit.
		assert.strictEqual((db.query as ReturnType<typeof vi.fn>).mock.calls.length, 1);
	});

	test('lifts actor_id / account_id / ip from auth + ctx into the inner emit input', async () => {
		// Intercept the lifted shape via `emit_decorator` — the cleanest
		// view of what `emit_role_grant_target` passes to the closed-over
		// `emit`. The decorator runs inside the closure (see
		// `emit_decorator` tests below), so the lifted input lands here.
		const observed: Array<AuditLogInput> = [];
		const audit = create_audit_emitter({
			db: create_mock_db(),
			log,
			emit_decorator: (inner) => (ctx, input) => {
				observed.push(input as AuditLogInput);
				return inner(ctx, input);
			}
		});
		const ctx = { ...create_ctx(create_mock_tx_db()), client_ip: '198.51.100.7' };
		const auth = create_auth();

		await audit.emit_role_grant_target(ctx, auth as never, {
			event_type: 'role_grant_revoke',
			target_account_id: 'tgt-acct' as Uuid,
			target_actor_id: 'tgt-actor' as Uuid,
			metadata: { role: 'admin', role_grant_id: create_uuid(), scope_id: null },
			outcome: 'success'
		});

		assert.strictEqual(observed.length, 1);
		const lifted = observed[0]!;
		assert.strictEqual(lifted.actor_id, auth.actor.id);
		assert.strictEqual(lifted.account_id, auth.account.id);
		assert.strictEqual(lifted.ip, '198.51.100.7');
		assert.strictEqual(lifted.target_account_id, 'tgt-acct');
		assert.strictEqual(lifted.target_actor_id, 'tgt-actor');
		assert.strictEqual(lifted.outcome, 'success');
	});
});

describe('create_audit_emitter — emit_decorator', () => {
	// The decorator was added to close the role-grant-shape ordering
	// blind spot — the previous test helper wrapped `emit` post-build,
	// which `emit_role_grant_target`'s closure-captured `emit` never
	// noticed. The decorator runs INSIDE the closure so both call shapes
	// route through it. These three tests are the executable record of
	// that contract.
	test('wraps emit so the wrapped function is what the slot exposes', async () => {
		const calls: Array<{ ctx: unknown; input: AuditLogInput }> = [];
		const audit = create_audit_emitter({
			db: create_mock_db(),
			log,
			emit_decorator: (inner) => (ctx, input) => {
				calls.push({ ctx, input: input as AuditLogInput });
				return inner(ctx, input);
			}
		});

		const ctx = create_ctx();
		await audit.emit(ctx, create_input());

		assert.strictEqual(calls.length, 1);
		assert.strictEqual(calls[0]!.input.event_type, 'login');
	});

	test('emit_role_grant_target also routes through the decorator', async () => {
		// The whole point of the decorator vs the old hot-patch — the
		// inner closure captures the decorated `emit`, so role-grant-shape
		// emissions land in the same capture array as bare `emit` calls.
		// If this ever regresses (decorator stops being captured by the
		// inner closure), instrumentation built on the decorator would
		// silently skip role-grant-shape emissions.
		const calls: Array<AuditLogInput> = [];
		const audit = create_audit_emitter({
			db: create_mock_db(),
			log,
			emit_decorator: (inner) => (ctx, input) => {
				calls.push(input as AuditLogInput);
				return inner(ctx, input);
			}
		});

		const ctx = { ...create_ctx(create_mock_tx_db()), client_ip: '1.2.3.4' };
		await audit.emit_role_grant_target(
			ctx,
			{ account: { id: 'a' as Uuid }, actor: { id: 'b' as Uuid } } as never,
			{
				event_type: 'role_grant_create',
				target_account_id: null,
				target_actor_id: null,
				metadata: { role: 'admin', scope_id: null }
			}
		);

		assert.strictEqual(calls.length, 1);
		assert.strictEqual(calls[0]!.event_type, 'role_grant_create');
	});

	test('default (no decorator) leaves emit semantically unchanged', async () => {
		const audit = create_audit_emitter({ db: create_mock_db(), log });
		const ctx = create_ctx();
		await audit.emit(ctx, create_input());
		// One in-flight write queued — same shape the test suite has
		// relied on since before the decorator existed.
		assert.strictEqual(ctx.pending_effects.length, 1);
	});
});

describe('create_audit_emitter — drain_inflight', () => {
	/**
	 * Mock `Db` whose audit INSERTs each wait on their own gate, opened by the
	 * test — so a write stays in flight until the test says otherwise.
	 */
	const create_gated_db = (): { db: Db; gates: Array<PromiseWithResolvers<void>> } => {
		const gates: Array<PromiseWithResolvers<void>> = [];
		const query = vi.fn(async () => {
			const gate = Promise.withResolvers<void>();
			gates.push(gate);
			await gate.promise;
			return [FAKE_EVENT];
		});
		return { db: create_mock_db(query), gates };
	};

	/** Start a drain and report whether it has resolved. */
	const start_drain = (audit: AuditEmitter): { promise: Promise<void>; done: () => boolean } => {
		let done = false;
		const promise = audit.drain_inflight().then(() => {
			done = true;
		});
		return { promise, done: () => done };
	};

	test('waits for an in-flight emit_pool write', async () => {
		const { db, gates } = create_gated_db();
		const audit = create_audit_emitter({ db, log });
		void audit.emit_pool(create_input());
		assert.strictEqual(gates.length, 1, 'the write starts at once');

		const drain = start_drain(audit);
		await wait();
		assert.ok(!drain.done(), 'the drain resolved with the write still in flight');

		gates[0]!.resolve();
		await drain.promise;
	});

	test('waits for an in-flight failure write and its fan-out', async () => {
		const { db, gates } = create_gated_db();
		const heard: Array<AuditLogEvent> = [];
		const audit = create_audit_emitter({
			db,
			log,
			on_audit_event: (event) => heard.push(event)
		});
		await audit.emit(create_ctx(), create_input());

		const drain = start_drain(audit);
		await wait();
		assert.ok(!drain.done());

		gates[0]!.resolve();
		await drain.promise;
		// a failure row is announced as soon as it is written — before the drain resolves
		assert.strictEqual(heard.length, 1);
	});

	test('resolves at once when nothing is in flight', async () => {
		const { db, gates } = create_gated_db();
		const audit = create_audit_emitter({ db, log });
		const drain = start_drain(audit);
		await wait();
		assert.ok(drain.done(), 'an empty drain must resolve');

		// and again once a write has settled
		const ctx = create_ctx();
		await audit.emit(ctx, create_input());
		gates[0]!.resolve();
		await flush_ctx(ctx);
		const again = start_drain(audit);
		await wait();
		assert.ok(again.done(), 'a settled write must not hold the drain');
	});

	test('waits for a write started while it is waiting', async () => {
		const { db, gates } = create_gated_db();
		const audit = create_audit_emitter({ db, log });
		// The first row's fan-out emits a second — an emit that begins only
		// after the drain started, as one from a post-commit thunk does. A drain
		// awaiting a snapshot of the first pass would resolve without it.
		let chained = false;
		audit.add_listener(() => {
			if (chained) return;
			chained = true;
			void audit.emit(create_ctx(), create_input());
		});
		await audit.emit(create_ctx(), create_input());

		const drain = start_drain(audit);
		gates[0]!.resolve();
		await wait();
		assert.strictEqual(gates.length, 2, 'the chained emit started its write');
		assert.ok(!drain.done(), 'the drain resolved with the chained write in flight');

		gates[1]!.resolve();
		await drain.promise;
	});

	test('inflight_count counts the pool writes still in flight', async () => {
		const { db, gates } = create_gated_db();
		const audit = create_audit_emitter({ db, log });
		assert.strictEqual(audit.inflight_count(), 0);
		await audit.emit(create_ctx(), create_input());
		void audit.emit_pool(create_input());
		assert.strictEqual(audit.inflight_count(), 2);

		gates[0]!.resolve();
		gates[1]!.resolve();
		await audit.drain_inflight();
		assert.strictEqual(audit.inflight_count(), 0);
	});
});
