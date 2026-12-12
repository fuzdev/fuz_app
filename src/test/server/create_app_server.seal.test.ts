/**
 * The HTTP pending-effects layer seals a request's deferred queue once its
 * handler is over, even when there is nothing to flush, so an unawaited
 * `queue_presence_evict` whose fences come after the request evicts at once
 * and releases them rather than queue onto a queue nobody flushes.
 *
 * @module
 */

import { afterEach, assert, test } from 'vitest';
import { Logger } from '@fuzdev/fuz_util/log.ts';
import { literal, object } from '@fuzdev/fuz_schema/schema.ts';

import { create_app_server, type AppServer } from '#lib/server/app_server.ts';
import { create_stub_app_backend, create_stub_app_deps } from '#lib/testing/stubs.ts';
import { create_loopback_app_server_options } from '#lib/testing/app_server.ts';
import { define_route } from '#lib/http/route_spec.ts';
import { route_ok } from '#lib/http/route_result.ts';
import { is_post_commit_effects_sealed } from '#lib/http/pending_effects.ts';
import { ConnectionRegistry } from '#lib/actions/connection_registry.ts';
import { PresenceRegistry } from '#lib/actions/presence_registry.ts';
import { queue_presence_evict } from '#lib/actions/presence_actions.ts';
import { expect_logged_error } from '#lib/testing/logged_errors.ts';

const servers: Array<AppServer> = [];
afterEach(async () => {
	for (const server of servers.splice(0)) await server.close();
});

test('a request queuing nothing still seals its queue, so an unawaited fence is released', async () => {
	const log = new Logger('test', { level: 'off' });
	const registry = new PresenceRegistry(new ConnectionRegistry({ log: null }));
	// another removal holds the set, so the unawaited call's fence comes only
	// once the request is over
	const ahead = await registry.fence('group');
	// what the handler saw, read once the request is over
	const seen: {
		queue: Array<() => void | Promise<void>>;
		stranded: Promise<void>;
	}[] = [];
	const route = define_route({
		method: 'GET',
		path: '/api/remove',
		auth: { account: 'none', actor: 'none' },
		description: 'Fires an unawaited fenced eviction, the misuse under test.',
		input: literal(null),
		output: object({ ok: literal(true) }),
		handler: (ctx) => {
			const stranded = queue_presence_evict(
				{ post_commit_effects: ctx.post_commit_effects, log },
				registry,
				{
					fence: ['group'],
					targets: [{ kind: 'set', set_id: 'group' }],
					reason: 'closed'
				}
			);
			seen.push({ queue: ctx.post_commit_effects, stranded });
			return route_ok({ ok: true });
		}
	});
	const deps = create_stub_app_deps();
	deps.log = new Logger('test', { level: 'off' });
	const server = await create_app_server({
		...create_loopback_app_server_options(),
		backend: create_stub_app_backend({ deps }),
		session_cookie_name: '__Host-test_session',
		auth_cleanup: 'off',
		create_route_specs: () => [route]
	});
	servers.push(server);

	const res = await server.app.request('/api/remove');
	assert.strictEqual(res.status, 200);
	const [{ queue, stranded }] = seen as [(typeof seen)[number]];
	assert.deepStrictEqual(queue, [], 'the request queued nothing');
	assert.isTrue(is_post_commit_effects_sealed(queue), 'sealed with nothing to flush');

	expect_logged_error('the request settled before its fences were held');
	ahead.release();
	await stranded;
	assert.deepStrictEqual(queue, [], 'nothing queued after the request');
	assert.strictEqual(registry.fenced_sets, 0, 'released');
	// a later fence of the set is granted at once
	const later = await registry.fence('group');
	later.release();
});
