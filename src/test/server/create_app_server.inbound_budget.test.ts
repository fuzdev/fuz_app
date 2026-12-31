/**
 * `create_app_server` binds each request to the server's in-flight budget ahead
 * of the body limit: whatever answers, the budget is whole again afterwards,
 * a stalled body holds only what it sent, and with the budget spent each layer
 * answers in its usual order.
 *
 * @module
 */

import { afterEach, assert, describe, test } from 'vitest';
import { Logger } from '@fuzdev/fuz_util/log.ts';
import { boolean, object, string } from '@fuzdev/fuz_schema/schema.ts';

import { create_app_server, type AppServer } from '#lib/server/app_server.ts';
import { create_stub_app_backend, create_stub_app_deps } from '#lib/testing/stubs.ts';
import { create_loopback_app_server_options } from '#lib/testing/app_server.ts';
import { create_test_request_headers } from '#lib/testing/test_origin.ts';
import { expect_logged_error } from '#lib/testing/logged_errors.ts';
import { define_route } from '#lib/http/route_spec.ts';
import { route_ok } from '#lib/http/route_result.ts';
import {
	INBOUND_BYTES_BUDGET_PER_PROCESS,
	MAX_JSON_TOKENS,
	type InboundBytesBudget
} from '#lib/http/inbound_budget.ts';

const MAX_BODY_SIZE = 64 * 1024;

const servers: Array<AppServer> = [];
afterEach(async () => {
	for (const server of servers.splice(0)) await server.close();
});

interface TestServer {
	server: AppServer;
	budget: InboundBytesBudget;
	/** What each run of a handler saw charged. */
	charged_in_handler: Array<number>;
}

const assemble = async (): Promise<TestServer> => {
	const deps = create_stub_app_deps();
	deps.log = new Logger('test', { level: 'off' });
	let budget: InboundBytesBudget | undefined;
	const charged_in_handler: Array<number> = [];
	const server = await create_app_server({
		...create_loopback_app_server_options(),
		backend: create_stub_app_backend({ deps }),
		session_cookie_name: '__Host-test_session',
		auth_cleanup: 'off',
		max_body_size: MAX_BODY_SIZE,
		create_route_specs: (context) => {
			budget = context.inbound_budget;
			const input = object({ a: string });
			const output = object({ ok: boolean });
			const observe = (): void => {
				charged_in_handler.push(
					INBOUND_BYTES_BUDGET_PER_PROCESS - context.inbound_budget.available
				);
			};
			return [
				define_route({
					method: 'POST',
					path: '/api/public',
					auth: { account: 'none', actor: 'none' },
					description: 'Takes a JSON body from anyone.',
					input,
					output,
					handler: () => {
						observe();
						return route_ok({ ok: true });
					}
				}),
				define_route({
					method: 'POST',
					path: '/api/account',
					auth: { account: 'required', actor: 'none' },
					description: 'Takes a JSON body from an account.',
					input,
					output,
					handler: () => route_ok({ ok: true })
				}),
				define_route({
					method: 'POST',
					path: '/api/throws',
					auth: { account: 'none', actor: 'none' },
					description: 'Throws once its body is validated.',
					input,
					output,
					handler: () => {
						observe();
						throw new Error('handler threw');
					}
				})
			];
		}
	});
	servers.push(server);
	assert.ok(budget);
	return { server, budget, charged_in_handler };
};

const JSON_TYPE = 'application/json';
const BODY = '{"a":"x"}';
/** The body's text and its three tokens. */
const BODY_CHARGE = BODY.length + 3 * 256;

/** How a body is framed: its declared length, or `Transfer-Encoding`. */
type Framing = 'declared' | 'chunked';
const FRAMINGS: Array<Framing> = ['declared', 'chunked'];

const post = (
	server: AppServer,
	path: string,
	framing: Framing,
	body: string,
	content_type: string,
	origin?: string
): Response | Promise<Response> =>
	server.app.request(path, {
		method: 'POST',
		headers: {
			...create_test_request_headers({ 'content-type': content_type }),
			...(origin ? { origin } : {}),
			...(framing === 'declared'
				? { 'content-length': String(body.length) }
				: { 'transfer-encoding': 'chunked' })
		},
		body: framing === 'declared' ? body : new Response(body).body,
		duplex: 'half'
	} as RequestInit);

type Case = [
	label: string,
	status: number,
	path: string,
	body: string,
	content_type: string,
	origin?: string
];

const PAST_BODY_CAP = JSON.stringify({ a: 'x'.repeat(MAX_BODY_SIZE) });
const PAST_TOKEN_CAP = `{"a":[${Array(MAX_JSON_TOKENS).fill('0').join(',')}]}`;

for (const framing of FRAMINGS) {
	describe(`the in-flight budget, a ${framing} body`, () => {
		const ways_out: Array<Case> = [
			['success', 200, '/api/public', BODY, JSON_TYPE],
			['a body that is not JSON', 400, '/api/public', 'nope', JSON_TYPE],
			['a body its schema refuses', 400, '/api/public', '{"a":1}', JSON_TYPE],
			['a body past the token cap', 400, '/api/public', PAST_TOKEN_CAP, JSON_TYPE],
			['no credential', 401, '/api/account', BODY, JSON_TYPE],
			['a foreign origin', 403, '/api/public', BODY, JSON_TYPE, 'https://attacker.example'],
			['no route', 404, '/api/missing', BODY, JSON_TYPE],
			['a body past the cap', 413, '/api/public', PAST_BODY_CAP, JSON_TYPE],
			['a wrong content type', 415, '/api/public', BODY, 'text/plain']
		];

		test.each(ways_out)(
			'is whole again after %s (%i)',
			async (_label, status, path, body, content_type, origin) => {
				const { server, budget } = await assemble();
				const res = await post(server, path, framing, body, content_type, origin);
				assert.strictEqual(res.status, status);
				assert.strictEqual(budget.available, INBOUND_BYTES_BUDGET_PER_PROCESS);
			}
		);

		test('is whole again after a handler that throws (500)', async () => {
			expect_logged_error(/handler threw/);
			const { server, budget, charged_in_handler } = await assemble();
			const res = await post(server, '/api/throws', framing, BODY, JSON_TYPE);
			assert.strictEqual(res.status, 500);
			assert.deepStrictEqual(charged_in_handler, [BODY_CHARGE]);
			assert.strictEqual(budget.available, INBOUND_BYTES_BUDGET_PER_PROCESS);
		});

		test('holds the body and its tokens while the handler runs', async () => {
			const { server, charged_in_handler } = await assemble();
			await post(server, '/api/public', framing, BODY, JSON_TYPE);
			assert.deepStrictEqual(charged_in_handler, [BODY_CHARGE]);
		});

		// the budget short of every body, whatever answers ahead of the read
		const spent: Array<Case> = [
			['a valid body', 503, '/api/public', BODY, JSON_TYPE],
			['a body that is not JSON', 503, '/api/public', 'nope', JSON_TYPE],
			['a body past the token cap', 503, '/api/public', PAST_TOKEN_CAP, JSON_TYPE],
			['no credential', 401, '/api/account', BODY, JSON_TYPE],
			['a foreign origin', 403, '/api/public', BODY, JSON_TYPE, 'https://attacker.example'],
			['no route', 404, '/api/missing', BODY, JSON_TYPE],
			['a wrong content type', 415, '/api/public', BODY, 'text/plain']
		];

		test.each(spent)(
			'spent, %s answers %i',
			async (_label, status, path, body, content_type, origin) => {
				const { server, budget, charged_in_handler } = await assemble();
				assert.ok(budget.try_charge(INBOUND_BYTES_BUDGET_PER_PROCESS));
				const res = await post(server, path, framing, body, content_type, origin);
				assert.strictEqual(res.status, status);
				if (status === 503) {
					assert.deepStrictEqual(await res.json(), { error: 'service_unavailable' });
				}
				assert.deepStrictEqual(charged_in_handler, []);
				assert.strictEqual(budget.available, 0);
			}
		);
	});
}

describe('the in-flight budget, stalled bodies', () => {
	test('hold what they sent, whatever they declare, and a request beside them is served', async () => {
		const { server, budget } = await assemble();
		const answers: Array<Promise<Response>> = [];
		const bodies: Array<ReadableStreamDefaultController<Uint8Array>> = [];
		/** Sends `sent`, then nothing until its body is ended below. */
		const stall = (path: string, sent: string, framing: Record<string, string>): void => {
			const body = new ReadableStream<Uint8Array>({
				start: (controller) => {
					if (sent) controller.enqueue(new TextEncoder().encode(sent));
					bodies.push(controller);
				}
			});
			answers.push(
				Promise.resolve(
					server.app.request(path, {
						method: 'POST',
						headers: { ...create_test_request_headers({ 'content-type': JSON_TYPE }), ...framing },
						body,
						duplex: 'half'
					} as RequestInit)
				)
			);
		};
		const declared = { 'content-length': String(MAX_BODY_SIZE) };
		const chunked = { 'transfer-encoding': 'chunked' };
		// more than would fill the budget at a cap each
		for (let i = 0; i <= INBOUND_BYTES_BUDGET_PER_PROCESS / MAX_BODY_SIZE / 2; i++) {
			stall('/api/public', '', declared);
			stall('/api/missing', '', chunked);
		}
		stall('/api/public', 'x'.repeat(300), declared);
		stall('/api/public', 'x'.repeat(300), chunked);
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.strictEqual(INBOUND_BYTES_BUDGET_PER_PROCESS - budget.available, 600);
		for (const framing of FRAMINGS) {
			const res = await post(server, '/api/public', framing, BODY, JSON_TYPE);
			assert.strictEqual(res.status, 200);
		}
		// a server closes once its requests are answered
		for (const body of bodies) body.close();
		await Promise.all(answers);
		assert.strictEqual(budget.available, INBOUND_BYTES_BUDGET_PER_PROCESS);
	});
});

describe('the in-flight budget, spent', () => {
	test('a declared length past the cap is still 413', async () => {
		const { server, budget } = await assemble();
		assert.ok(budget.try_charge(INBOUND_BYTES_BUDGET_PER_PROCESS));
		const res = await post(server, '/api/public', 'declared', PAST_BODY_CAP, JSON_TYPE);
		assert.strictEqual(res.status, 413);
	});

	test('a request with no body is still 400', async () => {
		const { server, budget } = await assemble();
		assert.ok(budget.try_charge(INBOUND_BYTES_BUDGET_PER_PROCESS));
		const res = await server.app.request('/api/public', {
			method: 'POST',
			headers: create_test_request_headers({ 'content-type': JSON_TYPE })
		});
		assert.strictEqual(res.status, 400);
		assert.deepStrictEqual(await res.json(), { error: 'invalid_json_body' });
	});
});
