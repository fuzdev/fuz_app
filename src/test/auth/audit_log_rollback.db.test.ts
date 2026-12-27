/**
 * Integration tests for where an audit row is written relative to the
 * request transaction.
 *
 * A failure row is written on the pool the bound emitter closes over, so it
 * survives the rollback of a handler that throws. A success row emitted inside
 * the request transaction is written in it, so it commits or rolls back with
 * the change it reports, and its listener fan-out runs only after the commit.
 *
 * @module
 */

import { describe, test, assert, beforeAll, afterAll } from 'vitest';
import * as s from '@fuzdev/fuz_schema/schema.ts';

import { create_test_app, type TestApp } from '#lib/testing/test_app.ts';
import { check_db_invariants_after_suite } from '#lib/testing/db_invariants.ts';
import { create_test_request_headers } from '#lib/testing/test_origin.ts';
import { install_audit_drift_guard } from '#lib/testing/audit_drift_guard.ts';
import { query_audit_log_find_with_usernames } from '#lib/auth/audit_log_queries.ts';
import { get_audit_write_failures } from '#lib/auth/audit_emitter.ts';
import type { AuditLogEvent } from '#lib/auth/audit_log_schema.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';
import { define_route, type RouteSpec, type TypedRouteHandler } from '#lib/http/route_spec.ts';
import { route_ok } from '#lib/http/route_result.ts';
import { expect_logged_error } from '#lib/testing/logged_errors.ts';

const session_cookie_name = '__Host-test_session';

/** What each probe route saw, in order, so a test can read the interleaving. */
const timeline: Array<string> = [];

describe('audit rows and the request transaction', () => {
	install_audit_drift_guard();

	let test_app: TestApp;

	const post = async (path: string): Promise<Response> =>
		test_app.app.request(path, {
			method: 'POST',
			headers: create_test_request_headers({ 'content-type': 'application/json' })
		});

	const rows_marked = async (marker: string): Promise<Array<AuditLogEvent>> =>
		(await query_audit_log_find_with_usernames({ db: test_app.backend.deps.db })).filter(
			(e) => (e.metadata as { test?: unknown } | null)?.test === marker
		);

	const probe_rows = async (marker: string): Promise<number> =>
		(
			await test_app.backend.deps.db.query<{ marker: string }>(
				'SELECT marker FROM audit_tx_probe WHERE marker = $1',
				[marker]
			)
		).length;

	beforeAll(async () => {
		const auth = { account: 'none', actor: 'none' } as const;
		const output = s.object({ ok: s.literal(true) });
		const route = (
			path: string,
			handler: TypedRouteHandler<[], typeof output, typeof auth, undefined>
		): RouteSpec =>
			define_route({
				method: 'POST',
				path,
				auth,
				description: `audit transaction probe ${path}`,
				input: s.literal(null),
				output,
				handler
			});
		test_app = await create_test_app({
			session_cookie_name,
			create_route_specs: (ctx) => [
				route('/api/failure_then_crash', async (r) => {
					await ctx.deps.audit.emit(r, {
						event_type: 'login',
						outcome: 'failure',
						ip: '127.0.0.1',
						metadata: { username: 'test', test: 'failure_survives' }
					});
					throw new Error('deliberate handler crash');
				}),
				route('/api/success_then_crash', async (r) => {
					await ctx.deps.audit.emit(r, {
						event_type: 'login',
						metadata: { username: 'probe', test: 'success_rolls_back' }
					});
					timeline.push('handler threw');
					throw new Error('deliberate handler crash');
				}),
				route('/api/success_commits', async (r) => {
					await r.db.query('INSERT INTO audit_tx_probe (marker) VALUES ($1)', ['committed']);
					await ctx.deps.audit.emit(r, {
						event_type: 'login',
						metadata: { username: 'probe', test: 'success_commits' }
					});
					timeline.push('handler returned');
					return route_ok({ ok: true });
				}),
				route('/api/audit_insert_fails', async (r) => {
					await r.db.query('INSERT INTO audit_tx_probe (marker) VALUES ($1)', ['unaudited']);
					// an account id that isn't a uuid — the in-transaction INSERT fails
					await ctx.deps.audit.emit(r, {
						event_type: 'login',
						account_id: 'not-a-uuid' as Uuid,
						metadata: { username: 'probe', test: 'audit_insert_fails' }
					});
					return route_ok({ ok: true });
				})
			]
		});
		await test_app.backend.deps.db.query('CREATE TABLE audit_tx_probe (marker TEXT NOT NULL)');
		test_app.backend.deps.audit.add_listener((event) => {
			const marker = (event.metadata as { test?: unknown } | null)?.test;
			if (typeof marker === 'string') timeline.push(`announced ${marker}`);
		});
	});

	// the app is built in `beforeAll`, outside any test, so it is checked
	// once the describe's tests are done, ahead of the cleanup
	// eslint-disable-next-line no-empty-pattern
	afterAll(async ({}, suite) => {
		try {
			await check_db_invariants_after_suite(suite, test_app);
		} finally {
			await test_app.cleanup();
		}
	});

	test('a failure row persists despite the transaction rollback', async () => {
		expect_logged_error(
			'Unhandled handler error: POST /api/failure_then_crash Error: deliberate handler crash'
		);
		const res = await post('/api/failure_then_crash');
		assert.strictEqual(res.status, 500);

		const rows = await rows_marked('failure_survives');
		assert.strictEqual(rows.length, 1);
		assert.strictEqual(rows[0]!.event_type, 'login');
		assert.strictEqual(rows[0]!.outcome, 'failure');
	});

	test('a success row rolls back with its transaction and is never announced', async () => {
		expect_logged_error(
			'Unhandled handler error: POST /api/success_then_crash Error: deliberate handler crash'
		);
		timeline.length = 0;
		const res = await post('/api/success_then_crash');
		assert.strictEqual(res.status, 500);

		assert.deepStrictEqual(await rows_marked('success_rolls_back'), [], 'no orphan row');
		assert.deepStrictEqual(timeline, ['handler threw'], 'nothing was announced');
	});

	test('a success row commits with the change and is announced after the commit', async () => {
		timeline.length = 0;
		const res = await post('/api/success_commits');
		assert.strictEqual(res.status, 200);

		assert.strictEqual(await probe_rows('committed'), 1);
		const rows = await rows_marked('success_commits');
		assert.strictEqual(rows.length, 1);
		assert.strictEqual(rows[0]!.outcome, 'success');
		assert.deepStrictEqual(
			timeline,
			['handler returned', 'announced success_commits'],
			'the fan-out ran after the handler returned and its transaction committed'
		);
	});

	test('a failed in-transaction audit INSERT fails the request and rolls the change back', async () => {
		expect_logged_error(
			'Unhandled handler error: POST /api/audit_insert_fails Error: invalid input syntax for type uuid'
		);
		const res = await post('/api/audit_insert_fails');
		assert.strictEqual(res.status, 500);

		assert.strictEqual(await probe_rows('unaudited'), 0, 'the change rolled back with its row');
		assert.deepStrictEqual(await rows_marked('audit_insert_fails'), []);
		assert.strictEqual(
			get_audit_write_failures(),
			0,
			'an in-transaction failure fails the request; it is not a lost pool write'
		);
	});
});
