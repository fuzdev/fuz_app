/**
 * A `cell_create` or `cell_clone` resent with its nonce, when the checks that let the
 * first one through would refuse it now: a repeat is found before any of them, and
 * answered as an ordinary read of the cell.
 *
 * The states no verb makes are set by SQL: a holder row gone, and a cell handed to
 * another owner. The rest of a repeat, over the wire on both spines, is the shared
 * suites' (`testing/cross_backend/cell_crud.ts`, `cell_relations.ts`), and two requests
 * in flight at once are pinned in `../cross_backend/lock_pins.cross.test.ts`. Twin of
 * the Rust `fuz_cell_actions` nonce tests.
 *
 * @module
 */

import { assert, test } from 'vitest';

import {
	cell_clone_action_spec,
	cell_create_action_spec,
	ERROR_CELL_CREATE_FORBIDDEN,
	ERROR_CELL_NONCE_SPENT,
	ERROR_CELL_NOT_FOUND,
	ERROR_CELL_PATH_ADMIN_ONLY,
	ERROR_CELL_REF_NOT_HELD,
	type CellCloneInput,
	type CellCreateInput,
	type CellNonce
} from '#lib/auth/cell_action_specs.ts';
import type { CellJson, CellPath } from '#lib/auth/cell_json_schema.ts';
import { ROLE_ADMIN } from '#lib/auth/role_schema.ts';
import { PgFactStore } from '#lib/db/fact_store.ts';
import { jsonrpc_errors } from '#lib/http/jsonrpc_errors.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';
import type { RpcCallResultForSpec } from '#lib/testing/rpc_helpers.ts';
import type { TestAccount } from '#lib/testing/test_app.ts';

import { describe_db } from '../cell_db_fixture.ts';
import { call, create_cell_test_app } from './cell_test_helpers.ts';
import { error_reason } from './rpc_test_helpers.ts';

const NONCE = '1a2b3c4d5e6f708192a3b4c5d6e7f809' as CellNonce;
const UNUSED_NONCE = '1a2b3c4d5e6f708192a3b4c5d6e7f80a' as CellNonce;

type Answer = RpcCallResultForSpec<typeof cell_create_action_spec | typeof cell_clone_action_spec>;

describe_db('cell nonce', (get_db) => {
	/** An app whose create gate and validator a test can close. */
	const setup = async () => {
		const gates = { create_open: true, data_valid: true };
		const app = await create_cell_test_app(get_db, {
			authorize_create: { authorize: () => ({ allow: gates.create_open }) },
			validate_data: () => {
				if (!gates.data_valid) {
					throw jsonrpc_errors.invalid_params('closed', { reason: 'data_closed' });
				}
			}
		});
		const maker = await app.create_account({ username: 'nonce_maker' });
		const other = await app.create_account({ username: 'nonce_other' });
		const create = (input: CellCreateInput, who: TestAccount = maker) =>
			call(app, cell_create_action_spec, input, who.create_session_headers());
		const clone = (input: CellCloneInput, who: TestAccount = maker) =>
			call(app, cell_clone_action_spec, input, who.create_session_headers());
		const cells = async (): Promise<number> =>
			(await get_db().query<{ n: number }>('SELECT count(*)::int AS n FROM cell'))[0]!.n;
		const audits = async (): Promise<number> =>
			(await get_db().query<{ n: number }>('SELECT count(*)::int AS n FROM audit_log'))[0]!.n;
		return { app, gates, maker, other, create, clone, cells, audits };
	};

	const made = (r: Answer): CellJson => {
		assert.ok(r.ok, JSON.stringify(r));
		assert.strictEqual(r.result.created, true);
		return r.result.cell;
	};
	const repeated = (r: Answer): CellJson => {
		assert.ok(r.ok, JSON.stringify(r));
		assert.strictEqual(r.result.created, false);
		return r.result.cell;
	};
	const refused = (r: Answer, reason: string): void => {
		assert.ok(!r.ok, JSON.stringify(r));
		assert.strictEqual(error_reason(r), reason);
	};

	test('a create is answered after each gate that let it through closed', async () => {
		const { gates, maker, other, create, cells, audits } = await setup();
		const db = get_db();
		const held = await new PgFactStore({ deps: { db } }).put(new TextEncoder().encode('held'), {
			holder: maker.actor.id
		});
		const parent = made(await create({ data: {}, visibility: 'public' }, other));
		const middle = made(await create({ data: {}, visibility: 'public', parent_id: parent.id }));
		const input: CellCreateInput = { data: { cover: held }, parent_id: middle.id };
		const cell = made(await create({ ...input, nonce: NONCE }));
		assert.strictEqual(cell.root_id, parent.id);

		// the last gate first, so that each closed is the one that refuses
		const closings: ReadonlyArray<[reason: string, close: () => unknown]> = [
			[
				ERROR_CELL_REF_NOT_HELD,
				() => db.query('DELETE FROM fact_holder WHERE actor_id = $1', [maker.actor.id])
			],
			[ERROR_CELL_CREATE_FORBIDDEN, () => (gates.create_open = false)],
			[
				ERROR_CELL_NOT_FOUND,
				() => db.query('UPDATE cell SET deleted_at = now() WHERE id = $1', [parent.id])
			],
			[
				ERROR_CELL_NOT_FOUND,
				() =>
					db.query(`UPDATE cell SET visibility = 'private', created_by = $2 WHERE id = $1`, [
						middle.id,
						other.actor.id
					])
			],
			['data_closed', () => (gates.data_valid = false)]
		];
		for (const [reason, close] of closings) {
			await close();
			const before = [await cells(), await audits()];
			refused(await create({ ...input, nonce: UNUSED_NONCE }), reason);
			assert.deepStrictEqual(repeated(await create({ ...input, nonce: NONCE })), cell, reason);
			assert.deepStrictEqual([await cells(), await audits()], before, `${reason}: nothing written`);
		}
	});

	test('a create at a path is answered to an admin who no longer is one', async () => {
		const { app, create } = await setup();
		const admin = await app.create_account({ username: 'nonce_admin', roles: [ROLE_ADMIN] });
		const input: CellCreateInput = { data: {}, path: 'nonce/admin' as CellPath };
		const cell = made(await create({ ...input, nonce: NONCE }, admin));
		// its own path is taken by now, and no reason to refuse it
		assert.deepStrictEqual(repeated(await create({ ...input, nonce: NONCE }, admin)), cell);
		await get_db().query('UPDATE role_grant SET revoked_at = now() WHERE actor_id = $1', [
			admin.actor.id
		]);
		refused(await create({ ...input, nonce: UNUSED_NONCE }, admin), ERROR_CELL_PATH_ADMIN_ONLY);
		assert.strictEqual(repeated(await create({ ...input, nonce: NONCE }, admin)).id, cell.id);
	});

	test('a clone is answered after each gate that let it through closed', async () => {
		const { gates, maker, other, create, clone, cells, audits } = await setup();
		const db = get_db();
		const held = await new PgFactStore({ deps: { db } }).put(new TextEncoder().encode('held'), {
			holder: maker.actor.id
		});
		const source = made(await create({ data: {}, visibility: 'public' }, other));
		const input: CellCloneInput = {
			original_id: source.id,
			with_data_patch: { cover: held }
		};
		const cell = made(await clone({ ...input, nonce: NONCE }));
		const closings: ReadonlyArray<[reason: string, close: () => unknown]> = [
			[
				ERROR_CELL_REF_NOT_HELD,
				() => db.query('DELETE FROM fact_holder WHERE actor_id = $1', [maker.actor.id])
			],
			[ERROR_CELL_CREATE_FORBIDDEN, () => (gates.create_open = false)],
			['data_closed', () => (gates.data_valid = false)],
			[
				ERROR_CELL_NOT_FOUND,
				() => db.query(`UPDATE cell SET visibility = 'private' WHERE id = $1`, [source.id])
			]
		];
		for (const [reason, close] of closings) {
			await close();
			const before = [await cells(), await audits()];
			refused(await clone({ ...input, nonce: UNUSED_NONCE }), reason);
			assert.deepStrictEqual(repeated(await clone({ ...input, nonce: NONCE })), cell, reason);
			assert.deepStrictEqual([await cells(), await audits()], before, `${reason}: nothing written`);
		}
	});

	test("a cell handed to another owner is answered at its maker's level now, or is spent", async () => {
		const { other, create, clone } = await setup();
		const db = get_db();
		const source = made(await create({ data: {}, visibility: 'public' }, other));
		const verbs: ReadonlyArray<[verb: string, send: () => Promise<Answer>]> = [
			['cell_create', () => create({ data: {}, nonce: NONCE })],
			['cell_clone', () => clone({ original_id: source.id, nonce: NONCE })]
		];
		for (const [verb, send] of verbs) {
			const cell = made(await send());
			const hand_over = (id: Uuid, visibility: string) =>
				db.query(
					'UPDATE cell SET created_by = $2, updated_by = $2, visibility = $3 WHERE id = $1',
					[id, other.actor.id, visibility]
				);
			await hand_over(cell.id, 'public');
			assert.deepStrictEqual(
				repeated(await send()),
				{
					...cell,
					created_by: other.actor.id,
					visibility: 'public',
					// a viewer isn't told who edited it or how often it is shared
					updated_by: null,
					grant_count: null
				},
				verb
			);
			await hand_over(cell.id, 'private');
			const spent = await send();
			refused(spent, ERROR_CELL_NONCE_SPENT);
			assert.strictEqual(spent.status, 409, verb);
		}
	});
});
