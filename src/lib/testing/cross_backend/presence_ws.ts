import '../assert_dev_env.ts';

/**
 * Cross-process **presence** suite — the WebSocket-only presence verbs
 * (`create_presence_actions`) and the notifications their registry fans out,
 * held to one wire on both spines.
 *
 * Runs against a backend mounting the presence verbs on `ws_path` over a
 * registry at the default bounds, watch and hold taking a session only, with
 * the test presence authorizer (`create_test_presence_authorize`, the twin of
 * the Rust stub's `TestPresenceAuthorize`: the set id's prefix picks the rule,
 * and a batch naming a `gate:<name>:<rest>` set parks until
 * `_testing_gate` releases it) — what `capabilities.presence`
 * declares. Each case names fresh sets, so no case
 * reads another's; the per-test `_testing_reset` drops every set besides.
 *
 * Pinned: a watch's snapshot; an actor's first hold telling the watchers
 * `presence_joined`, a holder's own watch hearing it ahead of the hold's
 * answer, a later hold (another tab, or the same tab again, answered held)
 * silent, and its last hold's end `presence_left`, each with its set's `seq`,
 * which only those two move; an emptied set deleted, its `seq` starting again
 * at zero, a watched one kept; a batch answering the allowed sets in order,
 * each once, a denied one absent; the cap counting actors, not holds, a
 * verdict's cap of 0 holding no one new; the refusals' codes and reasons
 * (`presence_watch_limit`, `presence_hold_limit`, a batch past
 * `PRESENCE_SET_IDS_MAX` and an invalid set id as the input schema's
 * reasonless refusal, and `method_not_found` over HTTP); a batch past a bound refused
 * whole and a repeat at the bound admitted; a connection acting as two actors
 * holding once per actor, each hold counted, its watch the last actor's, and
 * its close telling the set each actor left in the order they joined;
 * eviction through
 * `_testing_presence_evict` and withdrawal through
 * `_testing_presence_withdraw`, `presence_hold_lost` naming the actor told to
 * each connection whose hold the server ended and no other, its person still
 * present or not,
 * `presence_watch_ended` to each watch an eviction ended, the set hearing one
 * `presence_left` per actor no longer present and never why; a closed socket's
 * holds released; a server publish through `_testing_presence_publish`
 * reaching each watch once, or the named actors' alone, never a hold alone,
 * and no one evicted before it; an API token socket refused a watch and a
 * hold (`credential_type_required`) while an unwatch and a release still
 * answer. In flight, through the gate: an eviction landing while a hold is
 * parked counted `pending`, its set absent from the answer and no one hearing
 * a join; a set held before the batch and lost while it is parked left out of
 * its answer; a socket closing while its hold is parked holding nothing; a
 * publish waiting out a removal that holds the set's publish fence (a fenced
 * `_testing_presence_evict` parked on the gate), landing after the eviction
 * and never reaching the removed, while another set's publish goes at once. Each
 * socket's events in a set are checked as
 * an exact list, and an absence only after a round trip on that socket, since
 * a connection's frames arrive in order; a closed socket's release is awaited
 * through an event it sends.
 *
 * `PresenceClient` over a real socket (`create_presence_rpc` over a
 * `SocketTab`, `socket_tab.ts`: notifications delivered through `receive` in
 * arrival order, ahead of the answer that follows them, and
 * `sync_connection` called by hand): a watch's snapshot, then who joins and
 * leaves past its `seq`; an actor's two tabs present once, until the last
 * releases; a withdrawn hold heard as `hold_lost`, not held again on its
 * connection, and held again on the next, where the server decides; a
 * reconnect watching and holding again, under a new `watching_since`; more
 * sets wanted than the connection's bounds watched and held up to the room
 * left, the earliest made first, the rest denied with the limit's reason and
 * no batch refused, so the client's default bounds are the server's. Error
 * messages are not compared — codes and `data.reason` are the contract. The
 * presence verbs' action-manifest entries (`transport: 'ws'`) are the
 * manifest parity gate's.
 *
 * Gated on `capabilities.ws` and `capabilities.presence`. A backend declaring
 * `presence` declares `_testing_presence_evict`, `_testing_presence_withdraw`,
 * `_testing_presence_publish`, and `_testing_gate` too, which the
 * eviction, withdrawal, publish, and in-flight cases drive and
 * `describe_spine_cross_suites` requires. The case
 * of a connection acting as two actors also needs `setup_test_multi_actor`,
 * a keeper seeded with a second actor, and is skipped without it.
 * Cross-process only.
 *
 * @module
 */

import { assert, describe } from 'vitest';

import {
	DEFAULT_PRESENCE_MAX_HOLDS_PER_CONNECTION,
	DEFAULT_PRESENCE_MAX_WATCHES_PER_CONNECTION,
	ERROR_PRESENCE_HOLD_LIMIT,
	ERROR_PRESENCE_WATCH_LIMIT,
	PRESENCE_SET_IDS_MAX,
	all_presence_action_specs,
	type PresenceSnapshot
} from '../../actions/presence_action_specs.ts';
import { PresenceClient, type PresenceSetState } from '../../actions/presence_client.svelte.ts';
import { create_presence_rpc, type PresenceRpc } from '../../actions/presence_rpc.ts';
import { error_data_reason } from '../../actions/ws_request_rpc.ts';
import { ERROR_CREDENTIAL_TYPE_REQUIRED } from '../../http/error_schemas.ts';
import { JSONRPC_ERROR_CODES } from '../../http/jsonrpc_errors.ts';
import { create_admitted_ws_transport } from '../transports/ws_transport.ts';
import { rpc_call, rpc_call_non_browser } from '../rpc_helpers.ts';
import {
	is_notification_with,
	is_response_for,
	type JsonrpcErrorResponseFrame,
	type JsonrpcNotificationFrame,
	type WsClient,
	type WsClientRequestParams,
	WS_CROSS_PROCESS_TIMEOUT_MS
} from '../transports/ws_client.ts';
import { type BackendCapabilities, requires, test_if } from './capabilities.ts';
import type { SetupTest, TestFixture } from './setup.ts';
import type { TestAccount } from '../test_app.ts';
import { SPINE_RPC_PATH, TESTING_PRESENCE_PUBLISHED_METHOD } from './spine_surface_constants.ts';
import { SocketTab } from './socket_tab.ts';
import { open_session_ws, type WsEndpointTarget, type WsSessionAccount } from './ws_endpoint.ts';

/** Configuration for `describe_presence_ws_cross_tests`. */
export interface PresenceWsCrossTestOptions extends WsEndpointTarget {
	/** Per-test fixture producer (`default_cross_process_setup(handle)`). */
	readonly setup_test: SetupTest;
	/** Backend capability flags; every case gates on `ws` and `presence`. */
	readonly capabilities: BackendCapabilities;
	/** JSON-RPC endpoint path. Default `SPINE_RPC_PATH`. */
	readonly rpc_path?: string;
	/**
	 * A fixture producer whose keeper holds a second actor (`extra_actors`),
	 * for the case of a connection acting as two actors. Omitted, that case
	 * is skipped.
	 */
	readonly setup_test_multi_actor?: SetupTest;
}

/** A JSON-RPC error object, as a refusal carries it. */
interface PresenceRefusal {
	readonly code: number;
	readonly message: string;
	readonly data?: { readonly reason?: string };
}

/** A presence notification as a socket received it: its method and params. */
type PresenceEvent = [method: string, params: unknown];

const joined_event = (set_id: string, seq: number, actor_id: string): PresenceEvent => [
	'presence_joined',
	{ set_id, seq, member: { actor_id } }
];
const left_event = (set_id: string, seq: number, actor_id: string): PresenceEvent => [
	'presence_left',
	{ set_id, seq, actor_id }
];
const hold_lost_event = (set_id: string, actor_id: string, reason: string): PresenceEvent => [
	'presence_hold_lost',
	{ set_id, actor_id, reason }
];
const watch_ended_event = (set_id: string, reason: string): PresenceEvent => [
	'presence_watch_ended',
	{ set_id, reason }
];

/**
 * Register the presence suite (module doc).
 *
 * @param options - the backend, its capabilities, and the fixture producer
 */
export const describe_presence_ws_cross_tests = (options: PresenceWsCrossTestOptions): void => {
	const { setup_test, setup_test_multi_actor, capabilities, rpc_path = SPINE_RPC_PATH } = options;
	const enabled = requires(capabilities, ['ws', 'presence']);

	let next_id = 0;
	let next_set = 0;
	/** A fresh set id under `prefix` (`open:`, `scoped:<scope>:`, …), unique to the run. */
	const set = (prefix: string): string =>
		`${prefix}${++next_set}-${Math.random().toString(36).slice(2, 10)}`;

	const open = (account: WsSessionAccount): Promise<WsClient> =>
		open_session_ws(options, account, {
			admitted: true,
			default_timeout_ms: WS_CROSS_PROCESS_TIMEOUT_MS
		});

	/** A request's result, failing on an error. */
	const call = <R = unknown>(
		ws: WsClient,
		method: string,
		params: WsClientRequestParams
	): Promise<R> =>
		ws.request<R>(method, params, {
			id: `presence_${++next_id}`,
			timeout_ms: WS_CROSS_PROCESS_TIMEOUT_MS
		});

	/** A verb's params, with `acting` when the caller's account holds several actors. */
	const params_of = (set_ids: Array<string>, acting?: string): Record<string, unknown> =>
		acting === undefined ? { set_ids } : { set_ids, acting };

	const watch = async (
		ws: WsClient,
		set_ids: Array<string>,
		acting?: string
	): Promise<Array<PresenceSnapshot>> =>
		(
			await call<{ snapshots: Array<PresenceSnapshot> }>(
				ws,
				'presence_watch',
				params_of(set_ids, acting)
			)
		).snapshots;
	const unwatch = async (
		ws: WsClient,
		set_ids: Array<string>,
		acting?: string
	): Promise<Array<string>> =>
		(await call<{ set_ids: Array<string> }>(ws, 'presence_unwatch', params_of(set_ids, acting)))
			.set_ids;
	const hold = async (
		ws: WsClient,
		set_ids: Array<string>,
		acting?: string
	): Promise<Array<string>> =>
		(await call<{ set_ids: Array<string> }>(ws, 'presence_hold', params_of(set_ids, acting)))
			.set_ids;
	const release = async (
		ws: WsClient,
		set_ids: Array<string>,
		acting?: string
	): Promise<Array<string>> =>
		(await call<{ set_ids: Array<string> }>(ws, 'presence_release', params_of(set_ids, acting)))
			.set_ids;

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
			WS_CROSS_PROCESS_TIMEOUT_MS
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
				WS_CROSS_PROCESS_TIMEOUT_MS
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
	const events = (ws: WsClient, set_id: string): Array<PresenceEvent> =>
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
	 * answers, every frame the call sent a client has arrived. Every absence
	 * check, and every exact list, runs after one; `acting` names the actor for
	 * clients whose account holds several.
	 */
	const flush = async (clients: ReadonlyArray<WsClient>, acting?: string): Promise<void> => {
		for (const ws of clients) await release(ws, [set('open:')], acting);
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

	/** Open a socket on `account`'s API token, outside a browser context. */
	const open_token = (account: TestAccount): Promise<WsClient> =>
		create_admitted_ws_transport({
			base_url: options.base_url,
			ws_path: options.ws_path,
			cookies: [],
			origin: null,
			headers: { Authorization: `Bearer ${account.api_token}` },
			default_timeout_ms: WS_CROSS_PROCESS_TIMEOUT_MS
		});

	/** A request sent now, its answer frame awaited later, whatever it holds. */
	const begin = async (
		ws: WsClient,
		method: string,
		params: unknown
	): Promise<{ result?: unknown; error?: PresenceRefusal }> => {
		const id = `presence_${++next_id}`;
		await ws.send({ jsonrpc: '2.0', id, method, params });
		return ws.wait_for(is_response_for(id), WS_CROSS_PROCESS_TIMEOUT_MS);
	};

	let next_gate = 0;
	/** A fresh gate name, and a set id gated on it under `prefix` (`open:`, `pair:`, …). */
	const gated_set = (prefix: string): { gate: string; set_id: string } => {
		const gate = `g${++next_gate}-${Math.random().toString(36).slice(2, 10)}`;
		return { gate, set_id: set(`gate:${gate}:${prefix}`) };
	};

	/** `_testing_gate`'s `wait`: answers once a batch is parked on `gate`. */
	const gate_wait = (fixture: TestFixture, gate: string): Promise<{ parked: number }> =>
		backdoor(fixture, '_testing_gate', { gate, op: 'wait' });

	/** `_testing_gate`'s `release`: frees every batch parked on `gate` now. */
	const gate_release = (fixture: TestFixture, gate: string): Promise<{ released: number }> =>
		backdoor(fixture, '_testing_gate', { gate, op: 'release' });

	/** A watch of a gated set, let through its gate at once; its snapshots. */
	const watch_through_gate = async (
		fixture: TestFixture,
		gate: string,
		ws: WsClient,
		set_ids: Array<string>
	): Promise<Array<PresenceSnapshot>> => {
		const answer = begin(ws, 'presence_watch', { set_ids });
		assert.deepStrictEqual(await gate_wait(fixture, gate), { parked: 1 });
		assert.deepStrictEqual(await gate_release(fixture, gate), { released: 1 });
		const frame = await answer;
		if (frame.error) assert.fail(`presence_watch: refused ${JSON.stringify(frame.error)}`);
		return (frame.result as { snapshots: Array<PresenceSnapshot> }).snapshots;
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
					await flush(clients);
					const left = left_event(set_id, 2, alice.actor.id);
					assert.deepStrictEqual(events(watcher, set_id), [
						joined_event(set_id, 1, alice.actor.id),
						left
					]);
					// the late watch heard only what came after its snapshot
					assert.deepStrictEqual(events(late, set_id), [left]);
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
					// past the batch bound, repeats included: the input schema's
					// `max_length`, refused with no reason
					assert_refusal(
						await refused(ws, method, {
							set_ids: Array(PRESENCE_SET_IDS_MAX + 1).fill(set('open:'))
						}),
						JSONRPC_ERROR_CODES.invalid_params,
						undefined,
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
					// a set tab1 alone holds: its left shows the close was released,
					// since a connection's release ends all its holds in one step
					const marker = set('open:');
					await watch(watcher, [set_id, marker]);
					await hold(tab1, [set_id, marker]);
					await hold(tab2, [set_id]);
					await tab1.close();
					await heard(watcher, 'presence_left', marker);
					await flush([watcher, tab2]);
					const joined = joined_event(set_id, 1, alice.actor.id);
					assert.deepStrictEqual(events(watcher, set_id), [joined]);
					await tab2.close();
					await heard(watcher, 'presence_left', set_id);
					await flush([watcher]);
					assert.deepStrictEqual(events(watcher, set_id), [
						joined,
						left_event(set_id, 2, alice.actor.id)
					]);
					// a closed socket's holds tell no one why
					assert.deepStrictEqual(received(watcher, 'presence_hold_lost'), []);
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
				const evictee_id = evictee_account.actor.id;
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
							target: { kind: 'actor_in_scope', actor_id: evictee_id, scope: 'g1' },
							reason: 'access_ended'
						}),
						{ holds: 2, watches: 1, pending: 0 }
					);
					await flush(clients);
					// the evictee's socket heard its own join, then what it lost: the hold,
					// then the watch, so no left
					assert.deepStrictEqual(events(evictee, shared), [
						joined_event(shared, 1, evictee_id),
						hold_lost_event(shared, evictee_id, 'access_ended'),
						watch_ended_event(shared, 'access_ended')
					]);
					// the other tab, holding alone, hears its hold end, named by its actor
					assert.deepStrictEqual(events(other_tab, shared), [
						hold_lost_event(shared, evictee_id, 'access_ended')
					]);
					// the set heard one left for two holds, and never why
					assert.deepStrictEqual(events(watcher, shared), [
						joined_event(shared, 1, evictee_id),
						left_event(shared, 2, evictee_id)
					]);
					assert.deepStrictEqual(events(other_tab, other_scope), []);
					assert.deepStrictEqual(await release(other_tab, [other_scope]), [other_scope]);

					// a set target closes it: holds and watches, told `closed`
					const closing = set('open:');
					await watch(watcher, [closing]);
					await hold(evictee, [closing]);
					assert.deepStrictEqual(
						await backdoor(fixture, '_testing_presence_evict', {
							target: { kind: 'set', set_id: closing },
							reason: 'closed'
						}),
						{ holds: 1, watches: 1, pending: 0 }
					);
					await flush(clients);
					assert.deepStrictEqual(events(evictee, closing), [
						hold_lost_event(closing, evictee_id, 'closed')
					]);
					// the watcher's watch ended with the hold, so it hears no left
					assert.deepStrictEqual(events(watcher, closing), [
						joined_event(closing, 1, evictee_id),
						watch_ended_event(closing, 'closed')
					]);

					// an actor within a set: its hold and watch there alone
					const [here, kept] = [set('open:'), set('open:')];
					await watch(watcher, [here]);
					await watch(evictee, [here, kept]);
					await hold(evictee, [here, kept]);
					assert.deepStrictEqual(
						await backdoor(fixture, '_testing_presence_evict', {
							target: { kind: 'actor_in_set', actor_id: evictee_id, set_id: here },
							reason: 'removed'
						}),
						{ holds: 1, watches: 1, pending: 0 }
					);
					await flush(clients);
					assert.deepStrictEqual(events(evictee, here), [
						joined_event(here, 1, evictee_id),
						hold_lost_event(here, evictee_id, 'removed'),
						watch_ended_event(here, 'removed')
					]);
					assert.deepStrictEqual(events(evictee, kept), [joined_event(kept, 1, evictee_id)]);
					assert.deepStrictEqual(events(watcher, here), [
						joined_event(here, 1, evictee_id),
						left_event(here, 2, evictee_id)
					]);
					assert.deepStrictEqual(await release(evictee, [here, kept]), [kept]);
					assert.deepStrictEqual(await unwatch(evictee, [here, kept]), [kept]);
				} finally {
					await close_all(clients);
				}
			}
		);

		test_if(
			enabled,
			'a scope eviction ends every actor in it and the watch, which hears no left; an actor eviction leaves the rest present',
			async () => {
				const fixture = await setup_test();
				const [alice, bob, carol] = [
					await fixture.create_account(),
					await fixture.create_account(),
					await fixture.create_account()
				];
				const a = await open(alice);
				const b = await open(bob);
				const c = await open(carol);
				const watcher = await open(await fixture.create_account());
				const clients = [a, b, c, watcher];
				try {
					const scoped = set('scoped:g3:');
					await watch(watcher, [scoped]);
					await hold(a, [scoped]);
					await hold(b, [scoped]);
					assert.deepStrictEqual(
						await backdoor(fixture, '_testing_presence_evict', {
							target: { kind: 'scope', scope: 'g3' },
							reason: 'removed'
						}),
						{ holds: 2, watches: 1, pending: 0 }
					);
					await flush(clients);
					assert.deepStrictEqual(events(watcher, scoped), [
						joined_event(scoped, 1, alice.actor.id),
						joined_event(scoped, 2, bob.actor.id),
						watch_ended_event(scoped, 'removed')
					]);
					assert.deepStrictEqual(events(a, scoped), [
						hold_lost_event(scoped, alice.actor.id, 'removed')
					]);
					assert.deepStrictEqual(events(b, scoped), [
						hold_lost_event(scoped, bob.actor.id, 'removed')
					]);
					// emptied, the set is gone: watched again, it starts at zero
					assert.deepStrictEqual(await watch(watcher, [scoped]), [
						{ set_id: scoped, seq: 0, members: [] }
					]);

					const set_id = set('open:');
					await watch(watcher, [set_id]);
					await hold(a, [set_id]);
					await hold(c, [set_id]);
					await hold(b, [set_id]);
					assert.deepStrictEqual(
						await backdoor(fixture, '_testing_presence_evict', {
							target: { kind: 'actor', actor_id: carol.actor.id },
							reason: 'removed'
						}),
						{ holds: 1, watches: 0, pending: 0 }
					);
					await flush(clients);
					assert.deepStrictEqual(events(watcher, set_id), [
						joined_event(set_id, 1, alice.actor.id),
						joined_event(set_id, 2, carol.actor.id),
						joined_event(set_id, 3, bob.actor.id),
						left_event(set_id, 4, carol.actor.id)
					]);
					assert.deepStrictEqual(events(c, set_id), [
						hold_lost_event(set_id, carol.actor.id, 'removed')
					]);
					for (const ws of [a, b]) assert.deepStrictEqual(events(ws, set_id), []);
					assert.deepStrictEqual(await watch(watcher, [set_id]), [
						{
							set_id,
							seq: 4,
							members: [{ actor_id: alice.actor.id }, { actor_id: bob.actor.id }]
						}
					]);
				} finally {
					await close_all(clients);
				}
			}
		);

		test_if(
			enabled,
			'an emptied set is gone unless watched, its seq starting again at zero',
			async () => {
				const fixture = await setup_test();
				const account = await fixture.create_account();
				const ws = await open(account);
				try {
					const set_id = set('open:');
					await hold(ws, [set_id]);
					await release(ws, [set_id]);
					assert.deepStrictEqual(await watch(ws, [set_id]), [{ set_id, seq: 0, members: [] }]);
					// a watched set is kept when its last actor leaves
					await hold(ws, [set_id]);
					await release(ws, [set_id]);
					assert.deepStrictEqual(await watch(ws, [set_id]), [{ set_id, seq: 2, members: [] }]);
					await flush([ws]);
					assert.deepStrictEqual(events(ws, set_id), [
						joined_event(set_id, 1, account.actor.id),
						left_event(set_id, 2, account.actor.id)
					]);
					// and gone with its last watch
					assert.deepStrictEqual(await unwatch(ws, [set_id]), [set_id]);
					assert.deepStrictEqual(await watch(ws, [set_id]), [{ set_id, seq: 0, members: [] }]);
				} finally {
					await ws.close();
				}
			}
		);

		test_if(
			enabled,
			'a batch past a bound is refused whole, and a repeat at the bound adds nothing',
			async () => {
				const fixture = await setup_test();
				const ws = await open(await fixture.create_account());
				try {
					const fill = (count: number): Array<string> =>
						Array.from({ length: count }, () => set('open:'));
					const bounds: Array<
						[
							verb: string,
							bound: number,
							admit: (set_ids: Array<string>) => Promise<Array<unknown>>,
							end: (set_ids: Array<string>) => Promise<Array<string>>,
							reason: string
						]
					> = [
						[
							'presence_watch',
							DEFAULT_PRESENCE_MAX_WATCHES_PER_CONNECTION,
							(set_ids) => watch(ws, set_ids),
							(set_ids) => unwatch(ws, set_ids),
							ERROR_PRESENCE_WATCH_LIMIT
						],
						[
							'presence_hold',
							DEFAULT_PRESENCE_MAX_HOLDS_PER_CONNECTION,
							(set_ids) => hold(ws, set_ids),
							(set_ids) => release(ws, set_ids),
							ERROR_PRESENCE_HOLD_LIMIT
						]
					];
					for (const [verb, bound, admit, end, reason] of bounds) {
						const filled = fill(bound - 1);
						assert.strictEqual((await admit(filled)).length, bound - 1, verb);
						const [x, y] = [set('open:'), set('open:')];
						assert_refusal(
							await refused(ws, verb, { set_ids: [x, y] }),
							JSONRPC_ERROR_CODES.conflict,
							reason,
							`${verb}: two past one place left`
						);
						// none of the refused batch was admitted
						assert.deepStrictEqual(await end([x, y]), [], `${verb}: the refused batch`);
						assert.strictEqual((await admit([x])).length, 1, `${verb}: the last place`);
						// at the bound, repeats are answered and a new set refused
						assert.strictEqual((await admit([x, filled[0]!])).length, 2, `${verb}: repeats`);
						assert_refusal(
							await refused(ws, verb, { set_ids: [y] }),
							JSONRPC_ERROR_CODES.conflict,
							reason,
							`${verb}: a new set at the bound`
						);
					}
				} finally {
					await ws.close();
				}
			}
		);

		test_if(
			enabled,
			"a holder watching its set hears its own join ahead of the hold's answer",
			async () => {
				const fixture = await setup_test();
				const account = await fixture.create_account();
				const ws = await open(account);
				try {
					const set_id = set('open:');
					await watch(ws, [set_id]);
					const id = `presence_${++next_id}`;
					await ws.send({
						jsonrpc: '2.0',
						id,
						method: 'presence_hold',
						params: { set_ids: [set_id] }
					});
					await ws.wait_for(is_response_for(id), WS_CROSS_PROCESS_TIMEOUT_MS);
					const joined_at = ws.messages.findIndex(
						is_notification_with<{ set_id: string }>('presence_joined', (p) => p.set_id === set_id)
					);
					const answer_at = ws.messages.findIndex(is_response_for(id));
					assert.ok(
						joined_at !== -1 && joined_at < answer_at,
						`the join at ${joined_at}, the answer at ${answer_at}`
					);
					assert.deepStrictEqual(events(ws, set_id), [joined_event(set_id, 1, account.actor.id)]);
				} finally {
					await ws.close();
				}
			}
		);

		test_if(
			enabled,
			"a withdrawal ends the actor's holds in one set, told to each tab, keeping its watches",
			async () => {
				const fixture = await setup_test();
				const alice = await fixture.create_account();
				const alice_id = alice.actor.id;
				const tab1 = await open(alice);
				const tab2 = await open(alice);
				const watcher = await open(await fixture.create_account());
				const clients = [tab1, tab2, watcher];
				try {
					const [set_id, other] = [set('open:'), set('open:')];
					await hold(tab1, [set_id, other]);
					await hold(tab2, [set_id]);
					await watch(tab1, [set_id]);
					await watch(watcher, [set_id, other]);
					assert.deepStrictEqual(
						await backdoor(fixture, '_testing_presence_withdraw', { actor_id: alice_id, set_id }),
						{ holds: 2, pending: 0 }
					);
					await flush(clients);
					// the watchers, the actor's own watching tab among them, hear one left
					// before the tabs hear their holds end
					assert.deepStrictEqual(events(tab1, set_id), [
						left_event(set_id, 2, alice_id),
						hold_lost_event(set_id, alice_id, 'withdrawn')
					]);
					assert.deepStrictEqual(events(tab2, set_id), [
						hold_lost_event(set_id, alice_id, 'withdrawn')
					]);
					assert.deepStrictEqual(events(watcher, set_id), [left_event(set_id, 2, alice_id)]);
					// the other set is untouched
					for (const ws of clients) assert.deepStrictEqual(events(ws, other), []);

					// and the actor holds again from nothing, its tab's watch still hearing it
					assert.deepStrictEqual(await hold(tab2, [set_id]), [set_id]);
					await flush(clients);
					assert.deepStrictEqual(events(tab1, set_id), [
						left_event(set_id, 2, alice_id),
						hold_lost_event(set_id, alice_id, 'withdrawn'),
						joined_event(set_id, 3, alice_id)
					]);
					assert.deepStrictEqual(events(watcher, set_id), [
						left_event(set_id, 2, alice_id),
						joined_event(set_id, 3, alice_id)
					]);
					assert.deepStrictEqual(await unwatch(tab1, [set_id]), [set_id]);
					assert.deepStrictEqual(await release(tab1, [set_id, other]), [other]);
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
				// the evicted watch heard why, and its watch only
				assert.deepStrictEqual(events(watcher, set_id), [
					joined_event(set_id, 1, holder_account.actor.id),
					watch_ended_event(set_id, 'removed')
				]);
				assert.deepStrictEqual(events(holder, set_id), []);

				// one actor watching from two sockets: once per connection
				const holder_tab = await open(holder_account);
				clients.push(holder_tab);
				await watch(holder_tab, [set_id, set_id]);
				assert.deepStrictEqual(
					await backdoor(fixture, '_testing_presence_publish', {
						set_id,
						params: { n: 'tabs' },
						actor_ids: [holder_account.actor.id, holder_account.actor.id]
					}),
					{ sent: 2 }
				);
				await flush(clients);
				assert.deepStrictEqual(published(holder), [{ n: 'holder' }, { n: 2 }, { n: 'tabs' }]);
				assert.deepStrictEqual(published(holder_tab), [{ n: 'tabs' }]);
				assert.deepStrictEqual(published(watcher), [{ n: 1 }]);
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

		test_if(
			requires(capabilities, ['ws', 'presence'], setup_test_multi_actor !== undefined),
			'a connection acting as two actors holds once per actor, and watches as the last',
			async () => {
				const fixture = await setup_test_multi_actor!();
				const second = fixture.extra_actors[0];
				assert.ok(second, 'the multi-actor setup seeded no second actor');
				const [first_id, second_id] = [fixture.actor.id, second.id];
				// a multi-actor account names an actor at the upgrade; each request
				// then acts as the one it names
				const keeper = await open_session_ws(
					{ ...options, ws_path: `${options.ws_path}?acting=${encodeURIComponent(first_id)}` },
					fixture,
					{ admitted: true, default_timeout_ms: WS_CROSS_PROCESS_TIMEOUT_MS }
				);
				const watcher = await open(await fixture.create_account());
				const clients = [keeper, watcher];
				const published = (ws: WsClient): Array<unknown> =>
					received(ws, TESTING_PRESENCE_PUBLISHED_METHOD);
				try {
					const set_id = set('open:');
					await watch(watcher, [set_id]);
					assert.deepStrictEqual(await hold(keeper, [set_id], first_id), [set_id]);

					// the bound counts a hold per set and actor: at the bound, the set the
					// connection holds as one actor is a new hold as the other
					const filled = Array.from({ length: DEFAULT_PRESENCE_MAX_HOLDS_PER_CONNECTION - 1 }, () =>
						set('open:')
					);
					assert.strictEqual((await hold(keeper, filled, first_id)).length, filled.length);
					assert_refusal(
						await refused(keeper, 'presence_hold', { set_ids: [set_id], acting: second_id }),
						JSONRPC_ERROR_CODES.conflict,
						ERROR_PRESENCE_HOLD_LIMIT,
						'a second actor holding at the bound'
					);
					assert.deepStrictEqual(await hold(keeper, [set_id], first_id), [set_id]);
					assert.deepStrictEqual(await release(keeper, filled, first_id), filled);
					assert.deepStrictEqual(await hold(keeper, [set_id], second_id), [set_id]);

					// an eviction of one actor names it, and leaves the other's hold
					assert.deepStrictEqual(
						await backdoor(fixture, '_testing_presence_evict', {
							target: { kind: 'actor_in_set', actor_id: first_id, set_id },
							reason: 'removed'
						}),
						{ holds: 1, watches: 0, pending: 0 }
					);
					await flush([keeper], second_id);
					await flush([watcher]);
					assert.deepStrictEqual(events(keeper, set_id), [
						hold_lost_event(set_id, first_id, 'removed')
					]);
					assert.deepStrictEqual(events(watcher, set_id), [
						joined_event(set_id, 1, first_id),
						joined_event(set_id, 2, second_id),
						left_event(set_id, 3, first_id)
					]);

					// a watch is the connection's, admitted as the actor that last asked
					await watch(keeper, [set_id], first_id);
					await watch(keeper, [set_id], second_id);
					for (const [actor_id, sent] of [
						[first_id, 0],
						[second_id, 1]
					] as const) {
						assert.deepStrictEqual(
							await backdoor(fixture, '_testing_presence_publish', {
								set_id,
								params: { to: actor_id },
								actor_ids: [actor_id]
							}),
							{ sent },
							`a publish to the ${actor_id === first_id ? 'first' : 'second'} actor`
						);
					}
					await flush([keeper], second_id);
					assert.deepStrictEqual(published(keeper), [{ to: second_id }]);
					assert.deepStrictEqual(await release(keeper, [set_id], second_id), [set_id]);

					// its close: the set hears each actor leave, in the order they joined
					const closing = set('open:');
					await watch(watcher, [closing]);
					await hold(keeper, [closing], first_id);
					await hold(keeper, [closing], second_id);
					await keeper.close();
					await heard<{ set_id: string; actor_id: string }>(
						watcher,
						'presence_left',
						closing,
						(p) => p.actor_id === second_id
					);
					await flush([watcher]);
					assert.deepStrictEqual(events(watcher, closing), [
						joined_event(closing, 1, first_id),
						joined_event(closing, 2, second_id),
						left_event(closing, 3, first_id),
						left_event(closing, 4, second_id)
					]);
				} finally {
					await close_all(clients);
				}
			}
		);

		test_if(
			enabled,
			'an API token socket is refused a watch and a hold, and still unwatches and releases',
			async () => {
				const fixture = await setup_test();
				const account = await fixture.create_account();
				const ws = await open_token(account);
				try {
					const set_id = set('open:');
					for (const method of ['presence_watch', 'presence_hold']) {
						assert_refusal(
							await refused(ws, method, { set_ids: [set_id] }),
							JSONRPC_ERROR_CODES.forbidden,
							ERROR_CREDENTIAL_TYPE_REQUIRED,
							`${method} over a token`
						);
					}
					// what acts only on the connection's own watches and holds still answers
					assert.deepStrictEqual(await release(ws, [set_id]), []);
					assert.deepStrictEqual(await unwatch(ws, [set_id]), []);
					// a session socket of the same account is admitted
					const session = await open(account);
					try {
						assert.deepStrictEqual(await hold(session, [set_id]), [set_id]);
					} finally {
						await session.close();
					}
				} finally {
					await ws.close();
				}
			}
		);
	});

	describe('presence in flight (cross-process)', () => {
		test_if(
			enabled,
			'an eviction while a hold is parked leaves its set out of the answer, and no one hears a join',
			async () => {
				const fixture = await setup_test();
				const alice = await fixture.create_account();
				const holder = await open(alice);
				const watcher = await open(await fixture.create_account());
				const clients = [holder, watcher];
				try {
					const { gate, set_id } = gated_set('open:');
					assert.deepStrictEqual(await watch_through_gate(fixture, gate, watcher, [set_id]), [
						{ set_id, seq: 0, members: [] }
					]);
					const holding = begin(holder, 'presence_hold', { set_ids: [set_id] });
					assert.deepStrictEqual(await gate_wait(fixture, gate), { parked: 1 });
					assert.deepStrictEqual(
						await backdoor(fixture, '_testing_presence_evict', {
							target: { kind: 'actor', actor_id: alice.actor.id },
							reason: 'removed'
						}),
						{ holds: 0, watches: 0, pending: 1 }
					);
					assert.deepStrictEqual(await gate_release(fixture, gate), { released: 1 });
					const answer = await holding;
					assert.deepStrictEqual(answer.result, { set_ids: [] });
					await flush(clients);
					assert.deepStrictEqual(events(watcher, set_id), []);
					// a hold refused in flight was never held, so it is told nothing
					assert.deepStrictEqual(events(holder, set_id), []);
					assert.deepStrictEqual(await release(holder, [set_id]), []);
				} finally {
					await close_all(clients);
				}
			}
		);

		test_if(
			enabled,
			'a set held before the batch, lost while the batch is parked, is left out of its answer',
			async () => {
				const fixture = await setup_test();
				const alice = await fixture.create_account();
				const holder = await open(alice);
				const clients = [holder];
				try {
					const kept = set('open:');
					const { gate, set_id: added } = gated_set('open:');
					assert.deepStrictEqual(await hold(holder, [kept]), [kept]);
					// `kept` is answered held with no read; `added` parks the batch
					const holding = begin(holder, 'presence_hold', { set_ids: [kept, added] });
					assert.deepStrictEqual(await gate_wait(fixture, gate), { parked: 1 });
					assert.deepStrictEqual(
						await backdoor(fixture, '_testing_presence_withdraw', {
							actor_id: alice.actor.id,
							set_id: kept
						}),
						{ holds: 1, pending: 0 }
					);
					assert.deepStrictEqual(await gate_release(fixture, gate), { released: 1 });
					const answer = await holding;
					assert.deepStrictEqual(answer.result, { set_ids: [added] });
					await flush(clients);
					assert.deepStrictEqual(events(holder, kept), [
						hold_lost_event(kept, alice.actor.id, 'withdrawn')
					]);
					assert.deepStrictEqual(await release(holder, [kept, added]), [added]);
				} finally {
					await close_all(clients);
				}
			}
		);

		test_if(
			enabled,
			"a publish waits out a removal holding the set's fence, and never reaches the removed",
			async () => {
				const fixture = await setup_test();
				const gone_account = await fixture.create_account();
				const stays_account = await fixture.create_account();
				const gone = await open(gone_account);
				const stays = await open(stays_account);
				const clients = [gone, stays];
				const published = (ws: WsClient): Array<unknown> =>
					received(ws, TESTING_PRESENCE_PUBLISHED_METHOD);
				try {
					const set_id = set('open:');
					const other = set('open:');
					await watch(gone, [set_id]);
					await watch(stays, [set_id, other]);
					// a removal in flight: the fence held, parked short of its eviction
					const { gate } = gated_set('open:');
					const evicting = backdoor(fixture, '_testing_presence_evict', {
						target: { kind: 'actor_in_set', actor_id: gone_account.actor.id, set_id },
						reason: 'removed',
						fence: { set_id, gate }
					});
					assert.deepStrictEqual(await gate_wait(fixture, gate), { parked: 1 });
					const publishing = backdoor<{ sent: number }>(fixture, '_testing_presence_publish', {
						set_id,
						params: { n: 1 }
					});
					// another set's publish isn't held
					assert.deepStrictEqual(
						await backdoor(fixture, '_testing_presence_publish', {
							set_id: other,
							params: { n: 'other' }
						}),
						{ sent: 1 }
					);
					// still waiting on the fence: an unfenced publish answers at once
					const early = await Promise.race([
						publishing.then(() => 'answered' as const),
						new Promise<'waiting'>((resolve) => setTimeout(() => resolve('waiting'), 250))
					]);
					assert.strictEqual(early, 'waiting', 'the publish waits out the fence');
					await flush(clients);
					assert.deepStrictEqual(published(gone), []);
					assert.deepStrictEqual(published(stays), [{ n: 'other' }]);

					assert.deepStrictEqual(await gate_release(fixture, gate), { released: 1 });
					assert.deepStrictEqual(await evicting, { holds: 0, watches: 1, pending: 0 });
					assert.deepStrictEqual(await publishing, { sent: 1 });
					await flush(clients);
					assert.deepStrictEqual(published(gone), [], 'the removed never hear it');
					assert.deepStrictEqual(events(gone, set_id), [watch_ended_event(set_id, 'removed')]);
					assert.deepStrictEqual(published(stays), [{ n: 'other' }, { n: 1 }]);
				} finally {
					await close_all(clients);
				}
			}
		);

		test_if(enabled, 'a socket closing while its hold is parked holds nothing', async () => {
			const fixture = await setup_test();
			const holder = await open(await fixture.create_account());
			const watcher = await open(await fixture.create_account());
			const late = await open(await fixture.create_account());
			const clients = [holder, watcher, late];
			try {
				const { gate, set_id } = gated_set('open:');
				await watch_through_gate(fixture, gate, watcher, [set_id]);
				// its answer never comes: its socket is gone first
				void begin(holder, 'presence_hold', { set_ids: [set_id] }).catch(() => undefined);
				assert.deepStrictEqual(await gate_wait(fixture, gate), { parked: 1 });
				await holder.close();
				// a Rust batch is dropped with its socket and stops counting as parked,
				// where a TS one stays parked until released and its admit then
				// refuses: the count isn't read
				await gate_release(fixture, gate);
				await flush([watcher]);
				assert.deepStrictEqual(events(watcher, set_id), []);
				// a watch through the gate after it finds no one present
				assert.deepStrictEqual(await watch_through_gate(fixture, gate, late, [set_id]), [
					{ set_id, seq: 0, members: [] }
				]);
			} finally {
				await close_all(clients);
			}
		});
	});

	/**
	 * A `PresenceClient` over a `SocketTab`, through `create_presence_rpc`: the
	 * tab's socket is swapped by hand, and its notifications reach the client in
	 * the order a browser socket's frames arrive (`testing/cross_backend/socket_tab.ts`).
	 */
	interface PresenceTab {
		readonly tab: SocketTab;
		readonly client: PresenceClient;
	}

	const create_presence_tab = (
		wrap: (rpc: PresenceRpc) => PresenceRpc = (rpc) => rpc
	): PresenceTab => {
		// the sink reads `client` only once the tab connects, after it is built
		const tab = new SocketTab(
			{
				receive: (method, params) => client.receive(method, params),
				sync_connection: () => client.sync_connection()
			},
			{ wait_ms: WS_CROSS_PROCESS_TIMEOUT_MS, id_prefix: 'presence_client' }
		);
		const client = new PresenceClient(wrap(create_presence_rpc(tab)));
		return { tab, client };
	};

	/** The actor ids a set's state holds present, in order. */
	const present = (state: PresenceSetState): Array<string> => state.members.map((m) => m.actor_id);

	describe('PresenceClient over the socket (cross-process)', () => {
		test_if(enabled, "a watch's snapshot, then who joins and leaves past its seq", async () => {
			const fixture = await setup_test();
			const [alice, bob] = [await fixture.create_account(), await fixture.create_account()];
			const a = await open(alice);
			const b = await open(bob);
			const viewer = create_presence_tab();
			const clients = [a, b];
			try {
				const set_id = set('open:');
				await hold(a, [set_id]);
				const ws = await open(await fixture.create_account());
				clients.push(ws);
				viewer.tab.connect(ws);
				const state = viewer.client.set(set_id);
				await state.watch();
				assert.isTrue(state.watching);
				assert.isNotNull(state.watching_since);
				assert.strictEqual(state.seq, 1);
				assert.deepStrictEqual(present(state), [alice.actor.id]);

				await hold(b, [set_id]);
				await viewer.tab.until(() => state.seq === 2, 'bob joining');
				assert.deepStrictEqual(present(state), [alice.actor.id, bob.actor.id]);
				await release(a, [set_id]);
				await viewer.tab.until(() => state.seq === 3, 'alice leaving');
				assert.deepStrictEqual(present(state), [bob.actor.id]);
			} finally {
				await viewer.client.dispose();
				await close_all(clients);
			}
		});

		test_if(enabled, "an actor's two tabs are present once, until the last releases", async () => {
			const fixture = await setup_test();
			const alice = await fixture.create_account();
			const tab1 = create_presence_tab();
			const tab2 = create_presence_tab();
			const viewer = create_presence_tab();
			const clients: Array<WsClient> = [];
			try {
				const set_id = set('open:');
				for (const [presence, account] of [
					[tab1, alice],
					[tab2, alice],
					[viewer, await fixture.create_account()]
				] as const) {
					const ws = await open(account);
					clients.push(ws);
					presence.tab.connect(ws);
				}
				const watched = viewer.client.set(set_id);
				await watched.watch();
				await tab1.client.set(set_id).hold();
				await tab2.client.set(set_id).hold();
				assert.isTrue(tab1.client.set(set_id).held);
				assert.isTrue(tab2.client.set(set_id).held);
				await viewer.tab.until(() => watched.seq === 1, 'alice joining');
				assert.deepStrictEqual(present(watched), [alice.actor.id], 'one member for two tabs');

				await tab1.client.set(set_id).release();
				await flush([clients[2]!]);
				viewer.tab.pump();
				assert.strictEqual(watched.seq, 1, "a hold that isn't the last is silent");
				assert.deepStrictEqual(present(watched), [alice.actor.id]);
				await tab2.client.set(set_id).release();
				await viewer.tab.until(() => watched.seq === 2, 'alice leaving');
				assert.deepStrictEqual(present(watched), []);
			} finally {
				for (const presence of [tab1, tab2, viewer]) await presence.client.dispose();
				await close_all(clients);
			}
		});

		test_if(
			enabled,
			'a withdrawn hold is heard as lost, not held again on its connection, and held again on the next',
			async () => {
				const fixture = await setup_test();
				const alice = await fixture.create_account();
				const holder = create_presence_tab();
				const watcher = await open(await fixture.create_account());
				const clients = [watcher];
				try {
					const set_id = set('open:');
					await watch(watcher, [set_id]);
					const s1 = await open(alice);
					clients.push(s1);
					holder.tab.connect(s1);
					const state = holder.client.set(set_id);
					await state.hold();
					assert.isTrue(state.held);
					assert.deepStrictEqual(
						await backdoor(fixture, '_testing_presence_withdraw', {
							actor_id: alice.actor.id,
							set_id
						}),
						{ holds: 1, pending: 0 }
					);
					await holder.tab.until(() => state.hold_lost !== null, 'the hold lost');
					assert.strictEqual(state.hold_lost, 'withdrawn');
					assert.isFalse(state.held);
					assert.isTrue(state.want_hold, 'still wanted');

					// the runner runs for another set: the lost hold isn't sent on this connection
					await holder.client.set(set('open:')).watch();
					await flush([s1, watcher]);
					assert.isFalse(state.held);
					assert.deepStrictEqual(events(watcher, set_id), [
						joined_event(set_id, 1, alice.actor.id),
						left_event(set_id, 2, alice.actor.id)
					]);

					// the next connection holds again, and the server, reading afresh, admits it
					await holder.tab.drop();
					const s2 = await open(alice);
					clients.push(s2);
					holder.tab.connect(s2);
					await holder.tab.until(() => state.held, 'the hold again');
					assert.isNull(state.hold_lost);
					await heard(
						watcher,
						'presence_joined',
						set_id,
						(p: { set_id: string; seq: number }) => p.seq === 3
					);
					await flush([watcher]);
					assert.deepStrictEqual(events(watcher, set_id), [
						joined_event(set_id, 1, alice.actor.id),
						left_event(set_id, 2, alice.actor.id),
						joined_event(set_id, 3, alice.actor.id)
					]);
				} finally {
					await holder.client.dispose();
					await close_all(clients);
				}
			}
		);

		test_if(
			enabled,
			'a reconnect watches and holds again, under a new watching_since',
			async () => {
				const fixture = await setup_test();
				const alice = await fixture.create_account();
				const bob = await fixture.create_account();
				const b = await open(bob);
				const presence = create_presence_tab();
				const clients = [b];
				try {
					const set_id = set('open:');
					await hold(b, [set_id]);
					await watch(b, [set_id]);
					const s1 = await open(alice);
					clients.push(s1);
					presence.tab.connect(s1);
					const state = presence.client.set(set_id);
					await state.watch();
					await state.hold();
					await presence.tab.until(() => state.seq === 2, 'its own hold');
					assert.deepStrictEqual(present(state), [bob.actor.id, alice.actor.id]);
					const first = state.watching_since!;

					await presence.tab.drop();
					assert.isFalse(state.watching);
					assert.isFalse(state.held);
					assert.deepStrictEqual(present(state), []);
					// the server released the hold with its socket
					await heard(b, 'presence_left', set_id);

					const s2 = await open(alice);
					clients.push(s2);
					presence.tab.connect(s2);
					await presence.tab.until(
						() => state.watching && state.held,
						'the watch and the hold again'
					);
					assert.isAbove(state.watching_since!, first);
					// held before it watched again, so the snapshot holds it present
					assert.deepStrictEqual(present(state), [bob.actor.id, alice.actor.id]);
					assert.strictEqual(state.seq, 4, 'its old hold left, its new one joined');
				} finally {
					await presence.client.dispose();
					await close_all(clients);
				}
			}
		);

		test_if(
			enabled,
			"more sets wanted than the connection's bounds: the room is watched and held, the rest denied unasked",
			async () => {
				const fixture = await setup_test();
				// every watch and hold the server refused, by its reason
				const refusals: Array<unknown> = [];
				const presence = create_presence_tab((rpc) => ({
					presence_watch: async (input) => {
						const result = await rpc.presence_watch(input);
						if (!result.ok) refusals.push(error_data_reason(result.error) ?? result.error.message);
						return result;
					},
					presence_hold: async (input) => {
						const result = await rpc.presence_hold(input);
						if (!result.ok) refusals.push(error_data_reason(result.error) ?? result.error.message);
						return result;
					},
					presence_unwatch: (input) => rpc.presence_unwatch(input),
					presence_release: (input) => rpc.presence_release(input),
					get connection() {
						return rpc.connection;
					}
				}));
				const ws = await open(await fixture.create_account());
				try {
					presence.tab.connect(ws);
					// one set live first, as a page that gains the rest later
					const first = presence.client.set(set('open:'));
					await first.watch();
					await first.hold();
					assert.isTrue(first.watching && first.held);
					const bound = Math.max(
						DEFAULT_PRESENCE_MAX_WATCHES_PER_CONNECTION,
						DEFAULT_PRESENCE_MAX_HOLDS_PER_CONNECTION
					);
					const rest = Array.from({ length: bound }, () => presence.client.set(set('open:')));
					await Promise.all(rest.flatMap((state) => [state.watch(), state.hold()]));
					assert.deepStrictEqual(refusals, [], 'the server refused no batch');
					const states = [first, ...rest];
					assert.strictEqual(
						states.filter((s) => s.watching).length,
						DEFAULT_PRESENCE_MAX_WATCHES_PER_CONNECTION
					);
					assert.strictEqual(
						states.filter((s) => s.held).length,
						DEFAULT_PRESENCE_MAX_HOLDS_PER_CONNECTION
					);
					// the earliest made take the room
					const last = rest.at(-1)!;
					assert.isTrue(last.watch_denied);
					assert.strictEqual(error_data_reason(last.watch_error!), ERROR_PRESENCE_WATCH_LIMIT);
					assert.isTrue(last.hold_denied);
					assert.strictEqual(error_data_reason(last.hold_error!), ERROR_PRESENCE_HOLD_LIMIT);
				} finally {
					await presence.client.dispose();
					await close_all([ws]);
				}
			}
		);
	});
};
