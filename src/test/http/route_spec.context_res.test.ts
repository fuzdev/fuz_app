/**
 * A route behind a middleware that read `c.res` before the handler, as Hono's
 * `cors()` does for an allowed origin. Hono then lays the context's headers
 * over the response a handler returns, which would lose a success's
 * `Set-Cookie` and any header the result shares with the context. Each kind of
 * answer, over `GET` and `HEAD`, is the one the route gives with no such
 * middleware, plus that middleware's own headers.
 *
 * @module
 */

import { describe, assert, test } from 'vitest';
import { Hono, type MiddlewareHandler } from 'hono';
import { cors } from 'hono/cors';
import { literal, loose_object } from '@fuzdev/fuz_schema/schema.ts';
import { Logger } from '@fuzdev/fuz_util/log.ts';

import { apply_route_specs, define_route, type RouteSpec } from '#lib/http/route_spec.ts';
import { route_fail, route_ok, route_raw, route_sse } from '#lib/http/route_result.ts';
import { REST_RATE_LIMIT_EXCEEDED } from '#lib/http/error_schemas.ts';
import { jsonrpc_errors } from '#lib/http/jsonrpc_errors.ts';
import { fuz_auth_guard_resolver } from '#lib/auth/auth_guard_resolver.ts';
import { create_stub_db } from '#lib/testing/stubs.ts';
import { create_sse_stream } from '#lib/realtime/sse.ts';
import { InboundBytesBudget } from '#lib/http/inbound_budget.ts';

const ORIGIN = 'https://app.example.com';
const CLEAR = 'session=; Max-Age=0';

/** Headers the context and the results below both name. */
const SHARED = { 'X-Shared': 'result', 'Retry-After': '9' } as const;

const shape = {
	method: 'GET',
	auth: { account: 'none', actor: 'none' },
	description: 'x',
	input: literal(null),
	output: loose_object({})
} as const;

const stream_of = (...chunks: Array<string>): ReadableStream<Uint8Array> =>
	new ReadableStream<Uint8Array>({
		start: (controller) => {
			for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
			controller.close();
		}
	});

const specs: Array<RouteSpec> = [
	define_route({ ...shape, path: '/ok', handler: () => route_ok({ n: 1 }) }),
	define_route({
		...shape,
		path: '/ok_cookie',
		handler: () => route_ok({ n: 1 }, { set_cookie: ['session=new', 'other=1'] })
	}),
	define_route({
		...shape,
		path: '/fail',
		rate_limit: 'ip',
		handler: () => route_fail(REST_RATE_LIMIT_EXCEEDED, { retry_after: 2 })
	}),
	define_route({
		...shape,
		path: '/raw_text',
		handler: () =>
			route_raw({ status: 418, headers: { 'Content-Type': 'text/plain', ...SHARED }, body: 'text' })
	}),
	define_route({
		...shape,
		path: '/raw_bytes',
		handler: () =>
			route_raw({
				status: 200,
				headers: { 'Content-Type': 'image/png', 'Content-Length': '3', ...SHARED },
				body: new Uint8Array([65, 66, 67])
			})
	}),
	define_route({
		...shape,
		path: '/raw_null',
		handler: () => route_raw({ status: 204, headers: SHARED })
	}),
	define_route({
		...shape,
		path: '/raw_stream',
		handler: () =>
			route_raw({
				status: 200,
				headers: { 'Content-Type': 'text/plain', ...SHARED },
				body: stream_of('one', 'two')
			})
	}),
	define_route({
		...shape,
		path: '/sse',
		handler: (route) => {
			const stream = route.open_sse<{ n: number }>({ keep_alive_ms: null });
			stream.send({ n: 1 });
			stream.close();
			return route_sse(stream);
		}
	}),
	define_route({
		...shape,
		path: '/close',
		handler: (route) => {
			route.close_connection();
			return route_ok({});
		}
	}),
	define_route({
		...shape,
		path: '/thrown',
		handler: () => {
			throw jsonrpc_errors.rate_limited('slow down', { retry_after: 3 });
		}
	}),
	define_route({
		...shape,
		path: '/gated',
		auth: { account: 'required', actor: 'none' },
		handler: () => route_ok({})
	}),
	define_route({
		...shape,
		method: 'POST',
		path: '/post',
		handler: () => route_ok({})
	})
];

const create_app = (...middleware: Array<MiddlewareHandler>): Hono => {
	const app = new Hono();
	for (const handler of middleware) app.use(handler);
	// what the middleware ahead of a route puts on the context
	app.use(async (c, next) => {
		c.header('Set-Cookie', CLEAR, { append: true });
		c.header('X-Shared', 'context');
		c.header('Retry-After', '1');
		c.header('Cache-Control', 'no-store');
		await next();
	});
	apply_route_specs(
		app,
		specs,
		fuz_auth_guard_resolver,
		new Logger('test', { level: 'off' }),
		create_stub_db(),
		{
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget(),
			open_sse: create_sse_stream
		}
	);
	return app;
};

const read = async (app: Hono, method: string, path: string): Promise<unknown> => {
	const res = await app.request(path, { method, headers: { origin: ORIGIN } });
	return {
		status: res.status,
		headers: [...res.headers].filter(([name]) => name !== 'access-control-allow-origin'),
		body: await res.text()
	};
};

describe('a route behind a middleware that read `c.res`', () => {
	const plain = create_app();
	const read_first = create_app(cors());

	for (const { path, method } of specs) {
		for (const m of method === 'GET' ? ['GET', 'HEAD'] : [method]) {
			test(`${m} ${path} answers what it does without one`, async () => {
				assert.deepStrictEqual(await read(read_first, m, path), await read(plain, m, path));
			});
		}
	}

	test("the result's headers win, its cookies follow the context's, and `cors()` keeps its own", async () => {
		const cookies = await read_first.request('/ok_cookie', { headers: { origin: ORIGIN } });
		assert.deepStrictEqual(cookies.headers.getSetCookie(), [CLEAR, 'session=new', 'other=1']);
		assert.strictEqual(cookies.headers.get('access-control-allow-origin'), '*');
		const raw = await read_first.request('/raw_text', { headers: { origin: ORIGIN } });
		assert.strictEqual(raw.headers.get('x-shared'), 'result');
	});

	test('a header `cors()` appends after the handler is on the answer', async () => {
		const app = create_app(cors({ origin: ORIGIN }));
		const res = await app.request('/ok_cookie', { headers: { origin: ORIGIN } });
		assert.strictEqual(res.headers.get('vary'), 'Origin');
		assert.deepStrictEqual(res.headers.getSetCookie(), [CLEAR, 'session=new', 'other=1']);
	});

	test('a route that ends after the request was answered leaves that answer', async () => {
		let release = (): void => {};
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		let route_done: Promise<void> | undefined;
		let answer: Response | undefined;
		const app = new Hono();
		app.use(async (c, next) => {
			await next();
			answer = c.res;
			release();
			await route_done;
			assert.strictEqual(c.res, answer);
		});
		// a timeout: answers without waiting for the route
		app.use(async (c, next) => {
			route_done = next();
			return c.text('timed out', 504);
		});
		apply_route_specs(
			app,
			[
				define_route({
					...shape,
					path: '/slow',
					handler: async () => {
						await released;
						return route_ok({});
					}
				})
			],
			fuz_auth_guard_resolver,
			new Logger('test', { level: 'off' }),
			create_stub_db(),
			{ record_role_snapshot_refusal: null, inbound_budget: new InboundBytesBudget() }
		);
		const res = await app.request('/slow');
		assert.strictEqual(res.status, 504);
		assert.strictEqual(await res.text(), 'timed out');
	});

	const late: Array<[name: string, to_handler: (on_release: () => void) => RouteSpec['handler']]> =
		[
			[
				'route_sse',
				(on_release) => (route) => {
					const stream = route.open_sse<never>();
					stream.on_close(on_release);
					return route_sse(stream);
				}
			],
			[
				'route_raw',
				(on_release) => () =>
					route_raw({
						status: 200,
						headers: { 'Content-Type': 'text/plain' },
						body: new ReadableStream<Uint8Array>({ cancel: on_release })
					})
			]
		];
	test.each(late)(
		'a %s stream returned after the request was answered is released',
		async (_name, to_handler) => {
			let released = 0;
			let answer = (): void => {};
			const answered = new Promise<void>((resolve) => {
				answer = resolve;
			});
			let route_done: Promise<void> | undefined;
			const app = new Hono();
			app.use(async (_c, next) => {
				await next();
				answer();
				await route_done;
			});
			// a timeout: answers without waiting for the route
			app.use(async (c, next) => {
				route_done = next();
				return c.text('timed out', 504);
			});
			const handler = to_handler(() => released++);
			apply_route_specs(
				app,
				[
					{
						...define_route({ ...shape, path: '/slow', handler: () => route_ok({}) }),
						handler: async (route) => {
							await answered;
							return handler(route);
						}
					}
				],
				fuz_auth_guard_resolver,
				new Logger('test', { level: 'off' }),
				create_stub_db(),
				{
					record_role_snapshot_refusal: null,
					inbound_budget: new InboundBytesBudget(),
					open_sse: create_sse_stream
				}
			);
			const res = await app.request('/slow');
			assert.strictEqual(res.status, 504);
			assert.strictEqual(await res.text(), 'timed out');
			assert.strictEqual(released, 1);
		}
	);
});
