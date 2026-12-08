// @vitest-environment jsdom

/**
 * Client-mount tests for `RoleGrantOfferInbox` — each row reads its own
 * pending state and error, so one row's accept never blocks or marks another.
 *
 * @module
 */

import { describe, test, assert, vi, afterEach } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';

import {
	RoleGrantOffersState,
	type RoleGrantOffersRpc
} from '#lib/ui/role_grant_offers_state.svelte.ts';
import {
	ERROR_ROLE_GRANT_OFFER_EXPIRED,
	ERROR_ROLE_GRANT_OFFER_NOT_FOUND,
	ERROR_ROLE_GRANT_OFFER_TERMINAL,
	type RoleGrantOfferAcceptOutput
} from '#lib/auth/role_grant_offer_action_specs.ts';
import { JSONRPC_ERROR_CODES } from '#lib/http/jsonrpc_errors.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';
import { create_stub_api, rpc_error } from '#lib/testing/stub_api.ts';
import RoleGrantOfferInboxHarness from './RoleGrantOfferInboxHarness.svelte';
import { make_offer } from './role_grant_offer_fixtures.ts';
import { make_deferred } from './async_test_helpers.ts';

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

const RECIPIENT_ID = '11111111-1111-1111-1111-111111111111' as Uuid;

/** A pending offer to `RECIPIENT_ID` that expires a day from now. */
const incoming_offer = (id: string) =>
	make_offer({
		id: id as Uuid,
		to_account_id: RECIPIENT_ID,
		expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
	});

const mount_inbox = async (
	rpc: Partial<RoleGrantOffersRpc>,
	actor_id: Uuid | null = null
): Promise<HTMLElement> => {
	const state = new RoleGrantOffersState({
		rpc: create_stub_api<RoleGrantOffersRpc>({
			list: async () => ({ offers: [] }),
			history: async () => ({ offers: [] }),
			...rpc
		}),
		account_id: () => RECIPIENT_ID,
		actor_id: () => actor_id
	});
	await state.fetch();
	const target = document.createElement('div');
	document.body.append(target);
	cleanups.push(() => target.remove());
	const component = mount(RoleGrantOfferInboxHarness, { target, props: { state } });
	cleanups.push(() => void unmount(component));
	await settle();
	return target;
};

const accept_buttons = (target: HTMLElement): Array<HTMLButtonElement> =>
	Array.from(target.querySelectorAll<HTMLButtonElement>('li button')).filter(
		(b) => b.textContent?.trim() === 'accept'
	);

const ACTOR_ID = '22222222-2222-4222-8222-222222222222' as Uuid;
const SIBLING_ACTOR_ID = '33333333-3333-4333-8333-333333333333' as Uuid;

describe('RoleGrantOfferInbox', () => {
	test("a row's accept failure shows on that row only, and never blocks another row", async () => {
		const first = incoming_offer('00000000-0000-4000-8000-000000000001');
		const second = incoming_offer('00000000-0000-4000-8000-000000000002');
		const pending = make_deferred<RoleGrantOfferAcceptOutput>();
		const target = await mount_inbox({
			list: async () => ({ offers: [first, second] }),
			accept: ({ offer_id }) =>
				offer_id === first.id
					? Promise.reject(
							rpc_error(ERROR_ROLE_GRANT_OFFER_EXPIRED, JSONRPC_ERROR_CODES.invalid_request)
						)
					: pending.promise
		});
		const rows = Array.from(target.querySelectorAll<HTMLElement>('li'));
		assert.strictEqual(rows.length, 2);

		const [accept_first, accept_second] = accept_buttons(target);
		accept_second!.click();
		await settle();
		assert.isTrue(accept_second!.disabled, 'the pending row disables its own accept');
		assert.isFalse(accept_first!.disabled, 'another row stays live');

		accept_first!.click();
		await settle();
		const [row_first, row_second] = Array.from(target.querySelectorAll<HTMLElement>('li'));
		const worded = 'This offer has expired.';
		assert.include(row_first!.textContent, worded);
		assert.notInclude(row_second!.textContent, worded);
		pending.reject(new Error('cleanup'));
		await settle();
	});

	test('a refusal the inbox names reads as its label, any other as its category and code', async () => {
		const answered = incoming_offer('00000000-0000-4000-8000-000000000001');
		const gone = incoming_offer('00000000-0000-4000-8000-000000000002');
		const target = await mount_inbox({
			list: async () => ({ offers: [answered, gone] }),
			accept: ({ offer_id }) =>
				Promise.reject(
					offer_id === answered.id
						? rpc_error(ERROR_ROLE_GRANT_OFFER_TERMINAL, JSONRPC_ERROR_CODES.invalid_request)
						: rpc_error(ERROR_ROLE_GRANT_OFFER_NOT_FOUND, JSONRPC_ERROR_CODES.not_found)
				)
		});
		for (const button of accept_buttons(target)) button.click();
		await settle();
		const [row_answered, row_gone] = Array.from(target.querySelectorAll<HTMLElement>('li'));
		assert.include(row_answered!.textContent, 'This offer was already answered or withdrawn.');
		assert.include(row_gone!.textContent, `Not found. (${ERROR_ROLE_GRANT_OFFER_NOT_FOUND})`);
	});

	test("a row targeted to another of the account's actors disables both decisions", async () => {
		const mine = {
			...incoming_offer('00000000-0000-4000-8000-000000000001'),
			to_actor_id: ACTOR_ID
		};
		const sibling = {
			...incoming_offer('00000000-0000-4000-8000-000000000002'),
			to_actor_id: SIBLING_ACTOR_ID
		};
		const account_grain = incoming_offer('00000000-0000-4000-8000-000000000003');
		const target = await mount_inbox(
			{ list: async () => ({ offers: [mine, sibling, account_grain] }) },
			ACTOR_ID
		);
		const rows = Array.from(target.querySelectorAll<HTMLElement>('li'));
		assert.strictEqual(rows.length, 3, 'every pending offer on the account is listed');
		let checked = 0;
		for (const row of rows) {
			const is_sibling = row.textContent.includes('for another of your actors');
			for (const button of row.querySelectorAll<HTMLButtonElement>('button')) {
				const label = button.textContent?.trim();
				if (label !== 'accept' && label !== 'decline') continue;
				assert.strictEqual(button.disabled, is_sibling, `${label} on a row`);
				checked++;
			}
		}
		assert.strictEqual(checked, 6, 'an accept and a decline per row');
		assert.strictEqual(
			rows.filter((row) => row.textContent.includes('for another of your actors')).length,
			1,
			"only the sibling's offer is marked"
		);
	});
});
