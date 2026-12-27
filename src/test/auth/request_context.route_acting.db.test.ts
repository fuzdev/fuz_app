/**
 * The REST authorization phase reading `acting` off an unvalidated body.
 *
 * `read_route_acting` is bi-located: a selector on the query is read from
 * `validated_query`, one on the input from the raw body, because input
 * validation runs *after* the authority gates. Every route spec the spine itself ships carries `acting` on `query`
 * with a null `input`, so the raw-body half is reachable only from a
 * consumer-authored mutation route — which is why it gets a route spec of its
 * own here rather than riding on an existing surface.
 *
 * Five properties:
 *
 * 1. **The body survives the pre-read.** The authorization phase and
 *    `create_input_validation` share one read (`read_json_body`), and the
 *    handler gets `validated_input`.
 * 2. **A body-supplied selector picks the actor**, so a multi-actor account can
 *    reach a mutation route at all.
 * 3. **A malformed selector reads as omitted, not as an error** — the
 *    authorization phase answers first (`actor_required` on a multi-actor
 *    account), and input validation is what rejects the bad value a step later
 *    (on a single-actor account, where resolution succeeds without it).
 * 4. **Only the slot that declares `acting` is read.** An undeclared key in the
 *    other one picks no actor.
 * 5. **An account with no actor is logged**, with its id, beside the 500.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';
import * as s from '@fuzdev/fuz_schema/schema.ts';
import { ActingActor } from '#lib/primitive_schemas.ts';

import { expect_logged_error } from '#lib/testing/logged_errors.ts';
import { create_test_app } from '#lib/testing/test_app.ts';
import { query_create_actor } from '#lib/auth/account_queries.ts';
import {
	ERROR_ACTOR_REQUIRED,
	ERROR_INVALID_REQUEST_BODY,
	ERROR_NO_ACTORS_ON_ACCOUNT
} from '#lib/http/error_schemas.ts';
import { define_route, type RouteSpec } from '#lib/http/route_spec.ts';
import { route_ok } from '#lib/http/route_result.ts';

import { describe_db } from '../auth_db_default.ts';

const session_cookie_name = '__Host-test_session';
const ACTING_PATH = '/api/test_acting_echo';

const ActingEchoInput = s.object({ acting: ActingActor, note: s.string });

/**
 * A consumer-shaped mutation route: `actor: 'required'` with `acting` on the
 * body rather than the query. Echoes the resolved actor id back alongside the
 * validated `note`, so one response proves both the authorization phase and
 * input validation read the same body.
 */
const create_route_specs = (): Array<RouteSpec> => [
	define_route({
		method: 'POST',
		path: ACTING_PATH,
		auth: { account: 'required', actor: 'required' },
		description: 'Echo the resolved acting actor and the validated body',
		input: ActingEchoInput,
		output: s.object({ actor_id: s.nullable(s.string), note: s.string }),
		transaction: false,
		handler: (route) => route_ok({ actor_id: route.auth.actor.id, note: route.input.note })
	})
];

describe_db('request_context — acting on a mutation body', (get_db) => {
	describe('read_route_acting reads the raw body', () => {
		test('a body-supplied `acting` resolves that actor, and the body still reaches validation + handler', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs,
				db: get_db()
			});
			// Multi-actor, so resolution genuinely depends on the selector
			// rather than falling through to the sole-actor path.
			const second = (
				await query_create_actor({ db: get_db() }, test_app.backend.account.id, 'second_persona')
			).id;

			const res = await test_app.app.request(ACTING_PATH, {
				method: 'POST',
				headers: test_app.create_session_headers({ 'content-type': 'application/json' }),
				body: JSON.stringify({ acting: second, note: 'survives the pre-read' })
			});

			assert.strictEqual(res.status, 200);
			assert.deepStrictEqual(await res.json(), {
				actor_id: second,
				note: 'survives the pre-read'
			});
		});

		test('a multi-actor account omitting `acting` gets 400 actor_required', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs,
				db: get_db()
			});
			await query_create_actor({ db: get_db() }, test_app.backend.account.id, 'second_persona');

			const res = await test_app.app.request(ACTING_PATH, {
				method: 'POST',
				headers: test_app.create_session_headers({ 'content-type': 'application/json' }),
				body: JSON.stringify({ note: 'no selector' })
			});

			assert.strictEqual(res.status, 400);
			assert.strictEqual((await res.json()).error, ERROR_ACTOR_REQUIRED);
		});

		test('a single-actor account resolves without a selector', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs,
				db: get_db()
			});

			const res = await test_app.app.request(ACTING_PATH, {
				method: 'POST',
				headers: test_app.create_session_headers({ 'content-type': 'application/json' }),
				body: JSON.stringify({ note: 'sole actor' })
			});

			assert.strictEqual(res.status, 200);
			assert.deepStrictEqual(await res.json(), {
				actor_id: test_app.backend.actor.id,
				note: 'sole actor'
			});
		});
	});

	test('an account with no actor is a logged 500 no_actors_on_account', async () => {
		const test_app = await create_test_app({
			session_cookie_name,
			create_route_specs,
			db: get_db()
		});
		const victim = await test_app.create_account({ username: 'actorless' });
		await get_db().query('DELETE FROM actor WHERE account_id = $1', [victim.account.id]);
		expect_logged_error(`account has no active actors { account_id: '${victim.account.id}' }`);

		const res = await test_app.app.request(ACTING_PATH, {
			method: 'POST',
			headers: victim.create_session_headers({ 'content-type': 'application/json' }),
			body: JSON.stringify({ note: 'no actor' })
		});

		assert.strictEqual(res.status, 500);
		assert.deepStrictEqual(await res.json(), { error: ERROR_NO_ACTORS_ON_ACCOUNT });
	});

	describe('a selector is read only from the slot that declares it', () => {
		test('an undeclared `acting` on a loose query leaves the body to pick the actor', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs: () => [
					define_route({
						method: 'POST',
						path: ACTING_PATH,
						auth: { account: 'required', actor: 'required' },
						description: 'Declares `acting` on the input, beside a loose query',
						query: s.loose_object({}),
						input: ActingEchoInput,
						output: s.object({ actor_id: s.string }),
						transaction: false,
						handler: (route) => route_ok({ actor_id: route.auth.actor.id })
					})
				],
				db: get_db()
			});
			const second = (
				await query_create_actor({ db: get_db() }, test_app.backend.account.id, 'second_persona')
			).id;

			const res = await test_app.app.request(`${ACTING_PATH}?acting=${test_app.backend.actor.id}`, {
				method: 'POST',
				headers: test_app.create_session_headers({ 'content-type': 'application/json' }),
				body: JSON.stringify({ acting: second, note: 'the declared selector' })
			});

			assert.strictEqual(res.status, 200);
			assert.deepStrictEqual(await res.json(), { actor_id: second });
		});

		test('an undeclared `acting` on a loose body picks no actor', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs: () => [
					define_route({
						method: 'POST',
						path: ACTING_PATH,
						auth: { account: 'required', actor: 'required' },
						description: 'Declares `acting` on the query, beside a loose input',
						query: s.object({ acting: ActingActor }),
						input: s.loose_object({}),
						output: s.object({ actor_id: s.string }),
						transaction: false,
						handler: (route) => route_ok({ actor_id: route.auth.actor.id })
					})
				],
				db: get_db()
			});
			const second = (
				await query_create_actor({ db: get_db() }, test_app.backend.account.id, 'second_persona')
			).id;

			const res = await test_app.app.request(ACTING_PATH, {
				method: 'POST',
				headers: test_app.create_session_headers({ 'content-type': 'application/json' }),
				body: JSON.stringify({ acting: second })
			});

			assert.strictEqual(res.status, 400);
			assert.strictEqual((await res.json()).error, ERROR_ACTOR_REQUIRED);
		});
	});

	describe('a malformed selector reads as omitted', () => {
		test('multi-actor: the authorization phase answers actor_required, not a body-shape 400', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs,
				db: get_db()
			});
			await query_create_actor({ db: get_db() }, test_app.backend.account.id, 'second_persona');

			const res = await test_app.app.request(ACTING_PATH, {
				method: 'POST',
				headers: test_app.create_session_headers({ 'content-type': 'application/json' }),
				body: JSON.stringify({ acting: 'not-a-uuid', note: 'malformed' })
			});

			assert.strictEqual(res.status, 400);
			assert.strictEqual(
				(await res.json()).error,
				ERROR_ACTOR_REQUIRED,
				'the authority gates run first, so the selector never becomes a shape complaint here'
			);
		});

		test('single-actor: resolution succeeds, then input validation rejects the bad value', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs,
				db: get_db()
			});

			const res = await test_app.app.request(ACTING_PATH, {
				method: 'POST',
				headers: test_app.create_session_headers({ 'content-type': 'application/json' }),
				body: JSON.stringify({ acting: 'not-a-uuid', note: 'malformed' })
			});

			assert.strictEqual(res.status, 400);
			assert.strictEqual(
				(await res.json()).error,
				ERROR_INVALID_REQUEST_BODY,
				'a caller the gates admit still gets the shape error — a malformed selector is never silently accepted'
			);
		});
	});
});
