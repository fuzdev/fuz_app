/**
 * Tests for `actions/hub_batch.ts` — a batch's bound and its admissible
 * entries. The twin of the Rust `fuz_realtime` `hub::batch` unit tests.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';

import { admissible, batch_fits, BatchBudget, type BatchEntry } from '#lib/actions/hub_batch.ts';
import { Flight } from '#lib/actions/hub_flight.ts';
import { create_uuid } from '#lib/primitive_schemas.ts';

describe('the batch bound', () => {
	test('a reserve counts each added key once and every entry', () => {
		const held = new Set(['a']);
		const holds = (key: string): boolean => held.has(key);
		assert.ok(batch_fits(held.size, holds, ['a', 'b'], 2));
		assert.ok(!batch_fits(held.size, holds, ['b', 'c'], 2));
		// a repeat adds nothing but still counts against the batch's length
		assert.ok(batch_fits(0, () => false, ['b', 'b'], 2));
		assert.ok(!batch_fits(0, () => false, ['b', 'b', 'b'], 2));
		// what the bound counts may be more than the keys `holds` names
		assert.ok(!batch_fits(2, () => false, ['b'], 2));
	});

	test('an admit counts what each connection adds', () => {
		const [one, two] = [create_uuid(), create_uuid()];
		const budget: BatchBudget<string> = new BatchBudget();
		budget.add(one, true, 'a');
		budget.add(one, false, 'b');
		budget.add(one, false, 'b');
		budget.add(two, false, 'b');
		const counts = (id: string): number => (id === one ? 1 : 0);
		assert.ok(budget.fits(2, counts));
		budget.add(one, false, 'c');
		assert.ok(!budget.fits(2, counts));
	});
});

describe('admissible', () => {
	test('leaves out what flight refused and refuses a closed connection', () => {
		const flight: Flight<string, boolean> = new Flight(4);
		const conn = create_uuid();
		const actor = create_uuid();
		const keys = ['ok', 'revoked', 'marked', 'other_kind', 'superseded'];
		const tickets = keys.map((key) => flight.insert(conn, actor, key, key !== 'other_kind'));
		flight.evict({ kind: 'key', key: 'revoked' });
		flight.evict({ kind: 'scope', scope: 's' });
		flight.refuse_where('superseded', (e) => e.key === 'superseded');
		// only "marked" names the evicted scope as its verdict's
		const scopes = [null, null, 's', null, null];
		const entries = tickets.map((ticket, i): BatchEntry<string, boolean, string | null> | null => {
			const entry = flight.take(ticket);
			return entry ? { entry, verdict: scopes[i]! } : null;
		});
		let checked = 0;
		const admitted = admissible(
			entries,
			(scope) => scope,
			(is_kind) => is_kind,
			() => {
				checked++;
				return true;
			}
		);
		assert.ok(admitted.ok);
		assert.deepEqual(
			admitted.value.map((item) => item?.entry.key ?? null),
			['ok', null, null, null, null]
		);
		assert.strictEqual(checked, 1, "only an admissible entry's connection is read");

		// a gone entry answers absent; a closed connection refuses the batch
		const live = flight.take(flight.insert(conn, actor, 'ok', true))!;
		assert.deepEqual(
			admissible(
				[null, { entry: live, verdict: null }],
				(scope) => scope,
				() => true,
				() => false
			),
			{ ok: false, error: 'connection_closed' }
		);
		const ticket = flight.insert(conn, actor, 'ok', true);
		flight.release_connection(conn);
		const closed = flight.take(ticket)!;
		assert.deepEqual(
			admissible(
				[{ entry: closed, verdict: null }],
				(scope) => scope,
				() => true,
				() => true
			),
			{ ok: false, error: 'connection_closed' }
		);
	});
});
