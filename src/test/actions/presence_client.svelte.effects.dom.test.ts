// @vitest-environment jsdom

/**
 * Tests for `PresenceClient` under Svelte's client runtime: the verbs called
 * from an `$effect` don't make it depend on the set state they touch, and the
 * client follows `PresenceRpc.connection` with its own effect.
 *
 * @module
 */

import { describe, test, assert, vi } from 'vitest';
import { flushSync } from 'svelte';

import { PresenceClient } from '#lib/actions/presence_client.svelte.ts';
import type { PresenceRpc } from '#lib/actions/presence_rpc.ts';

import { create_fake_presence_rpc } from './presence_client_fakes.ts';
import { settle as settle_tasks } from '../fake_timers.ts';

// vitest resolves the server builds, whose effects never run — load the client builds
vi.mock('svelte', async () =>
	(await import('../ui/svelte_client_test_helpers.ts')).import_svelte_client('.')
);
vi.mock('svelte/reactivity', async () =>
	(await import('../ui/svelte_client_test_helpers.ts')).import_svelte_client('./reactivity')
);

const SET = 'set_1';

/** Let queued work run, then flush Svelte's effects, twice over. */
const settle = async (): Promise<void> => {
	for (let i = 0; i < 2; i++) {
		await settle_tasks();
		flushSync();
	}
};

/** Run `body` in an `$effect`, counting its runs. */
const in_effect = (body: () => void | (() => void)) => {
	const counter = { runs: 0, stop: () => {} };
	counter.stop = $effect.root(() => {
		$effect(() => {
			counter.runs++;
			return body();
		});
	});
	return counter;
};

/** A fake rpc whose connection is reactive state. */
const create_reactive_rpc = () => {
	const fake = create_fake_presence_rpc();
	let connection: object | null = $state({});
	const rpc: PresenceRpc = {
		...fake.rpc,
		get connection() {
			return connection;
		}
	};
	return {
		...fake,
		rpc,
		set_reactive_connection: (c: object | null) => {
			connection = c;
		}
	};
};

describe('PresenceSetState verbs in an $effect', () => {
	test('a watch and a hold, ended in the teardown, run the effect once', async () => {
		const fake = create_fake_presence_rpc();
		const client = new PresenceClient(fake.rpc);
		const set = client.set(SET);
		await settle();
		const effect = in_effect(() => {
			void set.watch();
			void set.hold();
			return () => {
				void set.unwatch();
				void set.release();
			};
		});
		await settle();
		fake.take('presence_watch').answer_all();
		await settle();
		fake.take('presence_hold').answer_all();
		await settle();
		assert.isTrue(set.watching);
		assert.isTrue(set.held);
		assert.strictEqual(effect.runs, 1);
		assert.strictEqual(fake.calls.length, 0);

		effect.stop();
		await settle();
		fake.take('presence_unwatch').answer_all();
		await settle();
		fake.take('presence_release').answer_all();
		await settle();
		assert.strictEqual(fake.calls.length, 0);
		await client.dispose();
	});
});

describe('PresenceClient follows the connection', () => {
	test('a close and a reopen in one batch are still a new connection', async () => {
		const fake = create_reactive_rpc();
		const client = new PresenceClient(fake.rpc);
		const set = client.set(SET);
		void set.watch();
		await settle();
		fake.take('presence_watch').answer_all();
		await settle();
		assert.isTrue(set.watching);

		fake.set_reactive_connection(null);
		fake.set_reactive_connection({});
		await settle();
		assert.isFalse(set.watching);
		fake.take('presence_watch');
		void client.dispose(); // the watch stays unanswered
	});

	test('dispose stops following the connection', async () => {
		const fake = create_reactive_rpc();
		let reads = 0;
		const rpc: PresenceRpc = {
			...fake.rpc,
			get connection() {
				reads++;
				return fake.rpc.connection;
			}
		};
		const client = new PresenceClient(rpc);
		await settle();
		assert.isAbove(reads, 0, 'the client read the connection on its own');
		await client.dispose();
		const after = reads;
		fake.set_reactive_connection({});
		await settle();
		assert.strictEqual(reads, after);
	});
});
