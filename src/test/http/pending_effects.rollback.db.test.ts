/**
 * Rollback discards `post_commit_effects`; eager `pending_effects` survive.
 *
 * The deferred-effect contract: a handler that queues a post-commit effect via
 * `emit_after_commit` and then throws rolls back its transaction, so those
 * effects must NOT fire — they'd announce state that never committed (a WS
 * notification for a role grant the DB never persisted, etc.). The eager
 * `pending_effects` queue is the opposite: its pool writes (attempt audits)
 * run outside the transaction and intentionally survive rollback.
 *
 * This pins both halves through a real database transaction across both dispatch
 * sites: the action dispatcher (`actions/perform_action.ts`, the RPC/WS path)
 * and the REST route wrapper (`http/route_spec.ts`) — and a third, a
 * `transaction: false` route's own transaction run through
 * `transaction_with_post_commit_rollback`, whose failure the handler catches.
 * It also proves the underlying row rolled back.
 *
 * This is the Rust→TS convergence of the `fuz_actions`
 * `post_commit_effects_clear_discards_without_running` contract: the Rust spine
 * discards on rollback; this brings the TS twin to parity. See
 * `src/lib/http/CLAUDE.md` §Pending Effects.
 *
 * @module
 */

import { test, assert } from 'vitest';
import { boolean, literal, object, literals, string } from '@fuzdev/fuz_schema/schema.ts';

import { create_test_app } from '#lib/testing/test_app.ts';
import { create_default_db_factory, auth_integration_truncate_tables } from '#lib/testing/db.ts';
import { create_describe_db } from '#lib/testing/describe_db.ts';
import { run_migrations } from '#lib/db/migrate.ts';
import { AUTH_MIGRATION_NS } from '#lib/auth/migrations.ts';
import { rpc_call_for_spec } from '#lib/testing/rpc_helpers.ts';
import {
	emit_after_commit,
	transaction_with_post_commit_rollback
} from '#lib/http/pending_effects.ts';
import { define_route, type RouteSpec } from '#lib/http/route_spec.ts';
import { route_ok } from '#lib/http/route_result.ts';
import { rpc_action } from '#lib/actions/action_types.ts';
import type { RequestResponseActionSpec } from '#lib/actions/action_spec.ts';
import type { AppServerContext } from '#lib/server/app_server_context.ts';
import type { Db } from '#lib/db/db.ts';
import { expect_logged_error } from '#lib/testing/logged_errors.ts';

const session_cookie_name = '__Host-test_session';
const RPC_PATH = '/api/rpc';
const REST_PATH = '/test/rollback_probe';
const REST_BUILD_PATH = '/test/rollback_probe_build';
const REST_BUILD_NO_TX_PATH = `${REST_BUILD_PATH}_no_tx`;

const factory = create_default_db_factory(async (db) => {
	await run_migrations(db, [AUTH_MIGRATION_NS]);
	await db.query('CREATE TABLE IF NOT EXISTS rollback_probe (token text primary key)');
});
const describe_db = create_describe_db(factory, auth_integration_truncate_tables);

let token_counter = 0;
const next_token = (): string => `tok_${++token_counter}`;

/** Shared input/output schemas — the RPC action and the REST route mount the same probe. */
const probe_input = object({ fail: boolean, token: string });
const probe_output = object({ ok: literal(true) });
/** The REST probe whose result can't become a response, by `mode`. */
const build_probe_input = object({
	mode: literals(['bare_response', 'malformed', 'unserializable']),
	token: string
});

/** Public, side-effecting probe action: write a row, queue both effect kinds, throw iff `fail`. */
const probe_action_spec = {
	method: 'rollback_probe',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'none', actor: 'none' },
	side_effects: true,
	input: probe_input,
	output: probe_output,
	async: true,
	description: 'Test probe: queues a post-commit effect + an eager effect, optionally throws.'
} as const satisfies RequestResponseActionSpec;

/** Sinks the queued effects push into, so a test can observe which fired. */
interface Sinks {
	eager: Array<string>;
	deferred: Array<string>;
}

const count_probe_rows = async (db: Db, token: string): Promise<number> => {
	const rows = await db.query<{ count: string }>(
		'SELECT count(*)::text AS count FROM rollback_probe WHERE token = $1',
		[token]
	);
	return Number(rows[0]?.count ?? '0');
};

/**
 * Stand up a test app mounting the probe as both an RPC action and a REST
 * route, each closing over its own fresh sinks.
 */
const setup = async (get_db: () => Db) => {
	const rpc_sinks: Sinks = { eager: [], deferred: [] };
	const rest_sinks: Sinks = { eager: [], deferred: [] };

	const create_route_specs = (_ctx: AppServerContext): Array<RouteSpec> => [
		define_route({
			method: 'POST',
			path: REST_PATH,
			auth: { account: 'none', actor: 'none' },
			input: probe_input,
			output: probe_output,
			description: 'Test probe REST route.',
			handler: async (route) => {
				const { fail, token } = route.input;
				await route.db.query('INSERT INTO rollback_probe (token) VALUES ($1)', [token]);
				// Eager: in-flight pool-style write — must survive rollback.
				route.pending_effects.push(
					Promise.resolve().then(() => {
						rest_sinks.eager.push(token);
					})
				);
				// Deferred: post-commit thunk — must be discarded on rollback.
				emit_after_commit({ post_commit_effects: route.post_commit_effects }, () => {
					rest_sinks.deferred.push(token);
				});
				if (fail) throw new Error('intentional REST probe failure (rollback)');
				return route_ok({ ok: true });
			}
		}),
		// the same probe with and without a transaction: without one the insert
		// stays, and the deferred effect is still discarded
		...([REST_BUILD_PATH, REST_BUILD_NO_TX_PATH] as const).map((path) =>
			define_route({
				method: 'POST',
				path,
				auth: { account: 'none', actor: 'none' },
				input: build_probe_input,
				output: probe_output,
				transaction: path === REST_BUILD_PATH,
				description: 'Test probe REST route whose result fails to become a response.',
				handler: async (route) => {
					const { mode, token } = route.input;
					await route.db.query('INSERT INTO rollback_probe (token) VALUES ($1)', [token]);
					emit_after_commit({ post_commit_effects: route.post_commit_effects }, () => {
						rest_sinks.deferred.push(token);
					});
					// a handler typed `any`, or JS, gets past the types either way
					if (mode === 'bare_response') return Response.json({ ok: true }) as never;
					if (mode === 'malformed') return { ok: true } as never;
					const unserializable: unknown = { ok: true, n: 1n };
					return route_ok(unserializable as { ok: true });
				}
			})
		)
	];

	const probe_rpc_action = rpc_action(probe_action_spec, async (input, ctx) => {
		await ctx.db.query('INSERT INTO rollback_probe (token) VALUES ($1)', [input.token]);
		ctx.pending_effects.push(
			Promise.resolve().then(() => {
				rpc_sinks.eager.push(input.token);
			})
		);
		emit_after_commit(ctx, () => {
			rpc_sinks.deferred.push(input.token);
		});
		if (input.fail) throw new Error('intentional RPC probe failure (rollback)');
		return { ok: true };
	});

	const test_app = await create_test_app({
		session_cookie_name,
		db: get_db(),
		create_route_specs,
		rpc_endpoints: [{ path: RPC_PATH, actions: [probe_rpc_action] }]
	});

	return { test_app, rpc_sinks, rest_sinks };
};

describe_db('post_commit_effects rollback discard (RPC dispatch / perform_action)', (get_db) => {
	test('rollback discards the deferred effect; the eager effect + nothing else survives', async () => {
		expect_logged_error(
			'unhandled action handler error: rollback_probe Error: intentional RPC probe failure (rollback)'
		);
		const { test_app, rpc_sinks } = await setup(get_db);
		const token = next_token();

		const res = await rpc_call_for_spec({
			app: test_app.app,
			path: RPC_PATH,
			spec: probe_action_spec,
			params: { fail: true, token }
		});

		assert.strictEqual(res.ok, false, 'the failing handler returns an error');
		// Deferred post-commit effect discarded — the contract under test.
		assert.deepStrictEqual(rpc_sinks.deferred, [], 'post-commit effect must NOT fire on rollback');
		// Eager pending effect survived (runs outside the transaction).
		assert.deepStrictEqual(rpc_sinks.eager, [token], 'eager pending effect must survive rollback');
		// The handler's row rolled back with the transaction.
		assert.strictEqual(
			await count_probe_rows(test_app.backend.deps.db, token),
			0,
			'the handler INSERT must roll back'
		);

		await test_app.cleanup();
	});

	test('success fires the deferred effect and commits the row', async () => {
		const { test_app, rpc_sinks } = await setup(get_db);
		const token = next_token();

		const res = await rpc_call_for_spec({
			app: test_app.app,
			path: RPC_PATH,
			spec: probe_action_spec,
			params: { fail: false, token }
		});

		assert.strictEqual(res.ok, true);
		assert.deepStrictEqual(rpc_sinks.deferred, [token], 'post-commit effect fires on commit');
		assert.deepStrictEqual(rpc_sinks.eager, [token], 'eager effect fires on commit too');
		assert.strictEqual(await count_probe_rows(test_app.backend.deps.db, token), 1, 'row committed');

		await test_app.cleanup();
	});
});

describe_db('post_commit_effects rollback discard (REST dispatch / route_spec)', (get_db) => {
	test('rollback discards the deferred effect; the eager effect survives', async () => {
		expect_logged_error('Unhandled handler error Error: intentional REST probe failure (rollback)');
		const { test_app, rest_sinks } = await setup(get_db);
		const token = next_token();

		const response = await test_app.app.request(REST_PATH, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ fail: true, token })
		});

		assert.strictEqual(response.status, 500, 'the thrown handler maps to a 500');
		assert.deepStrictEqual(rest_sinks.deferred, [], 'post-commit effect must NOT fire on rollback');
		assert.deepStrictEqual(rest_sinks.eager, [token], 'eager pending effect must survive rollback');
		assert.strictEqual(
			await count_probe_rows(test_app.backend.deps.db, token),
			0,
			'the handler INSERT must roll back'
		);

		await test_app.cleanup();
	});

	test('success fires the deferred effect and commits the row', async () => {
		const { test_app, rest_sinks } = await setup(get_db);
		const token = next_token();

		const response = await test_app.app.request(REST_PATH, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ fail: false, token })
		});

		assert.strictEqual(response.status, 200);
		assert.deepStrictEqual(rest_sinks.deferred, [token], 'post-commit effect fires on commit');
		assert.deepStrictEqual(rest_sinks.eager, [token], 'eager effect fires on commit too');
		assert.strictEqual(await count_probe_rows(test_app.backend.deps.db, token), 1, 'row committed');

		await test_app.cleanup();
	});
});

describe_db('a result that fails to become a response rolls back (REST dispatch)', (get_db) => {
	for (const mode of ['bare_response', 'malformed', 'unserializable'] as const) {
		test(`${mode}: 500, the row rolls back, the deferred effect is discarded`, async () => {
			expect_logged_error('Unhandled handler error');
			const { test_app, rest_sinks } = await setup(get_db);
			const token = next_token();

			const response = await test_app.app.request(REST_BUILD_PATH, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ mode, token })
			});

			assert.strictEqual(response.status, 500);
			assert.deepStrictEqual(rest_sinks.deferred, [], 'post-commit effect must NOT fire');
			assert.strictEqual(
				await count_probe_rows(test_app.backend.deps.db, token),
				0,
				'the handler INSERT must roll back'
			);

			await test_app.cleanup();
		});

		test(`${mode} without a transaction: 500, the row stays, the deferred effect is discarded`, async () => {
			expect_logged_error('Unhandled handler error');
			const { test_app, rest_sinks } = await setup(get_db);
			const token = next_token();

			const response = await test_app.app.request(REST_BUILD_NO_TX_PATH, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ mode, token })
			});

			assert.strictEqual(response.status, 500);
			assert.deepStrictEqual(rest_sinks.deferred, [], 'post-commit effect must NOT fire');
			assert.strictEqual(
				await count_probe_rows(test_app.backend.deps.db, token),
				1,
				'no transaction undoes the handler INSERT'
			);

			await test_app.cleanup();
		});
	}
});

const INNER_TX_PATH = '/test/inner_transaction_probe';

/**
 * A `transaction: false` route that opens its own transaction — as login,
 * password, signup, and bootstrap do — queues a deferred effect in it, and
 * catches that transaction's failure to answer normally, the way signup and
 * bootstrap answer a refusal. The handler never throws, so only the inner
 * transaction's own truncation can discard the effect.
 */
const setup_inner_transaction = async (get_db: () => Db) => {
	const sinks: Sinks = { eager: [], deferred: [] };
	const create_route_specs = (_ctx: AppServerContext): Array<RouteSpec> => [
		define_route({
			method: 'POST',
			path: INNER_TX_PATH,
			auth: { account: 'none', actor: 'none' },
			input: probe_input,
			output: object({ ok: literal(true), committed: boolean }),
			description: 'Test probe: a caught inner-transaction failure.',
			transaction: false,
			handler: async (route) => {
				const { fail, token } = route.input;
				try {
					await transaction_with_post_commit_rollback(route, async (tx_ctx) => {
						await tx_ctx.db.query('INSERT INTO rollback_probe (token) VALUES ($1)', [token]);
						emit_after_commit(tx_ctx, () => {
							sinks.deferred.push(token);
						});
						if (fail) throw new Error('intentional inner transaction failure');
					});
				} catch {
					return route_ok({ ok: true, committed: false });
				}
				return route_ok({ ok: true, committed: true });
			}
		})
	];
	const test_app = await create_test_app({ session_cookie_name, db: get_db(), create_route_specs });
	return { test_app, sinks };
};

describe_db('post_commit_effects rollback discard (a handler-owned transaction)', (get_db) => {
	test('a caught inner-transaction failure discards the effects queued in it', async () => {
		const { test_app, sinks } = await setup_inner_transaction(get_db);
		const token = next_token();

		const response = await test_app.app.request(INNER_TX_PATH, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ fail: true, token })
		});

		assert.strictEqual(response.status, 200, 'the handler caught the failure and answered');
		assert.deepStrictEqual(await response.json(), { ok: true, committed: false });
		assert.deepStrictEqual(sinks.deferred, [], 'no effect for a transaction that rolled back');
		assert.strictEqual(await count_probe_rows(test_app.backend.deps.db, token), 0);

		await test_app.cleanup();
	});

	test('a committed inner transaction keeps its effects', async () => {
		const { test_app, sinks } = await setup_inner_transaction(get_db);
		const token = next_token();

		const response = await test_app.app.request(INNER_TX_PATH, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ fail: false, token })
		});

		assert.strictEqual(response.status, 200);
		assert.deepStrictEqual(await response.json(), { ok: true, committed: true });
		assert.deepStrictEqual(sinks.deferred, [token]);
		assert.strictEqual(await count_probe_rows(test_app.backend.deps.db, token), 1);

		await test_app.cleanup();
	});
});
