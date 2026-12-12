/**
 * Holds `TESTING_BACKDOOR_METHODS` to the `_testing_*` actions fuz_app's spine
 * binary mounts, so a backdoor added to the binary fails until it is listed
 * (and, through the testing-backdoor suite's params record, given params),
 * and `ROOM_TESTING_BACKDOOR_METHODS`, `PRESENCE_TESTING_BACKDOOR_METHODS`, and
 * `TESTING_GATE_BACKDOOR_METHODS` to their entries and to what
 * `create_testing_room_actions`, `create_testing_presence_actions`, and
 * `create_testing_gate_actions` build.
 *
 * @module
 */

import { assert, test } from 'vitest';

import { ConnectionRegistry } from '#lib/actions/connection_registry.ts';
import {
	create_spine_live_rpc_endpoints,
	create_spine_presence_registry,
	create_spine_room_registry
} from '#lib/testing/cross_backend/full_spine_mount.ts';
import {
	CONSUMER_TESTING_BACKDOOR_METHODS,
	PRESENCE_TESTING_BACKDOOR_METHODS,
	RUST_STANDARD_TESTING_BACKDOOR_METHODS,
	ROOM_TESTING_BACKDOOR_METHODS,
	TESTING_BACKDOOR_METHODS,
	TESTING_GATE_BACKDOOR_METHODS
} from '#lib/testing/cross_backend/spine_surface_constants.ts';
import {
	create_testing_gate_actions,
	create_testing_presence_actions,
	create_testing_room_actions
} from '#lib/testing/cross_backend/testing_reset_actions.ts';
import { TestingGate } from '#lib/testing/cross_backend/testing_gate.ts';
import { TESTING_METHOD_PREFIX } from '#lib/testing/surface_invariants.ts';

test("the known backdoors are exactly the spine binary's `_testing_*` actions", () => {
	const mounted = create_spine_live_rpc_endpoints()
		.flatMap((endpoint) => endpoint.actions.map((action) => action.spec.method))
		.filter((method) => method.startsWith(TESTING_METHOD_PREFIX));
	assert.deepStrictEqual([...TESTING_BACKDOOR_METHODS].sort(), [...mounted].sort());
	assert.strictEqual(new Set(TESTING_BACKDOOR_METHODS).size, TESTING_BACKDOOR_METHODS.length);
});

test('the room backdoors are exactly the known `_testing_room_*` ones', () => {
	assert.deepStrictEqual(
		[...ROOM_TESTING_BACKDOOR_METHODS],
		TESTING_BACKDOOR_METHODS.filter((m) => m.startsWith('_testing_room_'))
	);
});

test('the room factory builds exactly the room backdoors, in their order', () => {
	const registry = create_spine_room_registry(new ConnectionRegistry({ log: null }));
	assert.deepStrictEqual(
		create_testing_room_actions(registry).map((action) => action.spec.method),
		[...ROOM_TESTING_BACKDOOR_METHODS]
	);
});

test('the presence backdoors are exactly the known `_testing_presence_*` ones', () => {
	assert.deepStrictEqual(
		[...PRESENCE_TESTING_BACKDOOR_METHODS],
		TESTING_BACKDOOR_METHODS.filter((m) => m.startsWith('_testing_presence_'))
	);
});

test('the presence factory builds exactly the presence backdoors, in their order', () => {
	const registry = create_spine_presence_registry(new ConnectionRegistry({ log: null }));
	assert.deepStrictEqual(
		create_testing_presence_actions(registry, new TestingGate()).map(
			(action) => action.spec.method
		),
		[...PRESENCE_TESTING_BACKDOOR_METHODS]
	);
});

test('the gate backdoor is the known `_testing_gate`, and its factory builds it', () => {
	assert.deepStrictEqual(
		[...TESTING_GATE_BACKDOOR_METHODS],
		TESTING_BACKDOOR_METHODS.filter((m) => m === '_testing_gate')
	);
	assert.deepStrictEqual(
		create_testing_gate_actions(new TestingGate()).map((action) => action.spec.method),
		[...TESTING_GATE_BACKDOOR_METHODS]
	);
});

test("the Rust kit's backdoors are distinct consumer backdoors", () => {
	assert.strictEqual(
		new Set(RUST_STANDARD_TESTING_BACKDOOR_METHODS).size,
		RUST_STANDARD_TESTING_BACKDOOR_METHODS.length
	);
	for (const method of RUST_STANDARD_TESTING_BACKDOOR_METHODS) {
		assert.include(CONSUMER_TESTING_BACKDOOR_METHODS, method);
	}
});
