/**
 * `cell.revision` and the direct content writes: which writes move the
 * revision, what a create is born with, and the writes that stay direct on a
 * reviewed contribution.
 *
 * Every applied content write moves `revision` — `cell_update` with `data` or
 * `path`, a field set or delete on the cell, an item insert, move or delete
 * under it — and nothing else does (visibility, review, grant, policy and
 * soft delete writes leave it; a create and a clone are born at `0`). A
 * gated create keeps the visibility asked for, and a review keeps it. Edits
 * of a pending or rejected contribution are direct, its marker unchanged.
 * An `editor` grant reads and edits a pending contribution; a `viewer` grant
 * reads it not. Staged edits of an admitted contribution are
 * `cell_proposal_actions.db.test.ts`'s. Twin of the Rust `fuz_cell_actions`
 * revision tests.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';
import { fractional_indices_between } from '@fuzdev/fuz_util/fractional_index.ts';

import {
	cell_clone_action_spec,
	cell_create_action_spec,
	cell_delete_action_spec,
	cell_get_action_spec,
	cell_review_action_spec,
	cell_policy_set_action_spec,
	cell_update_action_spec,
	type CellJson,
	type CellPath
} from '#lib/auth/cell_action_specs.ts';
import { cell_grant_create_action_spec } from '#lib/auth/cell_grant_action_specs.ts';
import {
	cell_field_delete_action_spec,
	cell_field_set_action_spec,
	type CellFieldName
} from '#lib/auth/cell_field_action_specs.ts';
import {
	cell_item_delete_action_spec,
	cell_item_insert_action_spec,
	cell_item_move_action_spec,
	type CellItemPosition
} from '#lib/auth/cell_item_action_specs.ts';
import type {
	CellContributionAuthorize,
	CellContributionAuthorizeInput
} from '#lib/auth/cell_contribution_authorize.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';
import type { TestApp, TestAccount } from '#lib/testing/test_app.ts';
import { create_cell_test_app, call } from './cell_test_helpers.ts';
import { describe_db } from '../cell_db_fixture.ts';

/** The kinds the double rules on — each contribution kind's verdict on create and on edit. */
const GATED = 'post'; // reviewed on create and on edit
const OPEN = 'comment'; // admitted on create and on edit

/**
 * A pure contribution-authorizer double recording what it is asked: roots
 * open, `post` gated, `comment` open, any other contribution refused.
 */
const create_authorizer = (): {
	authorizer: CellContributionAuthorize;
	asked: Array<CellContributionAuthorizeInput>;
} => {
	const asked: Array<CellContributionAuthorizeInput> = [];
	const authorizer: CellContributionAuthorize = {
		authorize: (_auth, input) => {
			asked.push(input);
			if (input.root_id === null) return { allow: true, review_required: false };
			if (input.kind === GATED) return { allow: true, review_required: true };
			if (input.kind === OPEN) return { allow: true, review_required: false };
			return { allow: false };
		},
		validate_policy: () => undefined
	};
	return { authorizer, asked };
};

describe_db('cell revision and review', (get_db) => {
	const setup = async () => {
		const { authorizer, asked } = create_authorizer();
		const app = await create_cell_test_app(get_db, { authorize_contribution: authorizer });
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
			review_state: string | null;
			visibility: string;
		}>('SELECT revision, review_state, visibility FROM cell WHERE id = $1', [id]);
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

	const admit = async (app: TestApp, who: TestAccount, cell_id: Uuid) => {
		const { revision } = await row(cell_id);
		const res = await call(
			app,
			cell_review_action_spec,
			{ cell_id, verdict: 'admit', expected_revision: revision },
			who.create_session_headers()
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
				cell_field_delete_action_spec,
				{ source_id: cell.id, name },
				app.create_session_headers()
			);
			assert.ok(unset.ok && unset.result.deleted, JSON.stringify(unset));
			assert.strictEqual((await row(cell.id)).revision, 4, 'a field delete');
			const noop = await call(
				app,
				cell_field_delete_action_spec,
				{ source_id: cell.id, name },
				app.create_session_headers()
			);
			assert.ok(noop.ok && !noop.result.deleted, JSON.stringify(noop));
			assert.strictEqual((await row(cell.id)).revision, 4, 'a delete that removes nothing');

			const [p1, p2] = fractional_indices_between(null, null, 2) as [
				CellItemPosition,
				CellItemPosition
			];
			const inserted = await call(
				app,
				cell_item_insert_action_spec,
				{ parent_id: cell.id, child_id: target.id, position: p1 },
				app.create_session_headers()
			);
			assert.ok(inserted.ok, JSON.stringify(inserted));
			assert.strictEqual((await row(cell.id)).revision, 5, 'an item insert');
			assert.strictEqual((await row(target.id)).revision, 0, 'the child is not written');
			const moved = await call(
				app,
				cell_item_move_action_spec,
				{ parent_id: cell.id, position: p1, new_position: p2 },
				app.create_session_headers()
			);
			assert.ok(moved.ok, JSON.stringify(moved));
			assert.strictEqual((await row(cell.id)).revision, 6, 'an item move');
			const removed = await call(
				app,
				cell_item_delete_action_spec,
				{ parent_id: cell.id, position: p2 },
				app.create_session_headers()
			);
			assert.ok(removed.ok && removed.result.deleted, JSON.stringify(removed));
			assert.strictEqual((await row(cell.id)).revision, 7, 'an item delete');
		});

		test('control writes leave it', async () => {
			const { app, root_owner, author, root } = await setup();
			const post = await create(app, author, { kind: GATED, parent_id: root.id });
			const friend = await app.create_account({ username: 'rev_friend' });

			await update(app, author, post.id, { visibility: 'public' });
			assert.strictEqual((await row(post.id)).revision, 0, 'a visibility write');
			await admit(app, root_owner, post.id);
			assert.strictEqual((await row(post.id)).revision, 0, 'a review write');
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
			const policy = await call(
				app,
				cell_policy_set_action_spec,
				{ cell_id: root.id, policy: { any: true } },
				root_owner.create_session_headers()
			);
			assert.ok(policy.ok, JSON.stringify(policy));
			assert.strictEqual((await row(root.id)).revision, 0, 'a policy write');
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
				{ source_id: cell.id },
				app.create_session_headers()
			);
			assert.ok(cloned.ok, JSON.stringify(cloned));
			assert.strictEqual(cloned.result.cell.revision, 0);
		});
	});

	describe('creates', () => {
		test('a gated create keeps the visibility asked for, and the admission keeps it', async () => {
			const { app, root_owner, author, root } = await setup();
			for (const visibility of ['public', 'private'] as const) {
				const post = await create(app, author, { kind: GATED, visibility, parent_id: root.id });
				assert.strictEqual(post.review_state, 'pending');
				assert.strictEqual(post.visibility, visibility, `born ${visibility}`);
				await admit(app, root_owner, post.id);
				const admitted = await row(post.id);
				assert.strictEqual(admitted.review_state, 'admitted');
				assert.strictEqual(admitted.visibility, visibility, `admitted ${visibility}`);
			}
		});

		test('an ungated contribution is born admitted at revision 0', async () => {
			const { app, author, root, asked } = await setup();
			const comment = await create(app, author, { kind: OPEN, parent_id: root.id });
			assert.strictEqual(comment.review_state, 'admitted');
			assert.strictEqual(comment.revision, 0);
			assert.strictEqual(asked.at(-1)?.op, 'create');
		});
	});

	describe('direct writes on a reviewed contribution', () => {
		test('a pending contribution is edited directly by its author, the marker unchanged', async () => {
			const { app, author, root, asked } = await setup();
			const post = await create(app, author, { kind: GATED, parent_id: root.id });
			const before = asked.length;
			const res = await call(
				app,
				cell_update_action_spec,
				{ cell_id: post.id, data: { label: 'draft 2' } },
				author.create_session_headers()
			);
			assert.ok(res.ok, JSON.stringify(res));
			assert.strictEqual(res.result.proposal, undefined, 'not staged');
			assert.strictEqual(res.result.cell.review_state, 'pending');
			assert.strictEqual(res.result.cell.revision, 1);
			assert.strictEqual(asked.length, before, 'only an admitted cell asks');
		});

		test('a rejected contribution stays rejected on edit', async () => {
			const { app, root_owner, author, root } = await setup();
			const post = await create(app, author, { kind: GATED, parent_id: root.id });
			const rejected = await call(
				app,
				cell_review_action_spec,
				{ cell_id: post.id, verdict: 'reject', expected_revision: 0 },
				root_owner.create_session_headers()
			);
			assert.ok(rejected.ok, JSON.stringify(rejected));
			const edited = await update(app, author, post.id, { data: { label: 'resubmitted?' } });
			assert.strictEqual(edited.review_state, 'rejected');
			assert.strictEqual(edited.revision, 1);
		});

		test('an editor grant reads and edits a pending contribution, a viewer grant reads it not', async () => {
			const { app, author, root } = await setup();
			// an ungated contribution takes grants; the marker is then set to
			// pending by hand — no verb grants on a pending cell
			const comment = await create(app, author, {
				kind: OPEN,
				visibility: 'private',
				parent_id: root.id
			});
			const editor = await app.create_account({ username: 'rev_editor' });
			const viewer = await app.create_account({ username: 'rev_viewer' });
			for (const [who, level] of [
				[editor, 'editor'],
				[viewer, 'viewer']
			] as const) {
				const granted = await call(
					app,
					cell_grant_create_action_spec,
					{ cell_id: comment.id, level, principal: { kind: 'actor', actor_id: who.actor.id } },
					author.create_session_headers()
				);
				assert.ok(granted.ok, JSON.stringify(granted));
			}
			await get_db().query(`UPDATE cell SET review_state = 'pending' WHERE id = $1`, [comment.id]);

			const editor_read = await call(
				app,
				cell_get_action_spec,
				{ id: comment.id },
				editor.create_session_headers()
			);
			assert.ok(editor_read.ok, 'the editor reads it');
			assert.isTrue(editor_read.result.can_edit);
			const editor_edit = await update(app, editor, comment.id, {
				data: { label: 'by the editor' }
			});
			assert.strictEqual(editor_edit.review_state, 'pending');
			assert.strictEqual(editor_edit.revision, 1);

			const viewer_read = await call(
				app,
				cell_get_action_spec,
				{ id: comment.id },
				viewer.create_session_headers()
			);
			assert.ok(!viewer_read.ok, 'the viewer reads it not');
			assert.strictEqual(viewer_read.status, 404);
		});
	});
});
