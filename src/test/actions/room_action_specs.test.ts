/**
 * Tests for the room verbs' wire (`actions/room_action_specs.ts`): the
 * escaped length the limiter charges, the room id grammar, the inputs'
 * strictness, and the specs' shape — each the twin of the Rust spine's
 * `fuz_actions::room` and `fuz_realtime::room_registry` rules.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';
import { is } from '@fuzdev/fuz_schema/schema.ts';

import {
	JSON_ESCAPE_MAX_EXPANSION,
	ROOM_ID_LENGTH_MAX,
	RoomId,
	RoomJoinInput,
	RoomSendInput,
	RoomIdInput,
	RoomMemberLeftParams,
	RoomSeatLostParams,
	RoomWatchEndedParams,
	all_room_action_specs,
	all_room_specs,
	json_escaped_len,
	room_notification_action_specs,
	room_notification_actions
} from '#lib/actions/room_action_specs.ts';
import { to_room_jsonrpc_error } from '#lib/actions/room_actions.ts';
import type { RoomError } from '#lib/actions/room_registry.ts';
import { EvictReason } from '#lib/actions/realtime_scope.ts';
import { utf8_length } from '#lib/actions/transports.ts';
import { compile_action_registry } from '#lib/actions/compile_action_registry.ts';
import { rpc_action } from '#lib/actions/action_types.ts';

/** What `JSON.stringify` writes for `text` inside its quotes, in UTF-8 bytes. */
const written = (text: string): number => utf8_length(JSON.stringify(text)) - 2;

describe('json_escaped_len', () => {
	test('is what JSON.stringify writes, for every ASCII character', () => {
		for (let code = 0; code <= 0x7f; code++) {
			const text = String.fromCharCode(code);
			assert.strictEqual(json_escaped_len(text), written(text), `U+${code.toString(16)}`);
		}
	});

	test('is what JSON.stringify writes, for the Rust table and non-ASCII text', () => {
		for (const text of [
			'',
			'plain',
			'é',
			'€',
			'\u{1f600}',
			'  ',
			'﻿',
			'a"b\\c\nd\u0000e\u001f\u007f'
		]) {
			assert.strictEqual(json_escaped_len(text), written(text), JSON.stringify(text));
		}
	});

	test('the classes the Rust twin pins', () => {
		assert.strictEqual(json_escaped_len('"\\'), 4);
		assert.strictEqual(json_escaped_len('\b\f\n\r\t'), 10);
		assert.strictEqual(json_escaped_len('\u0000\u000b\u001f'), 18);
		assert.strictEqual(json_escaped_len('\u007fé\u{1f600}'), 1 + 2 + 4);
		assert.strictEqual(json_escaped_len('\u0001'.repeat(10)), 10 * JSON_ESCAPE_MAX_EXPANSION);
	});

	test('a lone surrogate counts six, as JSON.stringify writes it', () => {
		for (const text of ['\ud800', '\udfff', 'a\ud83db', '\ude00\ud83d']) {
			assert.strictEqual(json_escaped_len(text), written(text), JSON.stringify(text));
		}
		assert.strictEqual(json_escaped_len('\ud800'), JSON_ESCAPE_MAX_EXPANSION);
		// never more than the expansion bound times the UTF-8 length
		for (const text of ['\ud800', '\u0001', '"']) {
			assert.isAtMost(json_escaped_len(text), JSON_ESCAPE_MAX_EXPANSION * utf8_length(text));
		}
	});
});

describe('RoomId', () => {
	test('is 1 to ROOM_ID_LENGTH_MAX printable ASCII characters', () => {
		for (const id of ['r', 'open:a', '!~', 'x'.repeat(ROOM_ID_LENGTH_MAX), '"'.repeat(8)]) {
			assert.ok(is(RoomId, id), id);
		}
		for (const id of [
			'',
			'x'.repeat(ROOM_ID_LENGTH_MAX + 1),
			'has space',
			'tab\there',
			'café',
			'\u007f',
			'nul\u0000'
		]) {
			assert.notOk(is(RoomId, id), JSON.stringify(id));
		}
	});
});

describe('the room inputs are strict', () => {
	const member = '0b4f5b0e-1c8a-4d63-9a51-1f0c2a3b4c5d';

	test('room_send: `to` is required, a member id or null', () => {
		assert.ok(is(RoomSendInput, { room_id: 'r', to: null, payload: 'p' }));
		assert.ok(is(RoomSendInput, { room_id: 'r', to: member, payload: 'p' }));
		assert.notOk(is(RoomSendInput, { room_id: 'r', payload: 'p' }));
		assert.notOk(is(RoomSendInput, { room_id: 'r', to: 'nope', payload: 'p' }));
		assert.notOk(is(RoomSendInput, { room_id: 'r', to: null, payload: 1 }));
		assert.notOk(is(RoomSendInput, { room_id: 'r', to: null, payload: 'p', x: 1 }));
	});

	test('room_join: state and rejoin_of optional, not nullable', () => {
		assert.ok(is(RoomJoinInput, { room_id: 'r' }));
		assert.ok(is(RoomJoinInput, { room_id: 'r', state: 's', rejoin_of: member, acting: member }));
		assert.notOk(is(RoomJoinInput, { room_id: 'r', state: null }));
		assert.notOk(is(RoomJoinInput, { room_id: 'r', rejoin_of: 'nope' }));
		assert.notOk(is(RoomJoinInput, { room_id: 'has space' }));
	});

	test('room_leave / room_watch / room_unwatch take a room id and the acting selector', () => {
		assert.ok(is(RoomIdInput, { room_id: 'r', acting: member }));
		assert.notOk(is(RoomIdInput, {}));
	});
});

describe('the room specs', () => {
	test('are actor-required, without side effects, and join and watch session-only on the account class', () => {
		assert.deepStrictEqual(
			all_room_action_specs.map((spec) => spec.method),
			['room_join', 'room_leave', 'room_send', 'room_state_set', 'room_watch', 'room_unwatch']
		);
		for (const spec of all_room_action_specs) {
			const expected = spec.method === 'room_join' || spec.method === 'room_watch';
			assert.deepStrictEqual(
				spec.auth,
				expected
					? { account: 'required', actor: 'required', credential_types: ['session'] }
					: { account: 'required', actor: 'required' },
				spec.method
			);
			assert.isFalse(spec.side_effects, spec.method);
			assert.strictEqual('rate_limit' in spec && spec.rate_limit === 'account', expected);
		}
	});

	test('compile as a registry, with the notifications registry-only', () => {
		const { action_map } = compile_action_registry(
			[
				...all_room_action_specs.map((spec) => rpc_action(spec, () => null)),
				...room_notification_actions
			],
			'WS action'
		);
		assert.strictEqual(action_map.size, all_room_action_specs.length);
		assert.deepStrictEqual(
			room_notification_action_specs.map((spec) => spec.method),
			[
				'room_member_joined',
				'room_member_left',
				'room_member_state',
				'room_message',
				'room_seat_lost',
				'room_watch_ended'
			]
		);
		assert.strictEqual(all_room_specs.length, 12);
	});
});

// the family's lists as one: that each verb declares what it throws isn't checked
describe('error_reasons', () => {
	test('the verbs together declare exactly the reasons to_room_jsonrpc_error gives', () => {
		// a `Record`, so the compiler refuses a `RoomError` this leaves out
		const room_errors: Record<RoomError, true> = {
			connection_closed: true,
			revoked: true,
			join_superseded: true,
			seat_moved: true,
			full: true,
			not_joined: true,
			member_not_found: true,
			payload_too_large: true,
			state_too_large: true,
			watch_limit: true
		};
		const answered = new Set<string>();
		for (const error of Object.keys(room_errors) as Array<RoomError>) {
			// answered `request_cancelled`, a standard error with no reason
			if (error === 'connection_closed') continue;
			const { reason } = to_room_jsonrpc_error(error).data as { reason: string };
			assert.isString(reason, error);
			answered.add(reason);
		}
		const declared = new Set(
			all_room_action_specs.flatMap((spec) => ('error_reasons' in spec ? spec.error_reasons : []))
		);
		assert.deepStrictEqual([...declared].sort(), [...answered].sort());
	});
});

describe('who hears why', () => {
	const member_id = '0b4f5b0e-1c8a-4d63-9a51-1f0c2a3b4c5d';

	test('room_member_left says who left and never why', () => {
		assert.isTrue(is(RoomMemberLeftParams, { room_id: 'line', seq: 3, member_id }));
		for (const reason of ['left', 'disconnected', 'moved', 'removed', 'withdrawn']) {
			assert.isFalse(
				is(RoomMemberLeftParams, { room_id: 'line', seq: 3, member_id, reason }),
				reason
			);
		}
		assert.isFalse(
			is(RoomMemberLeftParams, { room_id: 'line', seq: 3, member_id, moved_to: 'other' })
		);
	});

	test("room_seat_lost and room_watch_ended carry their own enums, the Rust twins' values", () => {
		for (const reason of ['moved', 'removed', 'access_ended', 'room_closed']) {
			assert.isTrue(
				is(RoomSeatLostParams, { room_id: 'line', member_id, reason, moved_to: null }),
				reason
			);
		}
		// `closed` is the eviction's own word, `room_closed` on a room's wire
		for (const reason of ['evicted', 'left', 'disconnected', 'withdrawn', 'closed']) {
			assert.isFalse(
				is(RoomSeatLostParams, { room_id: 'line', member_id, reason, moved_to: null }),
				reason
			);
		}
		for (const reason of ['removed', 'access_ended', 'room_closed']) {
			assert.isTrue(is(RoomWatchEndedParams, { room_id: 'line', reason }), reason);
		}
		for (const reason of ['evicted', 'moved', 'withdrawn', 'closed']) {
			assert.isFalse(is(RoomWatchEndedParams, { room_id: 'line', reason }), reason);
		}
	});

	test("an eviction's reasons are the Rust EvictReason's, its closed shared with presence", () => {
		for (const reason of ['removed', 'access_ended', 'closed']) {
			assert.isTrue(is(EvictReason, reason), reason);
		}
		for (const reason of ['room_closed', 'moved', 'withdrawn']) {
			assert.isFalse(is(EvictReason, reason), reason);
		}
	});
});
