import '../assert_dev_env.ts';

/**
 * Cross-process **presence** suite — the WebSocket-only presence verbs
 * (`create_presence_actions`) and the notifications their registry fans out,
 * held to one wire on both spines.
 *
 * Runs against a backend mounting the presence verbs on `ws_path` over a
 * registry at the default bounds, taking any credential, with the test
 * presence authorizer (`test_presence_authorize`, the twin of the Rust stub's
 * `TestPresenceAuthorize`: the set id's prefix picks the rule) — what
 * `capabilities.presence` declares. Each case names fresh sets, so no case
 * reads another's; the per-test `_testing_reset` drops every set besides.
 *
 * Pinned: a watch's snapshot; an actor's first hold telling the watchers
 * `presence_joined`, a later hold (another tab, or the same tab again,
 * answered held) silent, and its last hold's end `presence_left`, each with
 * its set's `seq`, which only those two move; a batch answering the allowed
 * sets in order, each once, a denied one absent; the cap counting actors, not
 * holds, a verdict's cap of 0 holding no one new; the refusals' codes and
 * reasons (`presence_set_ids_too_many`, `presence_watch_limit`,
 * `presence_hold_limit`, the invalid set id as the input schema's reasonless
 * refusal, and `method_not_found` over HTTP); eviction through
 * `_testing_presence_evict` and withdrawal through
 * `_testing_presence_withdraw`, `presence_hold_lost` naming the actor told to
 * each connection whose hold the server ended and no other, its person still
 * present or not,
 * `presence_watch_ended` to each watch an eviction ended, the set hearing one
 * `presence_left` per actor no longer present and never why; a closed socket's
 * holds released; a server publish through `_testing_presence_publish`
 * reaching each watch once, or the named actors' alone, never a hold alone,
 * and no one evicted before it. Error messages are not compared — codes and
 * `data.reason` are the contract. The presence verbs' action-manifest entries
 * (`transport: 'ws'`) are the manifest parity gate's.
 *
 * Gated on `capabilities.ws` and `capabilities.presence`. A backend declaring
 * `presence` declares `_testing_presence_evict`, `_testing_presence_withdraw`,
 * and `_testing_presence_publish` too, which the eviction, withdrawal, and
 * publish cases drive and `describe_spine_cross_suites` requires.
 * Cross-process only.
 *
 * @module
 */

import { assert, describe } from 'vitest';

import {
	DEFAULT_PRESENCE_MAX_HOLDS_PER_CONNECTION,
	DEFAULT_PRESENCE_MAX_SET_IDS_PER_REQUEST,
	DEFAULT_PRESENCE_MAX_WATCHES_PER_CONNECTION,
	ERROR_PRESENCE_HOLD_LIMIT,
	ERROR_PRESENCE_SET_IDS_TOO_MANY,
	ERROR_PRESENCE_WATCH_LIMIT,
	all_presence_action_specs,
	type PresenceSnapshot
} from '../../actions/presence_action_specs.ts';
import { JSONRPC_ERROR_CODES } from '../../http/jsonrpc_errors.ts';
import { rpc_call, rpc_call_non_browser } from '../rpc_helpers.ts';
import {
	is_notification_with,
	is_response_for,
	type JsonrpcErrorResponseFrame,
	type JsonrpcNotificationFrame,
	type WsClient
} from '../transports/ws_client.ts';
import { type BackendCapabilities, requires, test_if } from './capabilities.ts';
import type { SetupTest, TestFixture } from './setup.ts';
import { SPINE_RPC_PATH, TESTING_PRESENCE_PUBLISHED_METHOD } from './spine_surface_constants.ts';
import { open_session_ws, type WsEndpointTarget, type WsSessionAccount } from './ws_endpoint.ts';

/** Bound on every wait a broken case could otherwise turn into a hang. */
const WAIT_MS = 5000;

/** Configuration for `describe_presence_ws_cross_tests`. */
export interface PresenceWsCrossTestOptions extends WsEndpointTarget {
	/** Per-test fixture producer (`default_cross_process_setup(handle)`). */
	readonly setup_test: SetupTest;
	/** Backend capability flags; every case gates on `ws` and `presence`. */
	readonly capabilities: BackendCapabilities;
	/** JSON-RPC endpoint path. Default `SPINE_RPC_PATH`. */
	readonly rpc_path?: string;
}

/** A JSON-RPC error object, as a refusal carries it. */
interface PresenceRefusal {
	readonly code: number;
	readonly message: string;
	readonly data?: { readonly reason?: string };
}

/**
 * Register the presence suite (module doc).
 *
 * @param options - the backend, its capabilities, and the fixture producer
 */
export const describe_presence_ws_cross_tests = (options: PresenceWsCrossTestOptions): void => {
	const { setup_test, capabilities, rpc_path = SPINE_RPC_PATH } = options;
	const enabled = requires(capabilities, ['ws', 'presence']);

	let next_id = 0;
	let next_set = 0;
	/** A fresh set id under `prefix` (`open:`, `scoped:<scope>:`, …), unique to the run. */
	const set = (prefix: string): string =>
		`${prefix}${++next_set}-${Math.random().toString(36).slice(2, 10)}`;

	const open = (account: WsSessionAccount): Promise<WsClient> =>
		open_session_ws(options, account, { admitted: true, default_timeout_ms: WAIT_MS });

	/** A request's result, failing on an error. */
	const call = <R = unknown>(ws: WsClient, method: string, params: unknown): Promise<R> =>
		ws.request<R>(`presence_${++next_id}`, method, params, WAIT_MS);

	const watch = async (ws: WsClient, set_ids: Array<string>): Promise<Array<PresenceSnapshot>> =>
		(await call<{ snapshots: Array<PresenceSnapshot> }>(ws, 'presence_watch', { set_ids }))
			.snapshots;
	const hold = async (ws: WsClient, set_ids: Array<string>): Promise<Array<string>> =>
		(await call<{ set_ids: Array<string> }>(ws, 'presence_hold', { set_ids })).set_ids;
	const release = async (ws: WsClient, set_ids: Array<string>): Promise<Array<string>> =>
		(await call<{ set_ids: Array<string> }>(ws, 'presence_release', { set_ids })).set_ids;

	/** A request's error, failing on a result. */
	const refused = async (
		ws: WsClient,
		method: string,
		params: unknown
	): Promise<PresenceRefusal> => {
		const id = `presence_${++next_id}`;
		await ws.send({ jsonrpc: '2.0', id, method, params });
		const frame = await ws.wait_for<Partial<JsonrpcErrorResponseFrame>>(
			is_response_for(id),
			WAIT_MS
		);
		if (!frame.error) assert.fail(`${method}: expected a refusal, got ${JSON.stringify(frame)}`);
		return frame.error as PresenceRefusal;
	};

	/** Assert a refusal's code and `data.reason` (`undefined` for none). */
	const assert_refusal = (
		error: PresenceRefusal,
		code: number,
		reason: string | undefined,
		label: string
	): void => {
		assert.strictEqual(error.code, code, `${label}: code (${JSON.stringify(error)})`);
		assert.strictEqual(error.data?.reason, reason, `${label}: data.reason`);
	};

	/** The params of the first `method` notification for `set_id` matching `match`. */
	const heard = async <P extends { set_id: string }>(
		ws: WsClient,
		method: string,
		set_id: string,
		match: (params: P) => boolean = () => true
	): Promise<unknown> =>
		(
			await ws.wait_for(
				is_notification_with<P>(method, (p) => p.set_id === set_id && match(p)),
				WAIT_MS
			)
		).params;

	/** The params of every `method` notification received so far, for `set_id` when given. */
	const received = (ws: WsClient, method: string, set_id?: string): Array<unknown> =>
		ws.messages
			.filter(
				(m): m is JsonrpcNotificationFrame<{ set_id?: string }> =>
					(m as { method?: unknown }).method === method
			)
			.filter((m) => set_id === undefined || m.params.set_id === set_id)
			.map((m) => m.params);

	/** Every presence event for `set_id` received so far, as `[method, params]`. */
	const events = (ws: WsClient, set_id: string): Array<[string, unknown]> =>
		ws.messages
			.filter(
				(m): m is JsonrpcNotificationFrame<{ set_id?: string }> =>
					typeof (m as { method?: unknown }).method === 'string' &&
					(m as { method: string }).method.startsWith('presence_') &&
					(m as JsonrpcNotificationFrame<{ set_id?: string }>).params?.set_id === set_id
			)
			.map((m) => [m.method, m.params]);

	/**
	 * A round trip on each client: a server-side call queued its frames before
	 * it answered, and a connection's frames go out in order, so once this
	 * answers, every frame the call sent a client has arrived.
	 */
	const flush = async (clients: ReadonlyArray<WsClient>): Promise<void> => {
		for (const ws of clients) await release(ws, [set('open:')]);
	};

	/** Daemon-token RPC, for the `_testing_*` seams. */
	const backdoor = async <R>(
		fixture: TestFixture,
		method: string,
		params?: unknown
	): Promise<R> => {
		const result = await rpc_call_non_browser({
			app: fixture.fresh_transport({ origin: null }),
			path: rpc_path,
			method,
			params,
			headers: fixture.create_daemon_token_headers()
		});
		if (!result.ok) assert.fail(`${method} failed: ${JSON.stringify(result)}`);
		return result.result as R;
	};

	/** Close every client, whatever a case left open. */
	const close_all = async (clients: ReadonlyArray<WsClient>): Promise<void> => {
		await Promise.all(clients.map((client) => client.close()));
	};

	describe('presence over the socket (cross-process)', () => {
		test_if(
			enabled,
			"an actor's first hold joins, a later one is silent, and its last leaves, in seq order",
			async () => {
				const fixture = await setup_test();
				const alice = await fixture.create_account();
				const watcher = await open(await fixture.create_account());
				const tab1 = await open(alice);
				const tab2 = await open(alice);
				const clients = [watcher, tab1, tab2];
				try {
					const set_id = set('open:');
					assert.deepStrictEqual(await watch(watcher, [set_id]), [{ set_id, seq: 0, members: [] }]);
					assert.deepStrictEqual(await hold(tab1, [set_id]), [set_id]);
					assert.deepStrictEqual(await heard(watcher, 'presence_joined', set_id), {
						set_id,
						seq: 1,
						member: { actor_id: alice.actor.id }
					});
					// another tab, and the same tab again: answered held, and silent
					assert.deepStrictEqual(await hold(tab2, [set_id]), [set_id]);
					assert.deepStrictEqual(await hold(tab1, [set_id]), [set_id]);
					// a late watch sees one member for the two holds, at the same seq
					const late = await open(await fixture.create_account());
					clients.push(late);
					assert.deepStrictEqual(await watch(late, [set_id]), [
						{ set_id, seq: 1, members: [{ actor_id: alice.actor.id }] }
					]);

					// a hold that isn't the actor's last ends silently
					assert.deepStrictEqual(await release(tab1, [set_id, set('open:')]), [set_id]);
					assert.deepStrictEqual(await release(tab1, [set_id]), [], 'a release is idempotent');
					await flush(clients);
					assert.deepStrictEqual(events(watcher, set_id), [
						['presence_joined', { set_id, seq: 1, member: { actor_id: alice.actor.id } }]
					]);
					assert.deepStrictEqual(await release(tab2, [set_id]), [set_id]);
					for (const ws of [watcher, late]) {
						assert.deepStrictEqual(await heard(ws, 'presence_left', set_id), {
							set_id,
							seq: 2,
							actor_id: alice.actor.id
						});
					}
					await flush(clients);
					// a holder hears nothing of its own holds, and no one learns why
					for (const ws of [tab1, tab2]) assert.deepStrictEqual(events(ws, set_id), []);
					assert.deepStrictEqual(received(watcher, 'presence_hold_lost'), []);
					assert.deepStrictEqual(
						await call(watcher, 'presence_unwatch', { set_ids: [set_id, set_id] }),
						{ set_ids: [set_id] }
					);
				} finally {
					await close_all(clients);
				}
			}
		);

		test_if(enabled, 'a batch answers the allowed sets in order, each once', async () => {
			const fixture = await setup_test();
			const account = await fixture.create_account();
			const ws = await open(account);
			try {
				const [a, b] = [set('open:'), set('scoped:g:')];
				const [denied, watch_only, zero] = [set('closed:'), set('watch:'), set('zero:')];
				assert.deepStrictEqual(
					(await watch(ws, [b, denied, a, b, watch_only, zero])).map((s) => s.set_id),
					[b, a, watch_only, zero]
				);
				assert.deepStrictEqual(await hold(ws, [a, denied, watch_only, b, a, zero]), [a, b]);
				assert.deepStrictEqual(await hold(ws, []), []);
				assert.deepStrictEqual(await watch(ws, []), []);
			} finally {
				await ws.close();
			}
		});

		test_if(enabled, 'the cap counts actors present, not their holds', async () => {
			const fixture = await setup_test();
			const [alice, bob, carol] = [
				await fixture.create_account(),
				await fixture.create_account(),
				await fixture.create_account()
			];
			const a1 = await open(alice);
			const a2 = await open(alice);
			const b = await open(bob);
			const c = await open(carol);
			const clients = [a1, a2, b, c];
			try {
				const pair = set('pair:');
				assert.deepStrictEqual(await hold(a1, [pair]), [pair]);
				assert.deepStrictEqual(await hold(b, [pair]), [pair]);
				// full: a third actor is absent from the answer
				assert.deepStrictEqual(await hold(c, [pair]), []);
				// another tab of a present actor is never refused as full
				assert.deepStrictEqual(await hold(a2, [pair]), [pair]);
				const [snapshot] = await watch(c, [pair]);
				assert.deepStrictEqual(
					snapshot!.members.map((m) => m.actor_id).sort(),
					[alice.actor.id, bob.actor.id].sort()
				);
				assert.strictEqual(snapshot!.seq, 2);
				// a cap of 0 holds no one new; the set is watched all the same
				const zero = set('zero:');
				assert.deepStrictEqual(await hold(a1, [zero]), []);
				assert.deepStrictEqual(await watch(a1, [zero]), [{ set_id: zero, seq: 0, members: [] }]);
			} finally {
				await close_all(clients);
			}
		});

		test_if(enabled, 'refusals answer their codes and reasons', async () => {
			const fixture = await setup_test();
			const account = await fixture.create_account();
			const ws = await open(account);
			try {
				for (const { method } of all_presence_action_specs) {
					assert_refusal(
						await refused(ws, method, {
							set_ids: Array(DEFAULT_PRESENCE_MAX_SET_IDS_PER_REQUEST + 1).fill(set('open:'))
						}),
						JSONRPC_ERROR_CODES.invalid_params,
						ERROR_PRESENCE_SET_IDS_TOO_MANY,
						`${method} past the batch bound`
					);
					// an invalid set id is the input schema's refusal, with no reason
					assert_refusal(
						await refused(ws, method, { set_ids: ['has space'] }),
						JSONRPC_ERROR_CODES.invalid_params,
						undefined,
						`${method} an invalid set id`
					);
				}
				const fill = (count: number): Array<string> =>
					Array.from({ length: count }, () => set('open:'));
				assert.strictEqual(
					(await watch(ws, fill(DEFAULT_PRESENCE_MAX_WATCHES_PER_CONNECTION))).length,
					DEFAULT_PRESENCE_MAX_WATCHES_PER_CONNECTION
				);
				assert_refusal(
					await refused(ws, 'presence_watch', { set_ids: [set('open:')] }),
					JSONRPC_ERROR_CODES.conflict,
					ERROR_PRESENCE_WATCH_LIMIT,
					'a watch past the bound'
				);
				assert.strictEqual(
					(await hold(ws, fill(DEFAULT_PRESENCE_MAX_HOLDS_PER_CONNECTION))).length,
					DEFAULT_PRESENCE_MAX_HOLDS_PER_CONNECTION
				);
				assert_refusal(
					await refused(ws, 'presence_hold', { set_ids: [set('open:')] }),
					JSONRPC_ERROR_CODES.conflict,
					ERROR_PRESENCE_HOLD_LIMIT,
					'a hold past the bound'
				);
			} finally {
				await ws.close();
			}
		});

		test_if(enabled, 'over HTTP the presence verbs answer method_not_found', async () => {
			const fixture = await setup_test();
			for (const { method } of all_presence_action_specs) {
				const result = await rpc_call({
					app: fixture.transport,
					path: rpc_path,
					method,
					params: { set_ids: [set('open:')] },
					headers: fixture.create_session_headers()
				});
				assert.ok(!result.ok, `${method} over HTTP succeeded`);
				if (!result.ok) {
					assert.strictEqual(
						result.error.code,
						JSONRPC_ERROR_CODES.method_not_found,
						`${method} over HTTP`
					);
				}
			}
		});

		test_if(
			enabled,
			"a closed socket's holds end, the set told only when the last does",
			async () => {
				const fixture = await setup_test();
				const alice = await fixture.create_account();
				const watcher = await open(await fixture.create_account());
				const tab1 = await open(alice);
				const tab2 = await open(alice);
				try {
					const set_id = set('open:');
					await watch(watcher, [set_id]);
					await hold(tab1, [set_id]);
					await hold(tab2, [set_id]);
					await tab1.close();
					await flush([watcher, tab2]);
					assert.deepStrictEqual(received(watcher, 'presence_left', set_id), []);
					await tab2.close();
					assert.deepStrictEqual(await heard(watcher, 'presence_left', set_id), {
						set_id,
						seq: 2,
						actor_id: alice.actor.id
					});
				} finally {
					await close_all([watcher, tab1, tab2]);
				}
			}
		);

		test_if(
			enabled,
			'an eviction tells each connection what it lost and the set only who left',
			async () => {
				const fixture = await setup_test();
				const evictee_account = await fixture.create_account();
				const evictee = await open(evictee_account);
				const other_tab = await open(evictee_account);
				const watcher = await open(await fixture.create_account());
				const clients = [evictee, other_tab, watcher];
				try {
					// an actor within a scope: its holds and watch under it end, each
					// connection told once, the set told one left; its hold under
					// another scope stays
					const shared = set('scoped:g1:');
					const other_scope = set('scoped:g2:');
					await watch(watcher, [shared]);
					await watch(evictee, [shared]);
					await hold(evictee, [shared]);
					await hold(other_tab, [shared, other_scope]);
					assert.deepStrictEqual(
						await backdoor(fixture, '_testing_presence_evict', {
							target: {
								kind: 'actor_in_scope',
								actor_id: evictee_account.actor.id,
								scope: 'g1'
							},
							reason: 'access_ended'
						}),
						{ holds: 2, watches: 1, pending: 0 }
					);
					// each names the actor whose hold ended
					for (const ws of [evictee, other_tab]) {
						assert.deepStrictEqual(await heard(ws, 'presence_hold_lost', shared), {
							set_id: shared,
							actor_id: evictee_account.actor.id,
							reason: 'access_ended'
						});
					}
					assert.deepStrictEqual(await heard(evictee, 'presence_watch_ended', shared), {
						set_id: shared,
						reason: 'access_ended'
					});
					assert.deepStrictEqual(await heard(watcher, 'presence_left', shared), {
						set_id: shared,
						seq: 2,
						actor_id: evictee_account.actor.id
					});
					await flush(clients);
					// the set heard one left for two holds, and never why
					const evictee_id = evictee_account.actor.id;
					assert.deepStrictEqual(events(watcher, shared), [
						['presence_joined', { set_id: shared, seq: 1, member: { actor_id: evictee_id } }],
						['presence_left', { set_id: shared, seq: 2, actor_id: evictee_id }]
					]);
					// one hold_lost per connection, and the other scope's hold untouched
					assert.deepStrictEqual(received(other_tab, 'presence_hold_lost'), [
						{ set_id: shared, actor_id: evictee_id, reason: 'access_ended' }
					]);
					assert.deepStrictEqual(await release(other_tab, [other_scope]), [other_scope]);

					// a set target closes it: holds and watches, told `closed`
					const closing = set('open:');
					await watch(watcher, [closing]);
					await hold(evictee, [closing]);
					assert.deepStrictEqual(
						await backdoor(fixture, '_testing_presence_evict', {
							target: { kind: 'set', set_id: closing },
							reason: 'room_closed'
						}),
						{ holds: 1, watches: 1, pending: 0 }
					);
					assert.deepStrictEqual(await heard(evictee, 'presence_hold_lost', closing), {
						set_id: closing,
						actor_id: evictee_account.actor.id,
						reason: 'closed'
					});
					assert.deepStrictEqual(await heard(watcher, 'presence_watch_ended', closing), {
						set_id: closing,
						reason: 'closed'
					});
					// the watcher's watch ended with the hold, so it hears no left
					await flush(clients);
					assert.deepStrictEqual(received(watcher, 'presence_left', closing), []);

					// an actor within a set: that set alone
					const [here, kept] = [set('open:'), set('open:')];
					await watch(watcher, [here]);
					await hold(evictee, [here, kept]);
					assert.deepStrictEqual(
						await backdoor(fixture, '_testing_presence_evict', {
							target: { kind: 'actor_in_set', actor_id: evictee_account.actor.id, set_id: here },
							reason: 'removed'
						}),
						{ holds: 1, watches: 0, pending: 0 }
					);
					assert.deepStrictEqual(await heard(evictee, 'presence_hold_lost', here), {
						set_id: here,
						actor_id: evictee_account.actor.id,
						reason: 'removed'
					});
					assert.deepStrictEqual(await release(evictee, [here, kept]), [kept]);
				} finally {
					await close_all(clients);
				}
			}
		);

		test_if(
			enabled,
			"a withdrawal ends the actor's holds, told to each tab, keeping its watches",
			async () => {
				const fixture = await setup_test();
				const alice = await fixture.create_account();
				const tab1 = await open(alice);
				const tab2 = await open(alice);
				const watcher = await open(await fixture.create_account());
				const clients = [tab1, tab2, watcher];
				try {
					const set_id = set('open:');
					await hold(tab1, [set_id]);
					await hold(tab2, [set_id]);
					await watch(tab1, [set_id]);
					await watch(watcher, [set_id]);
					assert.deepStrictEqual(
						await backdoor(fixture, '_testing_presence_withdraw', {
							actor_id: alice.actor.id,
							set_id
						}),
						{ holds: 2, pending: 0 }
					);
					for (const ws of [tab1, tab2]) {
						assert.deepStrictEqual(await heard(ws, 'presence_hold_lost', set_id), {
							set_id,
							actor_id: alice.actor.id,
							reason: 'withdrawn'
						});
					}
					// the watchers, the actor's own watching tab among them, hear one left
					for (const ws of [watcher, tab1]) {
						assert.deepStrictEqual(await heard(ws, 'presence_left', set_id), {
							set_id,
							seq: 2,
							actor_id: alice.actor.id
						});
					}
					await flush(clients);
					assert.deepStrictEqual(received(watcher, 'presence_hold_lost'), []);
					assert.deepStrictEqual(received(tab1, 'presence_watch_ended'), []);
					assert.strictEqual(received(tab1, 'presence_hold_lost', set_id).length, 1);
					// the watch stayed
					assert.deepStrictEqual(await call(tab1, 'presence_unwatch', { set_ids: [set_id] }), {
						set_ids: [set_id]
					});
					// and the actor holds again from nothing
					assert.deepStrictEqual(await hold(tab2, [set_id]), [set_id]);
					const rejoined = await heard<{ set_id: string; seq: number }>(
						watcher,
						'presence_joined',
						set_id,
						(p) => p.seq === 3
					);
					assert.deepStrictEqual(rejoined, {
						set_id,
						seq: 3,
						member: { actor_id: alice.actor.id }
					});
				} finally {
					await close_all(clients);
				}
			}
		);

		test_if(enabled, 'a publish reaches each watch once, no hold, and no one evicted', async () => {
			const fixture = await setup_test();
			const watcher_account = await fixture.create_account();
			const holder_account = await fixture.create_account();
			const watcher = await open(watcher_account);
			const holder = await open(holder_account);
			const outside = await open(await fixture.create_account());
			const clients = [watcher, holder, outside];
			const published = (ws: WsClient): Array<unknown> =>
				received(ws, TESTING_PRESENCE_PUBLISHED_METHOD);
			try {
				const set_id = set('open:');
				await watch(watcher, [set_id, set_id]);
				await watch(watcher, [set_id]);
				await hold(holder, [set_id]);
				await watch(outside, [set('open:')]);
				assert.deepStrictEqual(
					await backdoor(fixture, '_testing_presence_publish', { set_id, params: { n: 1 } }),
					{ sent: 1 }
				);
				await flush(clients);
				assert.deepStrictEqual(published(watcher), [{ n: 1 }]);
				assert.deepStrictEqual(published(holder), [], 'a hold alone hears no publish');
				assert.deepStrictEqual(published(outside), []);

				// to named actors: only their watches
				await watch(holder, [set_id]);
				assert.deepStrictEqual(
					await backdoor(fixture, '_testing_presence_publish', {
						set_id,
						params: { n: 'holder' },
						actor_ids: [holder_account.actor.id]
					}),
					{ sent: 1 }
				);
				assert.deepStrictEqual(
					await backdoor(fixture, '_testing_presence_publish', {
						set_id,
						params: { n: 'nobody' },
						actor_ids: []
					}),
					{ sent: 0 }
				);
				await flush(clients);
				assert.deepStrictEqual(published(watcher), [{ n: 1 }]);
				assert.deepStrictEqual(published(holder), [{ n: 'holder' }]);

				// after the watcher's eviction, a publish reaches only the holder's watch
				assert.deepStrictEqual(
					await backdoor(fixture, '_testing_presence_evict', {
						target: { kind: 'actor', actor_id: watcher_account.actor.id },
						reason: 'removed'
					}),
					{ holds: 0, watches: 1, pending: 0 }
				);
				assert.deepStrictEqual(
					await backdoor(fixture, '_testing_presence_publish', {
						set_id,
						params: { n: 'evicted' },
						actor_ids: [watcher_account.actor.id]
					}),
					{ sent: 0 }
				);
				assert.deepStrictEqual(
					await backdoor(fixture, '_testing_presence_publish', { set_id, params: { n: 2 } }),
					{ sent: 1 }
				);
				await flush(clients);
				assert.deepStrictEqual(published(watcher), [{ n: 1 }]);
				assert.deepStrictEqual(published(holder), [{ n: 'holder' }, { n: 2 }]);
				// a set no one watches sends nothing
				assert.deepStrictEqual(
					await backdoor(fixture, '_testing_presence_publish', {
						set_id: set('open:'),
						params: {}
					}),
					{ sent: 0 }
				);
			} finally {
				await close_all(clients);
			}
		});
	});
};
