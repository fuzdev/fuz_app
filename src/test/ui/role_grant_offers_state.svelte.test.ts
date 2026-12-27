// @vitest-environment jsdom

/**
 * Tests for `RoleGrantOffersState` — offer cache reducer, seed paths, and the
 * six-notification subscription handler.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import {
	create_role_grant_offers_rpc_adapter,
	RoleGrantOffersState,
	type RoleGrantOfferCreateParams,
	type RoleGrantOffersRpc
} from '#lib/ui/role_grant_offers_state.svelte.ts';
import { GRANT_SCOPE_PAIRED_MESSAGE } from '#lib/auth/role_grant_offer_action_specs.ts';
import type { RoleGrantOfferJson } from '#lib/auth/role_grant_offer_schema.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';
import {
	ROLE_GRANT_OFFER_ACCEPTED_NOTIFICATION_METHOD,
	ROLE_GRANT_OFFER_DECLINED_NOTIFICATION_METHOD,
	ROLE_GRANT_OFFER_RECEIVED_NOTIFICATION_METHOD,
	ROLE_GRANT_OFFER_RETRACTED_NOTIFICATION_METHOD,
	ROLE_GRANT_OFFER_SUPERSEDE_NOTIFICATION_METHOD,
	ROLE_GRANT_REVOKED_NOTIFICATION_METHOD
} from '#lib/auth/role_grant_offer_notifications.ts';
import { rpc_error } from '#lib/testing/stub_api.ts';
import { request_error_code } from './async_test_helpers.ts';

const RECIPIENT_ID = '11111111-1111-1111-1111-111111111111' as Uuid;
const OTHER_RECIPIENT_ID = '22222222-2222-2222-2222-222222222222' as Uuid;
const GRANTOR_ACTOR_ID = '33333333-3333-3333-3333-333333333333' as Uuid;
const OTHER_ACTOR_ID = '44444444-4444-4444-4444-444444444444' as Uuid;
const SCOPE_ID = '55555555-5555-4555-8555-555555555555' as Uuid;

let counter = 0;
const next_uuid = (): Uuid => {
	counter += 1;
	return `00000000-0000-0000-0000-${counter.toString().padStart(12, '0')}` as Uuid;
};

const pending_offer = (overrides: Partial<RoleGrantOfferJson> = {}): RoleGrantOfferJson => {
	const now = new Date();
	const base: RoleGrantOfferJson = {
		id: next_uuid(),
		from_actor_id: GRANTOR_ACTOR_ID,
		to_account_id: RECIPIENT_ID,
		to_actor_id: null,
		role: 'admin',
		scope_kind: null,
		scope_id: null,
		message: null,
		created_at: now.toISOString(),
		expires_at: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString(),
		accepted_at: null,
		declined_at: null,
		decline_reason: null,
		retracted_at: null,
		superseded_at: null,
		resulting_role_grant_id: null
	};
	return { ...base, ...overrides };
};

const rpc_stub = (partial: Partial<RoleGrantOffersRpc> = {}): RoleGrantOffersRpc => ({
	find: async () => ({ offers: [] }),
	history: async () => ({ offers: [] }),
	create: async () => {
		throw new Error('rpc.create not stubbed');
	},
	accept: async () => {
		throw new Error('rpc.accept not stubbed');
	},
	decline: async () => {
		throw new Error('rpc.decline not stubbed');
	},
	retract: async () => {
		throw new Error('rpc.retract not stubbed');
	},
	...partial
});

const create_state = (partial: Partial<RoleGrantOffersRpc> = {}): RoleGrantOffersState =>
	new RoleGrantOffersState({
		rpc: rpc_stub(partial),
		account_id: () => RECIPIENT_ID,
		actor_id: () => GRANTOR_ACTOR_ID
	});

describe('RoleGrantOffersState — seed', () => {
	test('fetch populates incoming from list', async () => {
		const offer = pending_offer();
		const state = create_state({ find: async () => ({ offers: [offer] }) });

		await state.fetch();

		assert.strictEqual(state.incoming.length, 1);
		assert.strictEqual(state.incoming[0]!.id, offer.id);
		assert.strictEqual(state.load.error, null);
	});

	test('fetch_history merges both directions into the cache', async () => {
		const incoming = pending_offer({
			from_actor_id: OTHER_ACTOR_ID
		});
		const outgoing = pending_offer({
			from_actor_id: GRANTOR_ACTOR_ID,
			to_account_id: OTHER_RECIPIENT_ID
		});
		const state = create_state({ history: async () => ({ offers: [incoming, outgoing] }) });

		await state.fetch_history();

		assert.strictEqual(state.history.length, 2);
		assert.strictEqual(state.incoming.length, 1);
		assert.strictEqual(state.incoming[0]!.id, incoming.id);
		assert.strictEqual(state.outgoing.length, 1);
		assert.strictEqual(state.outgoing[0]!.id, outgoing.id);
	});

	test('incoming sorts by soonest-expiry first', async () => {
		const later = pending_offer({ expires_at: new Date(Date.now() + 10_000_000).toISOString() });
		const sooner = pending_offer({ expires_at: new Date(Date.now() + 1_000_000).toISOString() });
		const state = create_state({ find: async () => ({ offers: [later, sooner] }) });

		await state.fetch();

		assert.strictEqual(state.incoming[0]!.id, sooner.id);
		assert.strictEqual(state.incoming[1]!.id, later.id);
	});

	test('incoming filters out expired rows', async () => {
		const expired = pending_offer({ expires_at: new Date(Date.now() - 1000).toISOString() });
		const state = create_state({ find: async () => ({ offers: [expired] }) });

		await state.fetch();

		assert.strictEqual(state.incoming.length, 0);
		assert.strictEqual(state.history.length, 1);
	});

	test('incoming filters out offers addressed elsewhere', async () => {
		const theirs = pending_offer({
			to_account_id: OTHER_RECIPIENT_ID
		});
		const state = create_state({ find: async () => ({ offers: [theirs] }) });

		await state.fetch();

		assert.strictEqual(state.incoming.length, 0);
	});

	test('fetch records RPC failure in error', async () => {
		const state = create_state({
			find: async () => {
				throw rpc_error('boom');
			}
		});

		await state.fetch();

		assert.strictEqual(request_error_code(state.load.error), 'boom');
	});
});

describe('RoleGrantOffersState — reducer', () => {
	test('role_grant_offer_received adds a new offer to incoming', () => {
		const state = create_state();
		const offer = pending_offer();

		state.apply_notification({
			method: ROLE_GRANT_OFFER_RECEIVED_NOTIFICATION_METHOD,
			params: { offer }
		});

		assert.strictEqual(state.incoming.length, 1);
		assert.strictEqual(state.incoming[0]!.id, offer.id);
	});

	test('role_grant_offer_retracted stamps the offer terminal and removes it from incoming', () => {
		const state = create_state();
		const offer = pending_offer();
		state.apply_notification({
			method: ROLE_GRANT_OFFER_RECEIVED_NOTIFICATION_METHOD,
			params: { offer }
		});
		assert.strictEqual(state.incoming.length, 1);

		const retracted: RoleGrantOfferJson = { ...offer, retracted_at: new Date().toISOString() };
		state.apply_notification({
			method: ROLE_GRANT_OFFER_RETRACTED_NOTIFICATION_METHOD,
			params: { offer: retracted }
		});

		assert.strictEqual(state.incoming.length, 0);
		assert.strictEqual(state.history.length, 1);
		assert.strictEqual(state.history[0]!.retracted_at, retracted.retracted_at);
	});

	test('role_grant_offer_accepted terminates the outgoing offer', () => {
		const state = create_state();
		const outgoing = pending_offer({
			to_account_id: OTHER_RECIPIENT_ID
		});
		// seed as outgoing via history stub style — drop directly via notification:
		state.apply_notification({
			method: ROLE_GRANT_OFFER_RECEIVED_NOTIFICATION_METHOD,
			params: { offer: outgoing }
		});
		assert.strictEqual(state.outgoing.length, 1);

		const accepted: RoleGrantOfferJson = {
			...outgoing,
			accepted_at: new Date().toISOString(),
			resulting_role_grant_id: next_uuid()
		};
		state.apply_notification({
			method: ROLE_GRANT_OFFER_ACCEPTED_NOTIFICATION_METHOD,
			params: { offer: accepted }
		});

		assert.strictEqual(state.outgoing.length, 0);
	});

	test('role_grant_offer_declined terminates the outgoing offer and preserves decline_reason', () => {
		const state = create_state();
		const outgoing = pending_offer({
			to_account_id: OTHER_RECIPIENT_ID
		});
		state.apply_notification({
			method: ROLE_GRANT_OFFER_RECEIVED_NOTIFICATION_METHOD,
			params: { offer: outgoing }
		});

		const declined: RoleGrantOfferJson = {
			...outgoing,
			declined_at: new Date().toISOString(),
			decline_reason: 'busy'
		};
		state.apply_notification({
			method: ROLE_GRANT_OFFER_DECLINED_NOTIFICATION_METHOD,
			params: { offer: declined }
		});

		assert.strictEqual(state.outgoing.length, 0);
		assert.strictEqual(state.history[0]!.decline_reason, 'busy');
	});

	test('role_grant_offer_supersede stamps an outgoing offer terminal', () => {
		const state = create_state();
		const outgoing = pending_offer({
			to_account_id: OTHER_RECIPIENT_ID
		});
		state.apply_notification({
			method: ROLE_GRANT_OFFER_RECEIVED_NOTIFICATION_METHOD,
			params: { offer: outgoing }
		});

		const superseded: RoleGrantOfferJson = {
			...outgoing,
			superseded_at: new Date().toISOString()
		};
		state.apply_notification({
			method: ROLE_GRANT_OFFER_SUPERSEDE_NOTIFICATION_METHOD,
			params: { offer: superseded, reason: 'sibling_accepted', cause_id: next_uuid() }
		});

		assert.strictEqual(state.outgoing.length, 0);
		assert.strictEqual(state.history[0]!.superseded_at, superseded.superseded_at);
	});

	test('role_grant_revoked is a no-op for the offer cache', () => {
		const state = create_state();
		const offer = pending_offer();
		state.apply_notification({
			method: ROLE_GRANT_OFFER_RECEIVED_NOTIFICATION_METHOD,
			params: { offer }
		});

		state.apply_notification({
			method: ROLE_GRANT_REVOKED_NOTIFICATION_METHOD,
			params: {
				role_grant_id: next_uuid(),
				role: 'admin',
				scope_kind: null,
				scope_id: null,
				reason: null
			}
		});

		assert.strictEqual(state.incoming.length, 1);
		assert.strictEqual(state.incoming[0]!.id, offer.id);
	});

	test('unknown methods are silently ignored', () => {
		const state = create_state();
		state.apply_notification({ method: 'totally_unrelated', params: {} });
		assert.strictEqual(state.history.length, 0);
	});

	test('malformed params are rejected without mutating state', () => {
		const state = create_state();
		state.apply_notification({
			method: ROLE_GRANT_OFFER_RECEIVED_NOTIFICATION_METHOD,
			params: { offer: { id: 'not-a-full-offer' } }
		});
		assert.strictEqual(state.history.length, 0);
	});
});

describe('RoleGrantOffersState — subscribe', () => {
	test('subscribe plumbs notifications through apply_notification', () => {
		const state = create_state();
		const offer = pending_offer();
		const captured: { handler: ((n: { method: string; params: unknown }) => void) | null } = {
			handler: null
		};
		const unsubscribe = state.subscribe((handler) => {
			captured.handler = handler;
			return () => {
				captured.handler = null;
			};
		});

		assert.ok(captured.handler);
		captured.handler({ method: ROLE_GRANT_OFFER_RECEIVED_NOTIFICATION_METHOD, params: { offer } });
		assert.strictEqual(state.incoming.length, 1);

		unsubscribe();
		assert.strictEqual(captured.handler, null);
	});
});

describe('RoleGrantOffersState — mutations', () => {
	test('create merges the returned offer into the cache', async () => {
		const offer = pending_offer({
			to_account_id: OTHER_RECIPIENT_ID
		});
		const state = create_state({ create: async () => ({ offer }) });

		await state.submit_create({ to_account_id: OTHER_RECIPIENT_ID, role: 'admin' });

		assert.strictEqual(state.outgoing.length, 1);
		assert.strictEqual(state.outgoing[0]!.id, offer.id);
	});

	test('submit_create returns the offer on success and undefined on failure', async () => {
		const offer = pending_offer({
			to_account_id: OTHER_RECIPIENT_ID
		});
		const ok_state = create_state({ create: async () => ({ offer }) });
		const ok_result = await ok_state.submit_create({
			to_account_id: OTHER_RECIPIENT_ID,
			role: 'admin'
		});
		assert.strictEqual(ok_result?.id, offer.id);

		const failing_state = create_state({
			create: async () => {
				throw rpc_error('role_not_web_grantable');
			}
		});
		const fail_result = await failing_state.submit_create({
			to_account_id: OTHER_RECIPIENT_ID,
			role: 'keeper'
		});
		assert.strictEqual(fail_result, undefined);
		assert.strictEqual(request_error_code(failing_state.create.error), 'role_not_web_grantable');
	});

	test('create forwards to_actor_id to the rpc and stamps the returned actor-grain offer', async () => {
		const target_actor_id = next_uuid();
		const captured: { params: Parameters<RoleGrantOffersRpc['create']>[0] | null } = {
			params: null
		};
		const offer = pending_offer({
			to_account_id: OTHER_RECIPIENT_ID,
			to_actor_id: target_actor_id
		});
		const state = create_state({
			create: async (params) => {
				captured.params = params;
				return { offer };
			}
		});

		await state.submit_create({
			to_account_id: OTHER_RECIPIENT_ID,
			to_actor_id: target_actor_id,
			role: 'admin'
		});

		assert.deepStrictEqual(captured.params, {
			to_account_id: OTHER_RECIPIENT_ID,
			to_actor_id: target_actor_id,
			role: 'admin'
		});
		assert.strictEqual(state.outgoing.length, 1);
		assert.strictEqual(state.outgoing[0]!.to_actor_id, target_actor_id);
	});

	test('create forwards a scoped offer as the scope_kind + scope_id pair', async () => {
		const captured: { params: Parameters<RoleGrantOffersRpc['create']>[0] | null } = {
			params: null
		};
		const offer = pending_offer({
			scope_kind: 'classroom',
			scope_id: SCOPE_ID
		});
		const state = create_state({
			create: async (params) => {
				captured.params = params;
				return { offer };
			}
		});

		await state.submit_create({
			to_account_id: OTHER_RECIPIENT_ID,
			role: 'teacher',
			scope_kind: 'classroom',
			scope_id: SCOPE_ID
		});

		assert.deepStrictEqual(captured.params, {
			to_account_id: OTHER_RECIPIENT_ID,
			role: 'teacher',
			scope_kind: 'classroom',
			scope_id: SCOPE_ID
		});
	});

	test('create refuses an unpaired scope without calling the rpc', async () => {
		let called = false;
		const state = create_state({
			create: async () => {
				called = true;
				return { offer: pending_offer() };
			}
		});
		// untyped callers can still hand a lone `scope_id`
		const unpaired = { to_account_id: OTHER_RECIPIENT_ID, role: 'teacher', scope_id: SCOPE_ID };
		const result = await state.submit_create(unpaired as unknown as RoleGrantOfferCreateParams);
		assert.strictEqual(result, undefined);
		assert.isFalse(called, 'no rpc for an unpaired scope');
		assert.deepStrictEqual(state.create.error, {
			kind: 'response',
			status: 400,
			code: 'invalid_params',
			message: GRANT_SCOPE_PAIRED_MESSAGE
		});
	});

	test('accept eagerly drops superseded siblings', async () => {
		const target = pending_offer();
		const sibling = pending_offer();
		const state = create_state({
			find: async () => ({ offers: [target, sibling] }),
			accept: async () => ({
				role_grant_id: next_uuid(),
				offer: {
					...target,
					accepted_at: new Date().toISOString(),
					resulting_role_grant_id: next_uuid()
				},
				superseded_offer_ids: [sibling.id]
			})
		});

		await state.fetch();
		assert.strictEqual(state.incoming.length, 2);

		await state.submit_accept(target.id);

		assert.strictEqual(state.incoming.length, 0);
		assert.strictEqual(state.history.length, 1, 'sibling was removed; accepted row kept');
		assert.strictEqual(state.history[0]!.id, target.id);
	});

	test('decline stamps the declined offer the server returns', async () => {
		const offer = pending_offer();
		const declined: RoleGrantOfferJson = {
			...offer,
			declined_at: new Date().toISOString(),
			decline_reason: 'no thanks'
		};
		const calls: Array<Parameters<RoleGrantOffersRpc['decline']>[0]> = [];
		const state = create_state({
			find: async () => ({ offers: [offer] }),
			decline: async (params) => {
				calls.push(params);
				return { offer: declined };
			}
		});
		await state.fetch();

		await state.submit_decline(offer.id, 'no thanks');

		assert.deepStrictEqual(calls, [{ offer_id: offer.id, reason: 'no thanks' }]);
		assert.strictEqual(state.incoming.length, 0);
		assert.deepStrictEqual(state.history, [declined]);
		assert.isTrue(state.decline.succeeded(offer.id));
	});

	test('retract stamps the retracted offer the server returns', async () => {
		const outgoing = pending_offer({
			to_account_id: OTHER_RECIPIENT_ID
		});
		const retracted: RoleGrantOfferJson = { ...outgoing, retracted_at: new Date().toISOString() };
		const state = create_state({
			history: async () => ({ offers: [outgoing] }),
			retract: async () => ({ offer: retracted })
		});
		await state.fetch_history();
		assert.strictEqual(state.outgoing.length, 1);

		await state.submit_retract(outgoing.id);

		assert.strictEqual(state.outgoing.length, 0);
		assert.deepStrictEqual(state.history, [retracted]);
	});

	test('a late pending copy never revives a terminal offer', async () => {
		const offer = pending_offer();
		const declined: RoleGrantOfferJson = { ...offer, declined_at: new Date().toISOString() };
		const state = create_state({
			find: async () => ({ offers: [offer] }),
			decline: async () => ({ offer: declined })
		});
		await state.fetch();
		await state.submit_decline(offer.id);

		// a received notification delivered after the decline answered, then a stale seed
		state.apply_notification({
			method: ROLE_GRANT_OFFER_RECEIVED_NOTIFICATION_METHOD,
			params: { offer }
		});
		await state.fetch();

		assert.deepStrictEqual(state.history, [declined]);
		assert.strictEqual(state.incoming.length, 0);
	});

	test('the terminal notification after a stamp leaves the offer as stamped', async () => {
		const offer = pending_offer();
		const declined: RoleGrantOfferJson = { ...offer, declined_at: new Date().toISOString() };
		const state = create_state({
			find: async () => ({ offers: [offer] }),
			decline: async () => ({ offer: declined })
		});
		await state.fetch();
		await state.submit_decline(offer.id);

		state.apply_notification({
			method: ROLE_GRANT_OFFER_DECLINED_NOTIFICATION_METHOD,
			params: { offer: declined }
		});

		assert.deepStrictEqual(state.history, [declined]);
	});
});

describe('RoleGrantOffersState — rpc params', () => {
	test('each verb passes its action input as one params object', async () => {
		const offer = pending_offer();
		const calls: Array<[string, unknown]> = [];
		const state = create_state({
			find: async (params) => {
				calls.push(['list', params]);
				return { offers: [offer] };
			},
			history: async (params) => {
				calls.push(['history', params]);
				return { offers: [] };
			},
			accept: async (params) => {
				calls.push(['accept', params]);
				return { role_grant_id: next_uuid(), offer, superseded_offer_ids: [] };
			},
			retract: async (params) => {
				calls.push(['retract', params]);
				return { offer: { ...offer, retracted_at: new Date().toISOString() } };
			}
		});

		await state.fetch();
		await state.fetch_history({ limit: 10, offset: 20 });
		await state.submit_accept(offer.id);
		await state.submit_retract(offer.id);

		assert.deepStrictEqual(calls, [
			['list', undefined],
			['history', { limit: 10, offset: 20 }],
			['accept', { offer_id: offer.id }],
			['retract', { offer_id: offer.id }]
		]);
	});
});

describe('RoleGrantOffersState — per-row verbs', () => {
	test('two declines run independently, each keeping its own error', async () => {
		const first = pending_offer();
		const second = pending_offer();
		const state = create_state({
			find: async () => ({ offers: [first, second] }),
			decline: async ({ offer_id }) => {
				if (offer_id === first.id) throw rpc_error('first_failed');
				return { offer: { ...second, declined_at: new Date().toISOString() } };
			}
		});
		await state.fetch();

		await Promise.all([state.submit_decline(first.id), state.submit_decline(second.id)]);

		assert.strictEqual(request_error_code(state.decline.error(first.id)), 'first_failed');
		assert.isTrue(state.decline.succeeded(second.id));
		assert.deepStrictEqual(
			state.incoming.map((o) => o.id),
			[first.id]
		);
	});

	test('pending is per row', async () => {
		const first = pending_offer();
		const second = pending_offer();
		let resolve_accept: (() => void) | undefined;
		const state = create_state({
			find: async () => ({ offers: [first, second] }),
			accept: ({ offer_id }) =>
				new Promise((resolve) => {
					resolve_accept = () =>
						resolve({
							role_grant_id: next_uuid(),
							offer: { ...first, id: offer_id },
							superseded_offer_ids: []
						});
				})
		});
		await state.fetch();

		const accepting = state.submit_accept(first.id);
		assert.isTrue(state.accept.loading(first.id));
		assert.isFalse(state.accept.loading(second.id));
		resolve_accept!();
		await accepting;
		assert.isFalse(state.accept.loading(first.id));
	});

	test('reset clears the per-row slots', async () => {
		const offer = pending_offer();
		const state = create_state({
			find: async () => ({ offers: [offer] }),
			retract: async () => {
				throw rpc_error('nope');
			}
		});
		await state.fetch();
		await state.submit_retract(offer.id);
		assert.strictEqual(request_error_code(state.retract.error(offer.id)), 'nope');

		state.reset();

		assert.isFalse(state.retract.has(offer.id));
	});
});

describe('RoleGrantOffersState — reset', () => {
	test('reset clears the cache and every slot', async () => {
		const offer = pending_offer();
		const state = create_state({ find: async () => ({ offers: [offer] }) });
		await state.fetch();
		assert.strictEqual(state.history.length, 1);

		state.reset();

		assert.strictEqual(state.history.length, 0);
		assert.strictEqual(state.load.error, null);
		assert.strictEqual(state.load.loading, false);
		assert.strictEqual(state.load.status, 'initial');
	});

	test('an answer that lands after a reset stays out of the cleared cache', async () => {
		const offer = pending_offer();
		const declined: RoleGrantOfferJson = { ...offer, declined_at: new Date().toISOString() };
		const accepted: RoleGrantOfferJson = { ...offer, accepted_at: new Date().toISOString() };
		const retracted: RoleGrantOfferJson = { ...offer, retracted_at: new Date().toISOString() };
		let release!: () => void;
		const answered = new Promise<void>((resolve) => (release = resolve));
		const state = create_state({
			find: () => answered.then(() => ({ offers: [offer] })),
			history: () => answered.then(() => ({ offers: [offer] })),
			create: () => answered.then(() => ({ offer })),
			accept: () =>
				answered.then(() => ({
					role_grant_id: next_uuid(),
					offer: accepted,
					superseded_offer_ids: []
				})),
			decline: () => answered.then(() => ({ offer: declined })),
			retract: () => answered.then(() => ({ offer: retracted }))
		});
		const calls: Record<string, () => Promise<unknown>> = {
			fetch: () => state.fetch(),
			fetch_history: () => state.fetch_history(),
			submit_create: () => state.submit_create({ to_account_id: RECIPIENT_ID, role: 'admin' }),
			submit_accept: () => state.submit_accept(offer.id),
			submit_decline: () => state.submit_decline(offer.id),
			submit_retract: () => state.submit_retract(offer.id)
		};

		const refilled: Array<string> = [];
		for (const [name, call] of Object.entries(calls)) {
			const pending = call();
			state.reset();
			release();
			await pending;
			if (state.history.length > 0) refilled.push(name);
			state.reset();
		}

		assert.deepStrictEqual(refilled, []);
	});

	test('a create superseded by another still lands in the cache', async () => {
		const first = pending_offer();
		const second = pending_offer();
		const answers = [first, second];
		const state = create_state({ create: async () => ({ offer: answers.shift()! }) });

		await Promise.all([
			state.submit_create({ to_account_id: RECIPIENT_ID, role: 'admin' }),
			state.submit_create({ to_account_id: RECIPIENT_ID, role: 'teacher' })
		]);

		assert.sameMembers(
			state.history.map((o) => o.id),
			[first.id, second.id]
		);
	});
});

describe('create_role_grant_offers_rpc_adapter', () => {
	test('each method calls its action through the api, passing the params on and the output back', async () => {
		const calls: Array<[string, unknown]> = [];
		const offer = pending_offer();
		/** An api method that records its call and answers `output`. */
		const record =
			<T>(method: string, output: T) =>
			async (input?: unknown): Promise<T> => {
				calls.push([method, input]);
				return output;
			};
		const found = { offers: [offer] };
		const past = { offers: [] };
		const created = { offer };
		const accepted = {
			role_grant_id: next_uuid(),
			offer,
			superseded_offer_ids: []
		};
		const declined = { ok: true as const, offer };
		const retracted = { ok: true as const, offer };
		const rpc = create_role_grant_offers_rpc_adapter({
			role_grant_offer_find: record('role_grant_offer_find', found),
			role_grant_offer_history: record('role_grant_offer_history', past),
			role_grant_offer_create: record('role_grant_offer_create', created),
			role_grant_offer_accept: record('role_grant_offer_accept', accepted),
			role_grant_offer_decline: record('role_grant_offer_decline', declined),
			role_grant_offer_retract: record('role_grant_offer_retract', retracted)
		});
		const create_params = { to_account_id: OTHER_RECIPIENT_ID, role: 'admin' };
		assert.strictEqual(await rpc.find(), found);
		assert.strictEqual(await rpc.history({ limit: 5 }), past);
		assert.strictEqual(await rpc.create(create_params), created);
		assert.strictEqual(await rpc.accept({ offer_id: offer.id }), accepted);
		assert.strictEqual(await rpc.decline({ offer_id: offer.id, reason: 'no' }), declined);
		assert.strictEqual(await rpc.retract({ offer_id: offer.id }), retracted);
		assert.deepEqual(calls, [
			['role_grant_offer_find', undefined],
			['role_grant_offer_history', { limit: 5 }],
			['role_grant_offer_create', create_params],
			['role_grant_offer_accept', { offer_id: offer.id }],
			['role_grant_offer_decline', { offer_id: offer.id, reason: 'no' }],
			['role_grant_offer_retract', { offer_id: offer.id }]
		]);
	});
});
