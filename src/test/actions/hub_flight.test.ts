/**
 * Tests for `actions/hub_flight.ts` — work in flight and its handles. The
 * twin of the Rust `fuz_realtime` `hub::flight` unit tests; `RoomRegistry`'s
 * own tests cover it composed.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';

import {
	Flight,
	flight_entry_poisoned_by,
	flight_handle_set,
	flight_handle_take,
	flight_handle_withdraw
} from '#lib/actions/hub_flight.ts';
import { create_uuid } from '#lib/primitive_schemas.ts';

describe('Flight', () => {
	test('take leaves nothing behind', () => {
		const flight: Flight<string, null> = new Flight(2);
		const conn = create_uuid();
		const a = flight.insert(conn, create_uuid(), 'a', null);
		const b = flight.insert(conn, create_uuid(), 'b', null);
		assert.strictEqual(flight.take(a)?.key, 'a');
		assert.strictEqual(flight.take(a), null);
		assert.ok(flight.take(b));
		assert.strictEqual(flight.size, 0);
		assert.strictEqual(flight.indexed_connections, 0);
		// with its index gone, nothing of the connection is refused
		assert.strictEqual(
			flight.refuse_on_connection(conn, 'superseded', () => true),
			0
		);
	});

	test('refusals keep the first', () => {
		const flight: Flight<string, null> = new Flight(2);
		const conn = create_uuid();
		const actor = create_uuid();
		const ticket = flight.insert(conn, actor, 'a', null);
		const other = flight.insert(create_uuid(), actor, 'a', null);
		assert.strictEqual(
			flight.refuse_on_connection(conn, 'superseded', () => true),
			1
		);
		// already refused: neither counted nor overwritten
		assert.strictEqual(
			flight.refuse_where('revoked', () => true),
			1
		);
		flight.release_connection(conn);
		assert.strictEqual(flight.take(ticket)?.refused, 'superseded');
		assert.strictEqual(flight.take(other)?.refused, 'revoked');
	});

	test('release refuses the connection’s entries', () => {
		const flight: Flight<string, null> = new Flight(2);
		const conn = create_uuid();
		const ticket = flight.insert(conn, create_uuid(), 'a', null);
		const kept = flight.insert(create_uuid(), create_uuid(), 'a', null);
		flight.release_connection(conn);
		assert.strictEqual(flight.take(ticket)?.refused, 'connection_closed');
		assert.strictEqual(flight.take(kept)?.refused, null);
	});

	test('evict refuses by actor and key and marks by scope', () => {
		const flight: Flight<string, null> = new Flight(2);
		const actor = create_uuid();
		let ticket = flight.insert(create_uuid(), actor, 'a', null);
		assert.strictEqual(flight.evict({ kind: 'key', key: 'b' }), 0);
		assert.strictEqual(flight.evict({ kind: 'scope', scope: 's0' }), 1);
		// a repeated scope marks once and still counts as reached
		assert.strictEqual(flight.evict({ kind: 'scope', scope: 's0' }), 1);
		assert.strictEqual(flight.evict({ kind: 'actor_in_scope', actor_id: actor, scope: 's1' }), 1);
		const entry = flight.take(ticket);
		assert.ok(entry);
		assert.ok(flight_entry_poisoned_by(entry, 's1'));
		assert.ok(!flight_entry_poisoned_by(entry, 's2'));
		assert.ok(!flight_entry_poisoned_by(entry, null));
		assert.strictEqual(entry.refused, null);

		// past the bound on marks it is refused outright
		ticket = flight.insert(create_uuid(), actor, 'a', null);
		for (const scope of ['s0', 's1', 's2']) flight.evict({ kind: 'scope', scope });
		assert.strictEqual(flight.take(ticket)?.refused, 'revoked');

		ticket = flight.insert(create_uuid(), actor, 'a', null);
		assert.strictEqual(flight.evict({ kind: 'actor_in_key', actor_id: actor, key: 'a' }), 1);
		// a refused entry is reached no more
		assert.strictEqual(flight.evict({ kind: 'actor', actor_id: actor }), 0);
		assert.strictEqual(flight.take(ticket)?.refused, 'revoked');
	});

	test('a handle forgets once, unless taken by its issuer', () => {
		const issuer = {};
		const other = {};
		const forgotten: Array<number> = [];
		const handle = (ticket: number): object => {
			const h = {};
			flight_handle_set(h, issuer, ticket, () => forgotten.push(ticket));
			return h;
		};
		const withdrawn = handle(1);
		flight_handle_withdraw(withdrawn);
		flight_handle_withdraw(withdrawn);
		assert.deepEqual(forgotten, [1]);
		const taken = handle(2);
		assert.strictEqual(flight_handle_take(taken, issuer), 2);
		assert.strictEqual(flight_handle_take(taken, issuer), null);
		flight_handle_withdraw(taken);
		assert.deepEqual(forgotten, [1]);
		// another issuer's admit releases it at the issuer
		assert.strictEqual(flight_handle_take(handle(3), other), null);
		assert.deepEqual(forgotten, [1, 3]);
	});
});
