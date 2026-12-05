/**
 * `ctx.request_client` is withheld from a transactional action: awaiting the
 * client there would hold the transaction open for as long as it is silent.
 *
 * @module
 */

import { assert, test } from 'vitest';
import { literal, object, void as fuz_void } from '@fuzdev/fuz_schema/schema.ts';
import { Logger } from '@fuzdev/fuz_util/log.ts';

import { perform_action } from '#lib/actions/perform_action.ts';
import { noop_notification_sender } from '#lib/actions/notification_sender.ts';
import type { ActionHandler } from '#lib/actions/action_types.ts';
import type { RequestClient } from '#lib/actions/peer_request.ts';
import { Db } from '#lib/db/db.ts';

/** The `request_client` a handler sees, dispatched with one to give. */
const seen_request_client = async (side_effects: boolean): Promise<RequestClient | undefined> => {
	const request_client: RequestClient = () => Promise.reject(new Error('never called'));
	let calls = 0;
	let seen: RequestClient | undefined;
	const handler: ActionHandler = (_input, ctx) => {
		calls++;
		seen = ctx.request_client;
		return { ok: true };
	};
	const client = { query: () => Promise.reject(new Error('the handler reads no database')) };
	const db: Db = new Db({ client, transaction: (fn) => fn(db) });
	const result = await perform_action(
		{
			action: {
				spec: {
					method: 'probe',
					kind: 'request_response',
					initiator: 'frontend',
					auth: { account: 'none', actor: 'none' },
					side_effects,
					input: fuz_void,
					output: object({ ok: literal(true) }),
					async: true,
					description: 'test — reads its context'
				},
				handler
			},
			raw_params: undefined,
			request_id: 1,
			credential: null,
			client_ip: '127.0.0.1',
			signal: new AbortController().signal,
			notify: () => {},
			request_client
		},
		{
			record_role_snapshot_refusal: null,
			db,
			pending_effects: [],
			post_commit_effects: [],
			log: new Logger('[perform-action-test]', { level: 'off' }),
			notification_sender: noop_notification_sender,
			action_ip_rate_limiter: null,
			action_account_rate_limiter: null,
			action_mutation_rate_limiter: null,
			action_method_rate_limiters: new Map()
		}
	);
	assert.strictEqual(result.kind, 'ok');
	assert.strictEqual(calls, 1);
	if (seen !== undefined) assert.strictEqual(seen, request_client);
	return seen;
};

test('a read-only action can ask its client', async () => {
	assert.isDefined(await seen_request_client(false));
});

test('a transactional action cannot', async () => {
	assert.isUndefined(await seen_request_client(true));
});
