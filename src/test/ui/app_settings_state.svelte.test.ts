// @vitest-environment jsdom

/**
 * Tests for `AppSettingsState` — the settings fetch and the `open_signup`
 * write, through the injected `AppSettingsRpc` adapter.
 *
 * @module
 */

import { describe, test, assert, vi } from 'vitest';

import { AppSettingsState, type AppSettingsRpc } from '#lib/ui/app_settings_state.svelte.ts';
import type { AppSettingsWithUsernameJson } from '#lib/auth/app_settings_schema.ts';
import { rpc_error } from '#lib/testing/stub_api.ts';
import { request_error_code } from './async_test_helpers.ts';

const settings = (open_signup: boolean): AppSettingsWithUsernameJson => ({
	open_signup,
	updated_at: null,
	updated_by: null,
	updated_by_username: null
});

const make_rpc = (overrides: Partial<AppSettingsRpc> = {}): AppSettingsRpc => ({
	get: vi.fn().mockResolvedValue({ settings: settings(false) }),
	update: vi.fn(async ({ open_signup }) => ({
		ok: true as const,
		settings: settings(open_signup)
	})),
	...overrides
});

describe('AppSettingsState.fetch', () => {
	test('starts with no settings, then holds the fetched ones', async () => {
		const state = new AppSettingsState({ get_rpc: () => make_rpc() });
		assert.strictEqual(state.settings, null);

		await state.fetch();
		assert.isFalse(state.settings?.open_signup);
		assert.isTrue(state.load.succeeded);
	});

	test('a failed fetch leaves settings null and surfaces the error', async () => {
		const rpc = make_rpc({ get: vi.fn().mockRejectedValue(rpc_error('forbidden')) });
		const state = new AppSettingsState({ get_rpc: () => rpc });
		await state.fetch();

		assert.isNull(state.settings);
		assert.strictEqual(request_error_code(state.load.error), 'forbidden');
	});
});

describe('superseded answers', () => {
	test('a superseded fetch does not overwrite the newer settings', async () => {
		const first = Promise.withResolvers<{ settings: AppSettingsWithUsernameJson }>();
		const rpc = make_rpc({
			get: vi
				.fn()
				.mockReturnValueOnce(first.promise)
				.mockResolvedValueOnce({ settings: settings(true) })
		});
		const state = new AppSettingsState({ get_rpc: () => rpc });
		const stale = state.fetch();
		await state.fetch();
		first.resolve({ settings: settings(false) });
		await stale;

		assert.isTrue(state.settings?.open_signup);
	});

	test('a superseded update does not overwrite the newer settings', async () => {
		const first = Promise.withResolvers<{ ok: true; settings: AppSettingsWithUsernameJson }>();
		const rpc = make_rpc({
			update: vi
				.fn()
				.mockReturnValueOnce(first.promise)
				.mockResolvedValueOnce({ ok: true, settings: settings(false) })
		});
		const state = new AppSettingsState({ get_rpc: () => rpc });
		const stale = state.update_open_signup(true);
		await state.update_open_signup(false);
		first.resolve({ ok: true, settings: settings(true) });
		await stale;

		assert.isFalse(state.settings?.open_signup);
	});

	test('a superseded update still counts when the newer one is refused', async () => {
		const first = Promise.withResolvers<{ ok: true; settings: AppSettingsWithUsernameJson }>();
		const rpc = make_rpc({
			update: vi.fn().mockReturnValueOnce(first.promise).mockRejectedValueOnce(new Error('refused'))
		});
		const state = new AppSettingsState({ get_rpc: () => rpc });
		const stale = state.update_open_signup(true);
		await state.update_open_signup(false);
		first.resolve({ ok: true, settings: settings(true) });
		await stale;

		assert.isTrue(state.settings?.open_signup);
	});
});

describe('a fetch and an update in flight together', () => {
	test('a fetch sent before an update does not put the old settings back', async () => {
		const got = Promise.withResolvers<{ settings: AppSettingsWithUsernameJson }>();
		const rpc = make_rpc({ get: vi.fn().mockReturnValueOnce(got.promise) });
		const state = new AppSettingsState({ get_rpc: () => rpc });
		const fetching = state.fetch();
		await state.update_open_signup(true);
		got.resolve({ settings: settings(false) });
		await fetching;

		assert.isTrue(state.settings?.open_signup);
		assert.isTrue(state.load.succeeded);
	});

	test('a fetch still counts when the update sent after it is refused', async () => {
		const got = Promise.withResolvers<{ settings: AppSettingsWithUsernameJson }>();
		const rpc = make_rpc({
			get: vi.fn().mockReturnValueOnce(got.promise),
			update: vi.fn().mockRejectedValueOnce(rpc_error('refused'))
		});
		const state = new AppSettingsState({ get_rpc: () => rpc });
		const fetching = state.fetch();
		await state.update_open_signup(true);
		got.resolve({ settings: settings(false) });
		await fetching;

		assert.isFalse(state.settings?.open_signup);
	});

	test('a fetch sent after an update answered counts', async () => {
		const state = new AppSettingsState({ get_rpc: () => make_rpc() });
		await state.update_open_signup(true);
		await state.fetch();

		assert.isFalse(state.settings?.open_signup);
	});
});

describe('AppSettingsState.update_open_signup', () => {
	test('sends the value and takes the server answer', async () => {
		const rpc = make_rpc();
		const state = new AppSettingsState({ get_rpc: () => rpc });
		await state.fetch();

		await state.update_open_signup(true);

		assert.deepStrictEqual(vi.mocked(rpc.update).mock.calls[0]?.[0], { open_signup: true });
		assert.isTrue(state.settings?.open_signup);
		assert.isTrue(state.update.succeeded);
	});

	test('the server answer wins over the requested value', async () => {
		const rpc = make_rpc({
			update: vi.fn().mockResolvedValue({ ok: true, settings: settings(false) })
		});
		const state = new AppSettingsState({ get_rpc: () => rpc });
		await state.fetch();

		await state.update_open_signup(true);
		assert.isFalse(state.settings?.open_signup);
	});

	test('a refused write keeps the last known settings and surfaces the error', async () => {
		const rpc = make_rpc({ update: vi.fn().mockRejectedValue(rpc_error('refused')) });
		const state = new AppSettingsState({ get_rpc: () => rpc });
		await state.fetch();

		await state.update_open_signup(true);

		assert.isFalse(state.settings?.open_signup, 'still the fetched value');
		assert.strictEqual(request_error_code(state.update.error), 'refused');
	});
});
