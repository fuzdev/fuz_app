/**
 * `cell.revision` and the content writes: which writes move the revision, with
 * `updated_at` and `updated_by`, what a create is born with, and the edit gate a
 * content write runs.
 *
 * Every content write moves `revision` — `cell_update` with `data` or
 * `path`, a field set or remove on the cell, an item insert, move or remove
 * under it — and nothing else does (visibility, grant and soft delete writes
 * leave it; a create and a clone are born at `0`). `updated_at` and `updated_by`
 * move exactly when it does. A gated create keeps the
 * visibility asked for; an edit doesn't ask the authorizer. A content write
 * gates on the caller's level before the cell's row lock and reads it again
 * under the lock, so a grant gone refuses either way; the read under the lock
 * needs a write waiting on a held row, which `lock_pins.cross.test.ts` pins.
 * Twin of the Rust `fuz_cell_actions` revision tests.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';
import type { Infer } from '@fuzdev/fuz_schema/schema.ts';
import { fractional_indices_between } from '@fuzdev/fuz_util/fractional_index.ts';

import {
	cell_clone_action_spec,
	cell_create_action_spec,
	cell_delete_action_spec,
	cell_update_action_spec,
	ERROR_CELL_NOT_FOUND
} from '#lib/auth/cell_action_specs.ts';
import { type CellJson, type CellPath } from '#lib/auth/cell_json_schema.ts';
import {
	cell_grant_create_action_spec,
	cell_grant_revoke_action_spec
} from '#lib/auth/cell_grant_action_specs.ts';
import {
	cell_field_remove_action_spec,
	cell_field_set_action_spec,
	type CellFieldName
} from '#lib/auth/cell_field_action_specs.ts';
import {
	cell_item_remove_action_spec,
	cell_item_insert_action_spec,
	cell_item_move_action_spec,
	type CellItemPosition
} from '#lib/auth/cell_item_action_specs.ts';
import type {
	CellCreateAuthorize,
	CellCreateAuthorizeInput
} from '#lib/auth/cell_create_authorize.ts';
import { lock_editable_cell } from '#lib/auth/cell_action_helpers.ts';
import { build_request_context } from '#lib/auth/request_context.ts';
import { query_actor_by_id } from '#lib/auth/account_queries.ts';
import type { ActionContext } from '#lib/actions/action_types.ts';
import type { RequestResponseActionSpec } from '#lib/actions/action_spec.ts';
import { to_thrown_jsonrpc_error } from '#lib/http/jsonrpc_errors.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';
import type { TestApp, TestAccount } from '#lib/testing/test_app.ts';
import { create_cell_test_app, call } from './cell_test_helpers.ts';
import { describe_db } from '../cell_db_fixture.ts';

/** The contribution kind the double allows; any other contribution is refused. */
const POST = 'post';

/**
 * A pure create-authorizer double recording what it is asked: roots open,
 * `post` allowed, any other contribution refused.
 */
const create_authorizer = (): {
	authorizer: CellCreateAuthorize;
	asked: Array<CellCreateAuthorizeInput>;
} => {
	const asked: Array<CellCreateAuthorizeInput> = [];
	const authorizer: CellCreateAuthorize = {
		authorize: (_auth, input) => {
			asked.push(input);
			return { allow: input.root_id === null || input.kind === POST };
		}
	};
	return { authorizer, asked };
};

describe_db('cell revision', (get_db) => {
	const setup = async () => {
		const { authorizer, asked } = create_authorizer();
		const app = await create_cell_test_app(get_db, { authorize_create: authorizer });
		const root_owner = await app.create_account({ username: 'rev_root_owner' });
		const author = await app.create_account({ username: 'rev_author' });
		const root = await create(app, root_owner, { kind: 'forum', visibility: 'public' });
		return { app, root_owner, author, root, asked };
	};

	const create = async (
		app: TestApp,
		who: TestAccount | null,
		params: { kind: string; visibility?: 'public' | 'private'; parent_id?: Uuid }
	): Promise<CellJson> => {
		const res = await call(
			app,
			cell_create_action_spec,
			{ data: {}, ...params },
			who ? who.create_session_headers() : app.create_session_headers()
		);
		assert.ok(res.ok, JSON.stringify(res));
		return res.result.cell;
	};

	/** Read a cell through the database, past every gate (a soft-deleted one too). */
	const row = async (id: Uuid) => {
		const r = await get_db().query_one<{
			revision: number;
			visibility: string;
		}>('SELECT revision, visibility FROM cell WHERE id = $1', [id]);
		assert.ok(r, 'the row');
		return r;
	};

	const update = async (
		app: TestApp,
		who: TestAccount | null,
		cell_id: Uuid,
		patch: { data?: { label: string }; visibility?: 'public' | 'private'; path?: CellPath }
	): Promise<CellJson> => {
		const res = await call(
			app,
			cell_update_action_spec,
			{ cell_id, ...patch },
			who ? who.create_session_headers() : app.create_session_headers()
		);
		assert.ok(res.ok, JSON.stringify(res));
		return res.result.cell;
	};

	describe('what moves the revision', () => {
		test('content writes move it, one each, on the cell they change', async () => {
			const { app } = await setup();
			const cell = await create(app, null, { kind: 'note' });
			const target = await create(app, null, { kind: 'note' });
			assert.strictEqual(cell.revision, 0, 'born at 0');

			assert.strictEqual((await update(app, null, cell.id, { data: { label: 'a' } })).revision, 1);
			assert.strictEqual(
				(await update(app, null, cell.id, { path: '/revision_path' as CellPath })).revision,
				2,
				'a path write'
			);
			const name = 'tag' as CellFieldName;
			const set = await call(
				app,
				cell_field_set_action_spec,
				{ source_id: cell.id, name, target_id: target.id },
				app.create_session_headers()
			);
			assert.ok(set.ok, JSON.stringify(set));
			assert.strictEqual((await row(cell.id)).revision, 3, 'a field set');
			assert.strictEqual((await row(target.id)).revision, 0, 'the target is not written');
			const unset = await call(
				app,
				cell_field_remove_action_spec,
				{ source_id: cell.id, name },
				app.create_session_headers()
			);
			assert.ok(unset.ok && unset.result.removed, JSON.stringify(unset));
			assert.strictEqual((await row(cell.id)).revision, 4, 'a field remove');
			const noop = await call(
				app,
				cell_field_remove_action_spec,
				{ source_id: cell.id, name },
				app.create_session_headers()
			);
			assert.ok(noop.ok && !noop.result.removed, JSON.stringify(noop));
			assert.strictEqual((await row(cell.id)).revision, 4, 'a delete that removes nothing');

			const [p1, p2] = fractional_indices_between(null, null, 2) as [
				CellItemPosition,
				CellItemPosition
			];
			const inserted = await call(
				app,
				cell_item_insert_action_spec,
				{ list_id: cell.id, item_id: target.id, position: p1 },
				app.create_session_headers()
			);
			assert.ok(inserted.ok, JSON.stringify(inserted));
			assert.strictEqual((await row(cell.id)).revision, 5, 'an item insert');
			assert.strictEqual((await row(target.id)).revision, 0, 'the child is not written');
			const moved = await call(
				app,
				cell_item_move_action_spec,
				{ list_id: cell.id, position: p1, new_position: p2 },
				app.create_session_headers()
			);
			assert.ok(moved.ok, JSON.stringify(moved));
			assert.strictEqual((await row(cell.id)).revision, 6, 'an item move');
			const removed = await call(
				app,
				cell_item_remove_action_spec,
				{ list_id: cell.id, position: p2 },
				app.create_session_headers()
			);
			assert.ok(removed.ok && removed.result.removed, JSON.stringify(removed));
			assert.strictEqual((await row(cell.id)).revision, 7, 'an item remove');
		});

		test('control writes leave it', async () => {
			const { app, author, root } = await setup();
			const post = await create(app, author, { kind: POST, parent_id: root.id });
			const friend = await app.create_account({ username: 'rev_friend' });

			await update(app, author, post.id, { visibility: 'public' });
			assert.strictEqual((await row(post.id)).revision, 0, 'a visibility write');
			const granted = await call(
				app,
				cell_grant_create_action_spec,
				{
					cell_id: post.id,
					level: 'viewer',
					principal: { kind: 'actor', actor_id: friend.actor.id }
				},
				author.create_session_headers()
			);
			assert.ok(granted.ok, JSON.stringify(granted));
			assert.strictEqual((await row(post.id)).revision, 0, 'a grant write');
			const deleted = await call(
				app,
				cell_delete_action_spec,
				{ cell_id: post.id },
				author.create_session_headers()
			);
			assert.ok(deleted.ok, JSON.stringify(deleted));
			assert.strictEqual((await row(post.id)).revision, 0, 'a soft delete');
		});

		test('a clone is born at 0', async () => {
			const { app } = await setup();
			const cell = await create(app, null, { kind: 'note' });
			await update(app, null, cell.id, { data: { label: 'a' } });
			const cloned = await call(
				app,
				cell_clone_action_spec,
				{ original_id: cell.id },
				app.create_session_headers()
			);
			assert.ok(cloned.ok, JSON.stringify(cloned));
			assert.strictEqual(cloned.result.cell.revision, 0);
		});

		test('updated_at and updated_by move with it, and only with it', async () => {
			const { app, author: owner } = await setup();
			const editor = await app.create_account({ username: 'rev_clock_editor' });
			const cell = await create(app, owner, { kind: 'note' });
			const target = await create(app, owner, { kind: 'note', visibility: 'public' });
			type Writer = Pick<TestAccount, 'actor' | 'create_session_headers'>;
			// the keeper, for the admin-only `path`
			const admin: Writer = {
				actor: app.backend.actor,
				create_session_headers: app.create_session_headers
			};
			const run = async <TSpec extends RequestResponseActionSpec>(
				who: Writer,
				spec: TSpec,
				params: Infer<TSpec['input']>
			) => {
				const res = await call(app, spec, params, who.create_session_headers());
				assert.ok(res.ok, `${spec.method}: ${JSON.stringify(res)}`);
				return res.result;
			};
			const { grant } = await run(owner, cell_grant_create_action_spec, {
				cell_id: cell.id,
				level: 'editor',
				principal: { kind: 'actor', actor_id: editor.actor.id }
			});

			// before each write the stamps are an old edit's, by an actor that is none of the callers
			const last_writer = '0b000000-0000-4000-8000-00000000000b' as Uuid;
			const reset = () =>
				get_db().query(
					`UPDATE cell SET updated_at = '2001-01-01T00:00:00Z', updated_by = $2 WHERE id = $1`,
					[cell.id, last_writer]
				);
			const clock = async () =>
				(await get_db().query_one<{ revision: number; moved: boolean; updated_by: Uuid | null }>(
					`SELECT revision, updated_at >= created_at AS moved, updated_by FROM cell WHERE id = $1`,
					[cell.id]
				))!;

			const cell_id = cell.id;
			const field = { source_id: cell_id, name: 'tag' as CellFieldName };
			const [p1, p2] = fractional_indices_between(null, null, 2) as [
				CellItemPosition,
				CellItemPosition
			];
			const path = '/rev_clock' as CellPath;
			const data = { label: 'a' };
			const writes: Array<[what: string, who: Writer, moves: boolean, () => Promise<unknown>]> = [
				['data', editor, true, () => run(editor, cell_update_action_spec, { cell_id, data })],
				[
					'the same data',
					editor,
					true,
					() => run(editor, cell_update_action_spec, { cell_id, data })
				],
				['a path', admin, true, () => run(admin, cell_update_action_spec, { cell_id, path })],
				[
					'the same path',
					admin,
					true,
					() => run(admin, cell_update_action_spec, { cell_id, path })
				],
				[
					'a path cleared',
					admin,
					true,
					() => run(admin, cell_update_action_spec, { cell_id, path: null })
				],
				[
					'data with a visibility',
					owner,
					true,
					() => run(owner, cell_update_action_spec, { cell_id, data, visibility: 'public' })
				],
				[
					'a field set',
					editor,
					true,
					() => run(editor, cell_field_set_action_spec, { ...field, target_id: target.id })
				],
				[
					'the same field target',
					editor,
					true,
					() => run(editor, cell_field_set_action_spec, { ...field, target_id: target.id })
				],
				['a field removed', editor, true, () => run(editor, cell_field_remove_action_spec, field)],
				[
					'a field that is not there removed',
					editor,
					false,
					() => run(editor, cell_field_remove_action_spec, field)
				],
				[
					'an item inserted',
					editor,
					true,
					() =>
						run(editor, cell_item_insert_action_spec, {
							list_id: cell_id,
							item_id: target.id,
							position: p1
						})
				],
				[
					'an item moved',
					editor,
					true,
					() =>
						run(editor, cell_item_move_action_spec, {
							list_id: cell_id,
							position: p1,
							new_position: p2
						})
				],
				[
					'an item moved to its own position',
					editor,
					true,
					() =>
						run(editor, cell_item_move_action_spec, {
							list_id: cell_id,
							position: p2,
							new_position: p2
						})
				],
				[
					'an item removed',
					editor,
					true,
					() => run(editor, cell_item_remove_action_spec, { list_id: cell_id, position: p2 })
				],
				[
					'an item that is not there removed',
					editor,
					false,
					() => run(editor, cell_item_remove_action_spec, { list_id: cell_id, position: p2 })
				],
				['an empty patch', editor, false, () => run(editor, cell_update_action_spec, { cell_id })],
				[
					'the same visibility',
					editor,
					false,
					() => run(editor, cell_update_action_spec, { cell_id, visibility: 'public' })
				],
				[
					'a visibility change',
					owner,
					false,
					() => run(owner, cell_update_action_spec, { cell_id, visibility: 'private' })
				],
				[
					'a grant',
					owner,
					false,
					() =>
						run(owner, cell_grant_create_action_spec, {
							cell_id,
							level: 'viewer',
							principal: { kind: 'actor', actor_id: admin.actor.id }
						})
				],
				[
					'a grant revoked',
					owner,
					false,
					() => run(owner, cell_grant_revoke_action_spec, { grant_id: grant.id })
				],
				['a delete', owner, false, () => run(owner, cell_delete_action_spec, { cell_id })]
			];
			let revision = 0;
			for (const [what, who, moves, write] of writes) {
				await reset();
				await write();
				if (moves) revision++;
				assert.deepEqual(
					await clock(),
					{ revision, moved: moves, updated_by: moves ? who.actor.id : last_writer },
					what
				);
			}
		});
	});

	describe('creates', () => {
		test('a gated create keeps the visibility asked for, born at revision 0', async () => {
			const { app, author, root, asked } = await setup();
			for (const visibility of ['public', 'private'] as const) {
				const post = await create(app, author, { kind: POST, visibility, parent_id: root.id });
				assert.strictEqual(post.visibility, visibility, `born ${visibility}`);
				assert.strictEqual(post.revision, 0);
				assert.strictEqual(asked.at(-1)?.parent_id, root.id, 'the authorizer was asked');
			}
		});
	});

	describe('edits', () => {
		test('a contribution is edited directly by its author, asking no authorizer', async () => {
			const { app, author, root, asked } = await setup();
			const post = await create(app, author, { kind: POST, parent_id: root.id });
			const before = asked.length;
			const edited = await update(app, author, post.id, { data: { label: 'draft 2' } });
			assert.strictEqual(edited.revision, 1);
			assert.strictEqual(asked.length, before, 'an edit asks no authorizer');
		});
	});

	describe('the edit gate', () => {
		test('a content write refuses an editor whose grant is gone', async () => {
			const { app, author, root } = await setup();
			const post = await create(app, author, {
				kind: POST,
				visibility: 'private',
				parent_id: root.id
			});
			const editor = await app.create_account({ username: 'rev_toctou_editor' });
			const granted = await call(
				app,
				cell_grant_create_action_spec,
				{
					cell_id: post.id,
					level: 'editor',
					principal: { kind: 'actor', actor_id: editor.actor.id }
				},
				author.create_session_headers()
			);
			assert.ok(granted.ok, JSON.stringify(granted));
			const editor_auth = await build_request_context(
				{ db: get_db() },
				{ id: editor.account.id, username: editor.account.username },
				(await query_actor_by_id({ db: get_db() }, editor.actor.id))!
			);
			const lock = () =>
				get_db().transaction((db) =>
					lock_editable_cell({ db } as unknown as ActionContext, editor_auth, post.id, undefined)
				);
			const before = await lock();
			assert.strictEqual(before.access, 'edit', 'the editor edits it');
			// the grant goes between two writes
			await get_db().query('DELETE FROM cell_grant WHERE id = $1', [granted.result.grant.id]);
			try {
				await lock();
				assert.fail('the locked re-check refuses');
			} catch (err) {
				assert.strictEqual(
					(to_thrown_jsonrpc_error(err)?.data as { reason?: string } | undefined)?.reason,
					ERROR_CELL_NOT_FOUND,
					"the edit gate's 404 mask"
				);
			}
		});
	});
});
