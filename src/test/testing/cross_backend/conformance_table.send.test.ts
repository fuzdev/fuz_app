import { assert, describe, test } from 'vitest';
import { void as fuz_void } from '@fuzdev/fuz_schema/schema.ts';

import { send_conformance_case } from '#lib/testing/cross_backend/conformance_table.ts';
import type { ConformancePrincipal } from '#lib/testing/cross_backend/conformance_case.ts';
import type { TestFixture } from '#lib/testing/cross_backend/setup.ts';
import type { AppSurfaceSpec } from '#lib/http/surface.ts';
import { TEST_ORIGIN } from '#lib/testing/test_origin.ts';

const surface_source = {
	route_specs: [{ method: 'POST', path: '/api/account/logout', output: fuz_void }]
} as unknown as AppSurfaceSpec;

/** The headers a REST row sends as `as`, over a transport that adds none, as in-process. */
const rest_headers = async (
	as: ConformancePrincipal,
	request_headers?: Record<string, string>
): Promise<Headers> => {
	const sent: Array<Headers> = [];
	const transport = (_url: string, init: RequestInit): Promise<Response> => {
		sent.push(new Headers(init.headers));
		return Promise.resolve(Response.json({}));
	};
	const fixture = {
		transport,
		fresh_transport: () => transport,
		create_bearer_headers: () => ({ authorization: 'Bearer token' }),
		actor: { id: 'actor' }
	} as unknown as TestFixture;
	await send_conformance_case(
		{ name: 'a REST row', request: { method: '/logout', as }, expect: { status: 200 } },
		{
			fixture,
			surface_source,
			resolved_rpc_endpoints: [],
			...(request_headers && { request_headers })
		}
	);
	assert.strictEqual(sent.length, 1);
	return sent[0]!;
};

describe('the Origin of a REST row', () => {
	test('bearer_browser sends one, which gets its token discarded', async () => {
		const headers = await rest_headers('bearer_browser');
		assert.strictEqual(headers.get('origin'), TEST_ORIGIN);
		assert.strictEqual(headers.get('authorization'), 'Bearer token');
	});

	test('token sends none, so its token is looked up', async () => {
		const headers = await rest_headers('token');
		assert.strictEqual(headers.get('origin'), null);
	});

	test('a request header in any case replaces the default', async () => {
		const headers = await rest_headers('anonymous', { Origin: 'http://localhost:1' });
		assert.strictEqual(headers.get('origin'), 'http://localhost:1');
	});
});
