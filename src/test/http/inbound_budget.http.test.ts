/**
 * Tests for the inbound JSON budget on the HTTP sites — `POST /rpc`, `GET /rpc`
 * `?params=`, and a REST JSON body: the token cap refused with each site's
 * unparseable answer, the process budget's 503, the order of a body's charge,
 * its scan and its parse, and the charge held until the response.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';
import { Hono } from 'hono';
import { Logger } from '@fuzdev/fuz_util/log.ts';
import { object, string, void as fuz_void } from '@fuzdev/fuz_schema/schema.ts';

import { create_rpc_endpoint } from '#lib/actions/action_rpc.ts';
import { noop_notification_sender } from '#lib/actions/notification_sender.ts';
import { apply_route_specs, define_route } from '#lib/http/route_spec.ts';
import { route_ok } from '#lib/http/route_result.ts';
import { fuz_auth_guard_resolver } from '#lib/auth/auth_guard_resolver.ts';
import { create_stub_db } from '#lib/testing/stubs.ts';
import { create_fuz_authorization_handler } from '#lib/auth/request_context.ts';
import { RESOLVED_AUTH_KEY } from '#lib/hono_context.ts';
import { create_test_resolved_auth } from '#lib/testing/resolved_auth.ts';
import { create_test_context } from '#lib/testing/entities.ts';
import { ActingActor } from '#lib/primitive_schemas.ts';
import {
	INBOUND_BYTES_BUDGET_PER_PROCESS,
	InboundBytesBudget,
	MAX_JSON_TOKENS
} from '#lib/http/inbound_budget.ts';
import { INBOUND_BUDGET_EXHAUSTED_MESSAGE, JSONRPC_ERROR_CODES } from '#lib/http/jsonrpc_errors.ts';
import { ERROR_INVALID_JSON_BODY, ERROR_SERVICE_UNAVAILABLE } from '#lib/http/error_schemas.ts';

const log = new Logger('test', { level: 'off' });
const db = create_stub_db();

const zeros = (n: number): string => Array(n).fill('0').join(',');

/** An array of `n` zeros as `{"x":[…]}`: `n + 3` tokens. */
const object_of = (n: number): string => `{"x":[${zeros(n)}]}`;

/** The app: an RPC endpoint and one REST route taking a JSON body, over `budget`. */
const create_app = (
	budget: InboundBytesBudget,
	on_rpc: (available: number) => void = () => {}
): Hono => {
	const app = new Hono();
	const rpc = create_rpc_endpoint({
		record_role_snapshot_refusal: null,
		notification_sender: noop_notification_sender,
		path: '/api/rpc',
		actions: [
			{
				spec: {
					method: 'probe',
					kind: 'request_response',
					initiator: 'frontend',
					auth: { account: 'none', actor: 'none' },
					side_effects: false,
					input: fuz_void,
					output: object({ ok: string }),
					async: true,
					description: 'Reports what the budget holds while it runs'
				},
				handler: () => {
					on_rpc(budget.available);
					return { ok: 'yes' };
				}
			}
		],
		log,
		action_ip_rate_limiter: null,
		action_account_rate_limiter: null,
		action_mutation_rate_limiter: null,
		action_method_rate_limiters: new Map()
	});
	const rest = define_route({
		method: 'POST',
		path: '/api/thing',
		auth: { account: 'none', actor: 'none' },
		input: object({ name: string }),
		output: object({ available: string }),
		handler: () => route_ok({ available: String(budget.available) }),
		description: 'Reports what the budget holds while it runs'
	});
	apply_route_specs(app, [...rpc, rest], fuz_auth_guard_resolver, log, db, {
		record_role_snapshot_refusal: null,
		inbound_budget: budget
	});
	return app;
};

const post_json = (
	app: Hono,
	path: string,
	body: string,
	headers: Record<string, string> = {}
): Promise<Response> =>
	Promise.resolve(
		app.request(path, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', ...headers },
			body
		})
	);

const rpc_body = (params: string): string =>
	`{"jsonrpc":"2.0","id":1,"method":"probe","params":${params}}`;

/** The envelope's tokens beside its params: the object, four keys, three values. */
const RPC_ENVELOPE_TOKENS = 8;

const get_rpc = (app: Hono, params: string): Promise<Response> =>
	Promise.resolve(app.request(`/api/rpc?method=probe&id=7&params=${encodeURIComponent(params)}`));

describe('the token cap', () => {
	test('POST /rpc: at the cap it parses, past it parse_error with id null', async () => {
		const app = create_app(new InboundBytesBudget());
		// the boundary rides params the void schema refuses once they parse
		const at_cap = await post_json(
			app,
			'/api/rpc',
			rpc_body(`{"x":[${zeros(MAX_JSON_TOKENS - RPC_ENVELOPE_TOKENS - 3)}]}`)
		);
		assert.strictEqual(at_cap.status, 400);
		const at_cap_body = await at_cap.json();
		assert.strictEqual(at_cap_body.error.code, JSONRPC_ERROR_CODES.invalid_params);
		assert.strictEqual(at_cap_body.id, 1);

		const past = await post_json(
			app,
			'/api/rpc',
			rpc_body(`{"x":[${zeros(MAX_JSON_TOKENS - RPC_ENVELOPE_TOKENS - 2)}]}`)
		);
		assert.strictEqual(past.status, 400);
		const past_body = await past.json();
		assert.strictEqual(past_body.error.code, JSONRPC_ERROR_CODES.parse_error);
		assert.strictEqual(past_body.id, null);
	});

	test('GET /rpc: past the cap ?params= is invalid_params with the request id', async () => {
		const app = create_app(new InboundBytesBudget());
		const res = await get_rpc(app, object_of(MAX_JSON_TOKENS));
		assert.strictEqual(res.status, 400);
		const body = await res.json();
		assert.strictEqual(body.error.code, JSONRPC_ERROR_CODES.invalid_params);
		assert.strictEqual(body.error.message, 'params query parameter is not valid JSON');
		assert.strictEqual(body.id, 7);
	});

	test('REST: at the cap the schema refuses it, past it invalid_json_body', async () => {
		const app = create_app(new InboundBytesBudget());
		const at_cap = await post_json(app, '/api/thing', object_of(MAX_JSON_TOKENS - 3));
		assert.strictEqual(at_cap.status, 400);
		assert.strictEqual((await at_cap.json()).error, 'invalid_request_body');
		const past = await post_json(app, '/api/thing', object_of(MAX_JSON_TOKENS - 2));
		assert.strictEqual(past.status, 400);
		assert.deepStrictEqual(await past.json(), { error: ERROR_INVALID_JSON_BODY });
	});
});

describe('the process budget', () => {
	const exhausted = (): { budget: InboundBytesBudget; release: () => void } => {
		const budget = new InboundBytesBudget();
		const hog = budget.try_charge(INBOUND_BYTES_BUDGET_PER_PROCESS);
		assert.ok(hog);
		return { budget, release: hog.release };
	};

	test('POST /rpc: spent, a body is 503 service_unavailable with id null, valid or not, past the token cap too', async () => {
		const { budget } = exhausted();
		const app = create_app(budget);
		const busy = await post_json(app, '/api/rpc', rpc_body('{}'));
		assert.strictEqual(busy.status, 503);
		assert.deepStrictEqual(await busy.json(), {
			jsonrpc: '2.0',
			id: null,
			error: {
				code: JSONRPC_ERROR_CODES.service_unavailable,
				message: INBOUND_BUDGET_EXHAUSTED_MESSAGE
			}
		});
		assert.strictEqual(INBOUND_BUDGET_EXHAUSTED_MESSAGE, 'server busy');
		// a body is charged before it is scanned or parsed, so these are busy too
		assert.strictEqual((await post_json(app, '/api/rpc', '{')).status, 503);
		const past = await post_json(app, '/api/rpc', rpc_body(object_of(MAX_JSON_TOKENS)));
		assert.strictEqual(past.status, 503);
	});

	test('GET /rpc: spent, ?params= is 503 with the request id; past the cap still invalid_params', async () => {
		const { budget } = exhausted();
		const app = create_app(budget);
		const busy = await get_rpc(app, '{}');
		assert.strictEqual(busy.status, 503);
		const body = await busy.json();
		assert.strictEqual(body.id, 7);
		assert.strictEqual(body.error.code, JSONRPC_ERROR_CODES.service_unavailable);
		assert.strictEqual(body.error.message, INBOUND_BUDGET_EXHAUSTED_MESSAGE);
		const past = await get_rpc(app, object_of(MAX_JSON_TOKENS));
		assert.strictEqual(past.status, 400);
		assert.strictEqual((await past.json()).error.code, JSONRPC_ERROR_CODES.invalid_params);
		// no ?params= charges nothing
		assert.strictEqual((await app.request('/api/rpc?method=probe&id=7')).status, 200);
	});

	test('REST: spent, a body is the flat 503, past the token cap too', async () => {
		const { budget, release } = exhausted();
		const app = create_app(budget);
		const busy = await post_json(app, '/api/thing', '{"name":"a"}');
		assert.strictEqual(busy.status, 503);
		assert.deepStrictEqual(await busy.json(), { error: ERROR_SERVICE_UNAVAILABLE });
		const past = await post_json(app, '/api/thing', object_of(MAX_JSON_TOKENS));
		assert.strictEqual(past.status, 503);
		assert.deepStrictEqual(await past.json(), { error: ERROR_SERVICE_UNAVAILABLE });
		release();
		assert.strictEqual((await post_json(app, '/api/thing', '{"name":"a"}')).status, 200);
	});

	test('spent, a declared body past the cap is 503 at both sites, and a wrong content type still 415', async () => {
		const { budget } = exhausted();
		const app = create_app(budget);
		const past = object_of(MAX_JSON_TOKENS);
		const declare = (body: string) => ({ 'Content-Length': String(body.length) });

		const rpc_past = rpc_body(past);
		const rpc = await post_json(app, '/api/rpc', rpc_past, declare(rpc_past));
		assert.strictEqual(rpc.status, 503);
		assert.deepStrictEqual(await rpc.json(), {
			jsonrpc: '2.0',
			id: null,
			error: {
				code: JSONRPC_ERROR_CODES.service_unavailable,
				message: INBOUND_BUDGET_EXHAUSTED_MESSAGE
			}
		});
		const rest = await post_json(app, '/api/thing', past, declare(past));
		assert.strictEqual(rest.status, 503);
		assert.deepStrictEqual(await rest.json(), { error: ERROR_SERVICE_UNAVAILABLE });

		for (const path of ['/api/rpc', '/api/thing']) {
			const res = await post_json(app, path, '{}', {
				...declare('{}'),
				'Content-Type': 'text/plain'
			});
			assert.strictEqual(res.status, 415, path);
		}
	});

	test('a charge is held while the request runs and released after its response', async () => {
		const budget = new InboundBytesBudget();
		let seen: number | null = null;
		const app = create_app(budget, (available) => {
			seen = available;
		});
		const body = rpc_body('{}');
		const res = await post_json(app, '/api/rpc', body);
		assert.strictEqual(res.status, 200);
		// the body's bytes plus the per-token estimate: the envelope and `{}`
		assert.strictEqual(
			seen,
			INBOUND_BYTES_BUDGET_PER_PROCESS - (body.length + (RPC_ENVELOPE_TOKENS + 1) * 256)
		);
		assert.strictEqual(budget.available, INBOUND_BYTES_BUDGET_PER_PROCESS);

		const rest = await post_json(app, '/api/thing', '{"name":"a"}');
		assert.deepStrictEqual(await rest.json(), {
			available: String(INBOUND_BYTES_BUDGET_PER_PROCESS - (12 + 3 * 256))
		});
		assert.strictEqual(budget.available, INBOUND_BYTES_BUDGET_PER_PROCESS);

		const get = await get_rpc(app, '{}');
		assert.strictEqual(get.status, 200);
		assert.strictEqual(seen, INBOUND_BYTES_BUDGET_PER_PROCESS - (2 + 256));
		assert.strictEqual(budget.available, INBOUND_BYTES_BUDGET_PER_PROCESS);
	});

	test('refused requests release their charge', async () => {
		const budget = new InboundBytesBudget();
		const app = create_app(budget);
		// charged, then refused by the schema
		assert.strictEqual((await post_json(app, '/api/thing', '{"name":1}')).status, 400);
		assert.strictEqual((await post_json(app, '/api/rpc', rpc_body('{"x":1}'))).status, 400);
		assert.strictEqual(budget.available, INBOUND_BYTES_BUDGET_PER_PROCESS);
	});
});

describe('the acting read', () => {
	test('spent, an actor route answers the 503 its body would, not actor_required', async () => {
		const budget = new InboundBytesBudget();
		const hog = budget.try_charge(INBOUND_BYTES_BUDGET_PER_PROCESS);
		assert.ok(hog);
		const app = new Hono();
		const account = create_test_context().account;
		app.use('/*', async (c, next) => {
			c.set(RESOLVED_AUTH_KEY, create_test_resolved_auth({ credential_type: 'session', account }));
			await next();
		});
		const spec = define_route({
			method: 'POST',
			path: '/api/acted',
			auth: { account: 'required', actor: 'required' },
			input: object({ acting: ActingActor, name: string }),
			output: object({ ok: string }),
			handler: () => route_ok({ ok: 'yes' }),
			description: 'An actor-grain mutation'
		});
		apply_route_specs(app, [spec], fuz_auth_guard_resolver, log, db, {
			record_role_snapshot_refusal: null,
			inbound_budget: budget,
			// the busy read answers before the phase reaches the database
			authorize: create_fuz_authorization_handler({ db }, log)
		});
		const res = await post_json(app, '/api/acted', '{"name":"a"}');
		assert.strictEqual(res.status, 503);
		assert.deepStrictEqual(await res.json(), { error: ERROR_SERVICE_UNAVAILABLE });
		hog.release();
	});
});
