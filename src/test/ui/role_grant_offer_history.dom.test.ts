// @vitest-environment jsdom

/**
 * Client-mount tests for `RoleGrantOfferHistory` — the direction column
 * against the viewer, and with none to compare against.
 *
 * @module
 */

import { describe, test, assert, vi, afterEach } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';

import {
	RoleGrantOffersState,
	type RoleGrantOffersRpc
} from '#lib/ui/role_grant_offers_state.svelte.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';
import { create_stub_api } from '#lib/testing/stub_api.ts';
import RoleGrantOfferHistoryHarness from './RoleGrantOfferHistoryHarness.svelte';
import { make_offer } from './role_grant_offer_fixtures.ts';
import { truncate_uuid } from '#lib/ui/ui_format.ts';

// vitest resolves the server builds, which can't mount — load the client builds
vi.mock('svelte', async () =>
	(await import('./svelte_client_test_helpers.ts')).import_svelte_client('.')
);
// the keyed slots' `SvelteMap` must be the reactive client one
vi.mock('svelte/reactivity', async () =>
	(await import('./svelte_client_test_helpers.ts')).import_svelte_client('./reactivity')
);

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

const VIEWER_ID = '22222222-2222-2222-2222-222222222222' as Uuid;
const OTHER_ID = '33333333-3333-3333-3333-333333333333' as Uuid;

const OFFERS = [
	make_offer({ id: 'offer-sent' as Uuid, from_actor_id: VIEWER_ID }),
	make_offer({ id: 'offer-received' as Uuid, from_actor_id: OTHER_ID })
];

/** Mount the history over `OFFERS` and read each row's direction cell. */
const read_directions = async (current_actor_id: string | null): Promise<Array<string>> => {
	const state = new RoleGrantOffersState({
		rpc: create_stub_api<RoleGrantOffersRpc>({
			list: async () => ({ offers: [] }),
			history: async () => ({ offers: OFFERS })
		}),
		account_id: () => null,
		actor_id: () => null
	});
	await state.fetch_history();
	const target = document.createElement('div');
	document.body.append(target);
	cleanups.push(() => target.remove());
	const component = mount(RoleGrantOfferHistoryHarness, {
		target,
		props: { state, current_actor_id }
	});
	cleanups.push(() => void unmount(component));
	await settle();
	const rows = Array.from(target.querySelectorAll('.datatable-row'));
	assert.strictEqual(rows.length, OFFERS.length);
	return rows.map((row) =>
		(row.querySelector('.datatable-cell')?.textContent ?? '').replace(/\s+/g, ' ').trim()
	);
};

describe('RoleGrantOfferHistory direction', () => {
	test('labels a row sent or received against the viewer', async () => {
		const directions = await read_directions(VIEWER_ID);
		assert.sameMembers(directions, ['sent to acct-1', `received from ${truncate_uuid(OTHER_ID)}`]);
	});

	test('with no viewer, shows `-` beside the sender', async () => {
		const directions = await read_directions(null);
		assert.sameMembers(directions, [
			`- from ${truncate_uuid(VIEWER_ID)}`,
			`- from ${truncate_uuid(OTHER_ID)}`
		]);
	});
});
