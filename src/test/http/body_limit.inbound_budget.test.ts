/**
 * Tests for `http/body_limit.ts` on a request bound to the server's in-flight
 * budget: a body with no declared length is charged as it is buffered, and the
 * buffering stops at the first chunk the budget can't hold.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';
import { Hono } from 'hono';

import { create_body_limit_middleware } from '#lib/http/body_limit.ts';
import { ERROR_PAYLOAD_TOO_LARGE } from '#lib/http/error_schemas.ts';
import { bind_inbound_json_budget, read_json_body } from '#lib/http/json_text.ts';
import {
	INBOUND_BYTES_BUDGET_PER_PROCESS,
	InboundBytesBudget,
	JSON_TOKEN_HEAP_BYTES
} from '#lib/http/inbound_budget.ts';

const MAX_SIZE = 100;
const BODY = '{"a":1}';
const BODY_CHARGE = BODY.length + 3 * JSON_TOKEN_HEAP_BYTES;

const charged = (budget: InboundBytesBudget): number =>
	INBOUND_BYTES_BUDGET_PER_PROCESS - budget.available;

/** A budget with `free` bytes left. */
const budget_with = (free: number): InboundBytesBudget => {
	const budget = new InboundBytesBudget();
	assert.ok(budget.try_charge(INBOUND_BYTES_BUDGET_PER_PROCESS - free));
	return budget;
};

/**
 * An app binding each request to `budget` (`null` binds none) ahead of the cap,
 * with a route that reads JSON, one that streams the raw body, and one that
 * reads nothing. `on_middleware` runs between the cap and the routes.
 */
const create_test_app = (
	budget: InboundBytesBudget | null,
	on_middleware: () => void = () => {},
	limits = 1
): Hono => {
	const app = new Hono();
	if (budget) {
		app.use(async (c, next) => {
			const release = bind_inbound_json_budget(c.req.raw, budget);
			try {
				await next();
			} finally {
				release();
			}
		});
	}
	for (let i = 0; i < limits; i++) app.use(create_body_limit_middleware(MAX_SIZE));
	app.use(async (_c, next) => {
		on_middleware();
		await next();
	});
	app.post('/json', async (c) =>
		c.json({ read: await read_json_body(c.req), charged: charged(budget!) })
	);
	app.post('/raw', async (c) => {
		try {
			return c.json({ length: (await c.req.raw.arrayBuffer()).byteLength });
		} catch (error) {
			return c.json({ failed: String(error) }, 500);
		}
	});
	app.post('/ignored', (c) => c.json({ ok: true }));
	return app;
};

/** A body delivered on demand, counting the chunks pulled off it. */
const create_counted_body = (
	...chunks: Array<string>
): { body: ReadableStream<Uint8Array>; pulls: () => number } => {
	let pulls = 0;
	return {
		body: new ReadableStream(
			{
				pull(controller) {
					const chunk = chunks[pulls];
					if (chunk === undefined) {
						controller.close();
						return;
					}
					pulls++;
					controller.enqueue(new TextEncoder().encode(chunk));
				}
			},
			{ highWaterMark: 0 }
		),
		pulls: () => pulls
	};
};

const post_chunked = (
	app: Hono,
	path: string,
	body: ReadableStream<Uint8Array>,
	headers: Record<string, string> = { 'transfer-encoding': 'chunked' }
): Response | Promise<Response> =>
	app.request(path, { method: 'POST', headers, body, duplex: 'half' } as RequestInit);

describe('create_body_limit_middleware on a bound request', () => {
	test('charges what has arrived while it buffers, then the tokens on top', async () => {
		const budget = new InboundBytesBudget();
		const while_buffering: Array<number> = [];
		let after_buffering: number | null = null;
		const app = create_test_app(budget, () => {
			after_buffering = charged(budget);
		});
		const chunks = [BODY.slice(0, 3), BODY.slice(3)];
		const body = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					while_buffering.push(charged(budget));
					const chunk = chunks.shift();
					if (chunk === undefined) controller.close();
					else controller.enqueue(new TextEncoder().encode(chunk));
				}
			},
			{ highWaterMark: 0 }
		);
		const res = await post_chunked(app, '/json', body);
		assert.deepStrictEqual(while_buffering, [0, 3, BODY.length]);
		assert.strictEqual(after_buffering, BODY.length);
		assert.deepStrictEqual(await res.json(), {
			read: { ok: true, value: { a: 1 } },
			charged: BODY_CHARGE
		});
		assert.strictEqual(charged(budget), 0);
	});

	test('a body needs its own size free, not the cap, a length beside Transfer-Encoding too', async () => {
		const headers = { 'content-length': '9999', 'transfer-encoding': 'chunked' };
		for (const [free, ok] of [
			[BODY_CHARGE, true],
			[BODY.length - 1, false]
		] as const) {
			const { body } = create_counted_body(BODY);
			const res = await post_chunked(create_test_app(budget_with(free)), '/json', body, headers);
			assert.strictEqual((await res.json()).read.ok, ok);
		}
	});

	test('stops at the chunk the budget cannot hold, and the request goes on', async () => {
		const budget = budget_with(10);
		let reached = 0;
		const app = create_test_app(budget, () => {
			reached++;
		});
		const json = create_counted_body('123456', '789abc', 'def');
		const res = await post_chunked(app, '/json', json.body);
		assert.strictEqual(res.status, 200);
		assert.deepStrictEqual((await res.json()).read, { ok: false, refusal: 'server_busy' });
		assert.strictEqual(json.pulls(), 2);

		const ignored = create_counted_body('123456', '789abc', 'def');
		assert.strictEqual((await post_chunked(app, '/ignored', ignored.body)).status, 200);
		assert.strictEqual(ignored.pulls(), 2);
		assert.strictEqual(reached, 2);
		assert.strictEqual(budget.available, 10);
	});

	test('refused, a handler that streams the body itself still gets it, up to the cap', async () => {
		const app = create_test_app(budget_with(0));
		const at_cap = create_counted_body('x'.repeat(60), 'x'.repeat(40));
		const passed = await post_chunked(app, '/raw', at_cap.body);
		assert.deepStrictEqual(await passed.json(), { length: MAX_SIZE });

		// the handler's own answer to its failed read gives way to the cap's
		const past_cap = create_counted_body('x'.repeat(60), 'x'.repeat(41), 'x');
		const failed = await post_chunked(app, '/raw', past_cap.body);
		assert.strictEqual(failed.status, 413);
		assert.deepStrictEqual(await failed.json(), { error: ERROR_PAYLOAD_TOO_LARGE });
		assert.strictEqual(failed.headers.get('connection'), 'close');
		assert.strictEqual(past_cap.pulls(), 2);
	});

	test('a body past the cap is refused with 413, its charge given back', async () => {
		const budget = new InboundBytesBudget();
		const { body, pulls } = create_counted_body('x'.repeat(MAX_SIZE), 'x', 'x');
		const res = await post_chunked(create_test_app(budget), '/json', body);
		assert.strictEqual(res.status, 413);
		assert.deepStrictEqual(await res.json(), { error: ERROR_PAYLOAD_TOO_LARGE });
		assert.strictEqual(res.headers.get('connection'), 'close');
		assert.strictEqual(pulls(), 2);
		assert.strictEqual(charged(budget), 0);
	});

	test('a body that breaks off gives its charge back', async () => {
		const budget = new InboundBytesBudget();
		const app = create_test_app(budget);
		app.onError((_error, c) => c.text('broke off', 500));
		const body = new ReadableStream<Uint8Array>({
			pull: () => Promise.reject(new Error('aborted'))
		});
		assert.strictEqual((await post_chunked(app, '/json', body)).status, 500);
		assert.strictEqual(charged(budget), 0);
	});

	test('two caps on one path charge the body once', async () => {
		const budget = new InboundBytesBudget();
		const app = create_test_app(budget, () => {}, 2);
		const res = await post_chunked(app, '/json', create_counted_body(BODY).body);
		assert.strictEqual((await res.json()).charged, BODY_CHARGE);
		assert.strictEqual(charged(budget), 0);
	});

	test('a request with neither header is charged what its stream brings', async () => {
		const app = create_test_app(budget_with(0));
		const res = await app.request('/ignored', { method: 'POST' });
		assert.strictEqual(res.status, 200);
		// a runtime's stream over no body
		const { body } = create_counted_body();
		const empty = await post_chunked(app, '/raw', body, {});
		assert.deepStrictEqual(await empty.json(), { length: 0 });
		// a body over HTTP/2, which needs neither
		const framed = await post_chunked(app, '/json', create_counted_body(BODY).body, {});
		assert.deepStrictEqual((await framed.json()).read, { ok: false, refusal: 'server_busy' });
	});
});

describe('create_body_limit_middleware on an unbound request', () => {
	test('buffers a body with no declared length and applies the cap', async () => {
		const app = create_test_app(null);
		const passed = await post_chunked(app, '/raw', create_counted_body(BODY).body);
		assert.deepStrictEqual(await passed.json(), { length: BODY.length });
		const ignored = create_counted_body(BODY);
		assert.strictEqual((await post_chunked(app, '/ignored', ignored.body)).status, 200);
		assert.strictEqual(ignored.pulls(), 1);
		const over = create_counted_body('x'.repeat(MAX_SIZE), 'x');
		assert.strictEqual((await post_chunked(app, '/raw', over.body)).status, 413);
	});
});
