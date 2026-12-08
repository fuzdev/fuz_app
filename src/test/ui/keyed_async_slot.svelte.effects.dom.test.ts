// @vitest-environment jsdom

/**
 * Tests for `KeyedAsyncSlot` under Svelte's client runtime: its writes, called
 * from an `$effect`, don't make the effect depend on the map they change.
 *
 * @module
 */

import { describe, test, assert, vi } from 'vitest';
import { flushSync } from 'svelte';

import { KeyedAsyncSlot } from '#lib/ui/keyed_async_slot.svelte.ts';

// vitest resolves the server builds, whose effects never run — load the client builds
vi.mock('svelte', async () =>
	(await import('./svelte_client_test_helpers.ts')).import_svelte_client('.')
);
vi.mock('svelte/reactivity', async () =>
	(await import('./svelte_client_test_helpers.ts')).import_svelte_client('./reactivity')
);

/** Run `body` in an `$effect`, counting its runs. */
const in_effect = (body: () => void) => {
	const counter = { runs: 0, stop: () => {} };
	counter.stop = $effect.root(() => {
		$effect(() => {
			counter.runs++;
			body();
		});
	});
	flushSync();
	return counter;
};

/** A slot holding `a` and `b`, both resolved. */
const create_filled = async (): Promise<KeyedAsyncSlot<string, number>> => {
	const slot: KeyedAsyncSlot<string, number> = new KeyedAsyncSlot();
	await slot.run('a', () => Promise.resolve(1));
	await slot.run('b', () => Promise.resolve(2));
	return slot;
};

describe('KeyedAsyncSlot writes in an $effect', () => {
	test('reset runs the effect once, through later writes to the map', async () => {
		const slot = await create_filled();
		const effect = in_effect(() => slot.reset());
		assert.strictEqual(slot.size, 0);
		await slot.run('c', () => Promise.resolve(3));
		slot.delete('c');
		flushSync();
		assert.strictEqual(effect.runs, 1);
		effect.stop();
	});

	test('delete, abort, and abort_all run the effect once', async () => {
		const slot = await create_filled();
		const effect = in_effect(() => {
			slot.delete('a');
			slot.abort('b');
			slot.abort_all();
		});
		assert.ok(!slot.has('a'));
		await slot.run('c', () => Promise.resolve(3));
		slot.reset();
		flushSync();
		assert.strictEqual(effect.runs, 1);
		effect.stop();
	});

	test('run runs the effect once as it adds its key', async () => {
		const slot: KeyedAsyncSlot<string, number> = new KeyedAsyncSlot();
		const effect = in_effect(() => void slot.run('a', () => Promise.resolve(1)));
		await Promise.resolve();
		await slot.run('b', () => Promise.resolve(2));
		slot.delete('b');
		flushSync();
		assert.strictEqual(effect.runs, 1);
		assert.ok(slot.has('a'));
		effect.stop();
	});

	test('a getter in the effect still tracks the map', async () => {
		const slot = await create_filled();
		const effect = in_effect(() => assert.isAtLeast(slot.size, 0));
		slot.delete('a');
		flushSync();
		assert.strictEqual(effect.runs, 2);
		effect.stop();
	});
});
