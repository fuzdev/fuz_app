/**
 * Shared helpers for client-mount (`*.dom.test.ts`) tests: settling Svelte's
 * effects after async work, and mounting a component into the document with
 * its teardown registered for `afterEach`.
 *
 * Import after the test file's `vi.mock('svelte', …)`, which swaps in the
 * client build these helpers mount with. Not itself a test file — no `.test.`
 * infix means vitest does not pick it up.
 *
 * @module
 */

import { afterEach } from 'vitest';
import { flushSync, mount, unmount, type Component } from 'svelte';

/** Resolve pending microtasks and macrotasks, then flush Svelte's effects. */
export const settle = async (): Promise<void> => {
	await new Promise((resolve) => setTimeout(resolve, 0));
	flushSync();
};

export interface DomMounts {
	/** Mounts `component` with `props` into a fresh element in the document, then settles. */
	mount_settled: <Props extends Record<string, any>>(
		component: Component<Props>,
		props: Props
	) => Promise<HTMLElement>;
	/** Runs `cleanup` after the current test, before the earlier-registered ones. */
	on_cleanup: (cleanup: () => void) => void;
}

/**
 * Registers an `afterEach` that unmounts what `mount_settled` mounted and runs
 * each `on_cleanup`, latest first. Call once, at a test file's top level.
 */
export const use_dom_mounts = (): DomMounts => {
	let cleanups: Array<() => void> = [];
	afterEach(() => {
		for (const cleanup of cleanups.reverse()) cleanup();
		cleanups = [];
	});
	const on_cleanup = (cleanup: () => void): void => {
		cleanups.push(cleanup);
	};
	return {
		mount_settled: async (component, props) => {
			const target = document.createElement('div');
			document.body.append(target);
			on_cleanup(() => target.remove());
			const instance = mount(component, { target, props });
			on_cleanup(() => void unmount(instance));
			await settle();
			return target;
		},
		on_cleanup
	};
};
