// @vitest-environment jsdom

/**
 * The labels context reaches the components that read it — their own text
 * and the failures they word — and a switch of the locale its getter reads
 * swaps their labels in place.
 *
 * @module
 */

import { describe, test, assert, vi, afterEach } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';

import { FUZ_APP_LABELS_EN, type FuzAppLabels } from '#lib/ui/fuz_app_labels.ts';
import type { AppSettingsRpc } from '#lib/ui/app_settings_state.svelte.ts';
import { JSONRPC_ERROR_CODES } from '#lib/http/jsonrpc_errors.ts';
import { rpc_error } from '#lib/testing/stub_api.ts';
import LabelsHarness from './LabelsHarness.svelte';

// vitest resolves the server builds, which can't mount — load the client builds
vi.mock('svelte', async () =>
	(await import('./svelte_client_test_helpers.ts')).import_svelte_client('.')
);

/** Labels that name their key and values, so a test sees which label rendered. */
const LABELS_XX = Object.fromEntries(
	Object.keys(FUZ_APP_LABELS_EN).map((key) => [
		key,
		(params?: Record<string, unknown>) =>
			params ? `xx:${key}:${Object.values(params).join(',')}` : `xx:${key}`
	])
) as unknown as FuzAppLabels;

/** Resolve pending microtasks and macrotasks, then flush Svelte's effects. */
const settle = async (): Promise<void> => {
	await new Promise((resolve) => setTimeout(resolve, 0));
	flushSync();
};

let cleanups: Array<() => void> = [];

afterEach(() => {
	for (const cleanup of cleanups.reverse()) cleanup();
	cleanups = [];
});

const mount_harness = async (): Promise<HTMLElement> => {
	const app_settings_rpc: AppSettingsRpc = {
		get: async () => {
			throw rpc_error('admin_required', JSONRPC_ERROR_CODES.forbidden);
		},
		update: async () => {
			throw rpc_error('admin_required', JSONRPC_ERROR_CODES.forbidden);
		}
	};
	const target = document.createElement('div');
	document.body.append(target);
	cleanups.push(() => target.remove());
	const component = mount(LabelsHarness, {
		target,
		props: { labels_by_locale: { en: FUZ_APP_LABELS_EN, xx: LABELS_XX }, app_settings_rpc }
	});
	cleanups.push(() => void unmount(component));
	await settle();
	return target;
};

const switch_locale = (target: HTMLElement): void => {
	const button = target.querySelector('.switch-locale');
	assert(button instanceof HTMLButtonElement);
	button.click();
	flushSync();
};

describe('fuz_app_labels_context', () => {
	test("Datatable's empty state and a worded failure read the context, and swap in place", async () => {
		const target = await mount_harness();
		const empty = target.querySelector('.datatable-empty');
		assert.ok(empty);
		assert.strictEqual(empty.textContent.trim(), 'no data');
		assert.include(target.textContent, 'You are not allowed to do that. (admin_required)');

		switch_locale(target);
		assert.strictEqual(empty.textContent.trim(), 'xx:no_data');
		assert.include(target.textContent, 'xx:error_with_code:xx:request_forbidden,admin_required');
		assert.notInclude(target.textContent, 'You are not allowed');

		switch_locale(target);
		assert.strictEqual(empty.textContent.trim(), 'no data');
	});
});
