/**
 * `cell_review` verdicts carry their from-state and the revision decided, and
 * each one is recorded.
 *
 * `admit` moves only a pending contribution, so a root owner a private
 * contribution was shared with can't admit it when it was never pending;
 * `reject` moves a pending or admitted one (the takedown). Any other verdict
 * — admitting an admitted, rejected, or unmarked contribution, rejecting a
 * rejected or unmarked one — answers 400 `cell_not_pending` and leaves the
 * cell as it was. A verdict binds to `expected_revision`: an allowed one on a
 * cell whose `revision` moved answers 409 `cell_review_stale`, the from-state
 * refusal first. Neither verdict touches `visibility`. Each accepted verdict
 * writes a `cell_review_decision` row with its reason (trimmed, empty none),
 * and the cell's marker is the outcome its decisions add up to.
 * No contribution authorizer is mounted in-process, so contributions are born
 * unreviewed and each case writes its marker directly. Twin of the Rust
 * `cell_review_transitions_carry_their_from_state` (`fuz_cell_actions`).
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import {
	cell_create_action_spec,
	cell_get_action_spec,
	cell_review_action_spec,
	cell_update_action_spec,
	ERROR_CELL_REVIEW_STALE,
	ERROR_CELL_NOT_PENDING
} from '#lib/auth/cell_action_specs.ts';
import type { CellReviewVerdict } from '#lib/auth/cell_proposal_schema.ts';
import { cell_grant_create_action_spec } from '#lib/auth/cell_grant_action_specs.ts';
import { query_cell_set_review_state } from '#lib/db/cell_queries.ts';
import { query_cell_review_decisions_for_target } from '#lib/db/cell_review_decision_queries.ts';
import { JSONRPC_ERROR_CODES } from '#lib/http/jsonrpc_errors.ts';
import { query_audit_log_list } from '#lib/auth/audit_log_queries.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';
import type { TestApp, TestAccount } from '#lib/testing/test_app.ts';
import { create_cell_test_app, create_cell, call } from './cell_test_helpers.ts';
import { error_reason } from './rpc_test_helpers.ts';
import { describe_db } from '../cell_db_fixture.ts';

describe_db('cell_review from-state and record', (get_db) => {
	const setup = async () => {
		const app = await create_cell_test_app(get_db);
		const root_owner = await app.create_account({ username: 'mod_root_owner' });
		const author = await app.create_account({ username: 'mod_author' });
		const root = await create_cell(app, {
			kind: 'forum',
			data: {},
			visibility: 'public',
			headers: root_owner.create_session_headers()
		});
		return { app, root_owner, author, root };
	};

	/**
	 * A contribution under `root` by `author`, with its marker written directly.
	 */
	const contribution = async (
		app: TestApp,
		author: TestAccount,
		root: Uuid,
		visibility: 'public' | 'private',
		review_state: string | null
	): Promise<Uuid> => {
		const res = await call(
			app,
			cell_create_action_spec,
			{ kind: 'post', data: {}, parent_id: root, visibility },
			author.create_session_headers()
		);
		assert.ok(res.ok, JSON.stringify(res));
		await get_db().query(`UPDATE cell SET review_state = $2 WHERE id = $1`, [
			res.result.cell.id,
			review_state
		]);
		return res.result.cell.id;
	};

	const review = (
		app: TestApp,
		who: TestAccount,
		cell_id: Uuid,
		verdict: CellReviewVerdict,
		expected_revision = 0,
		reason?: string
	) =>
		call(
			app,
			cell_review_action_spec,
			{ cell_id, verdict, expected_revision, ...(reason !== undefined && { reason }) },
			who.create_session_headers()
		);

	const read = async (app: TestApp, who: TestAccount, id: Uuid) => {
		const res = await call(app, cell_get_action_spec, { id }, who.create_session_headers());
		assert.ok(res.ok, JSON.stringify(res));
		return res.result.cell;
	};

	const edit = async (app: TestApp, who: TestAccount, cell_id: Uuid, data: { label: string }) => {
		const res = await call(
			app,
			cell_update_action_spec,
			{ cell_id, data },
			who.create_session_headers()
		);
		assert.ok(res.ok, JSON.stringify(res));
		return res.result.cell;
	};

	const assert_not_pending = (res: Awaited<ReturnType<typeof review>>, label: string) => {
		assert.ok(!res.ok, `${label}: decided`);
		assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.invalid_params, label);
		assert.strictEqual(error_reason(res), ERROR_CELL_NOT_PENDING, label);
	};

	const assert_stale = (res: Awaited<ReturnType<typeof review>>, label: string) => {
		assert.ok(!res.ok, `${label}: decided`);
		assert.strictEqual(res.status, 409, label);
		assert.strictEqual(error_reason(res), ERROR_CELL_REVIEW_STALE, label);
	};

	describe('refuses a transition the from-state does not allow', () => {
		test('a private admitted contribution shared with the root owner is not admitted again', async () => {
			const { app, root_owner, author, root } = await setup();
			const shared = await contribution(app, author, root.id, 'private', 'admitted');
			const granted = await call(
				app,
				cell_grant_create_action_spec,
				{
					cell_id: shared,
					level: 'viewer',
					principal: { kind: 'actor', actor_id: root_owner.actor.id }
				},
				author.create_session_headers()
			);
			assert.ok(granted.ok, JSON.stringify(granted));

			assert_not_pending(await review(app, root_owner, shared, 'admit'), 'admit');
			const after = await read(app, author, shared);
			assert.strictEqual(after.visibility, 'private', 'the refusal publishes nothing');
			assert.strictEqual(after.review_state, 'admitted');
		});

		test('an unmarked contribution, either way', async () => {
			const { app, root_owner, author, root } = await setup();
			const unmarked = await contribution(app, author, root.id, 'public', null);
			for (const decision of ['admit', 'reject'] as const) {
				assert_not_pending(await review(app, root_owner, unmarked, decision), decision);
			}
			const after = await read(app, author, unmarked);
			assert.strictEqual(after.review_state, null);
			assert.strictEqual(after.visibility, 'public');
		});

		test('an admitted contribution is not admitted again, but is taken down', async () => {
			const { app, root_owner, author, root } = await setup();
			const pending = await contribution(app, author, root.id, 'private', 'pending');
			const admitted = await review(app, root_owner, pending, 'admit');
			assert.ok(admitted.ok, JSON.stringify(admitted));
			// a non-admin root manager reads no admitted private contribution, so
			// the output carries none — review authority is no read
			assert.strictEqual(admitted.result.cell, undefined, 'not read through the verdict');
			const after_admit = await read(app, author, pending);
			assert.strictEqual(after_admit.review_state, 'admitted');
			assert.strictEqual(after_admit.visibility, 'private', 'admission keeps visibility');
			assert_not_pending(await review(app, root_owner, pending, 'admit'), 'admit twice');
			const taken_down = await review(app, root_owner, pending, 'reject');
			assert.ok(taken_down.ok, JSON.stringify(taken_down));
			// a rejected contribution is the steward's to read again
			assert.ok(taken_down.result.cell, 'the steward reads the rejected cell');
			assert.strictEqual(taken_down.result.cell.review_state, 'rejected');
			assert.strictEqual(taken_down.result.cell.visibility, 'private', 'visibility untouched');
		});

		test('a rejected contribution is final, either way', async () => {
			const { app, root_owner, author, root } = await setup();
			const pending = await contribution(app, author, root.id, 'public', 'pending');
			const rejected = await review(app, root_owner, pending, 'reject');
			assert.ok(rejected.ok, JSON.stringify(rejected));
			for (const decision of ['admit', 'reject'] as const) {
				assert_not_pending(await review(app, root_owner, pending, decision), decision);
			}
			const after = await read(app, author, pending);
			assert.strictEqual(after.review_state, 'rejected');
			assert.strictEqual(after.visibility, 'public');
		});
	});

	describe('binds to the revision decided', () => {
		test('an admission on a revision the author moved past → 409, then the current one lands', async () => {
			const { app, root_owner, author, root } = await setup();
			const pending = await contribution(app, author, root.id, 'public', 'pending');
			const edited = await edit(app, author, pending, { label: 'after review' });
			assert.strictEqual(edited.revision, 1);
			assert.strictEqual(edited.review_state, 'pending', 'an edit of a pending cell stays pending');

			assert_stale(await review(app, root_owner, pending, 'admit', 0), 'admit stale');
			const unchanged = await read(app, author, pending);
			assert.strictEqual(unchanged.review_state, 'pending', 'the stale admission wrote nothing');

			const admitted = await review(app, root_owner, pending, 'admit', 1);
			assert.ok(admitted.ok, JSON.stringify(admitted));
		});

		test('a rejection on a stale revision → 409, a takedown too', async () => {
			const { app, root_owner, author, root } = await setup();
			const pending = await contribution(app, author, root.id, 'public', 'pending');
			await edit(app, author, pending, { label: 'one' });
			assert_stale(await review(app, root_owner, pending, 'reject', 0), 'reject stale');
			assert.strictEqual((await read(app, author, pending)).review_state, 'pending');

			const admitted = await review(app, root_owner, pending, 'admit', 1);
			assert.ok(admitted.ok, JSON.stringify(admitted));
			// no authorizer mounted: the author's edit of the admitted cell is direct
			const kept = await edit(app, author, pending, { label: 'two' });
			assert.strictEqual(kept.review_state, 'admitted');
			assert.strictEqual(kept.revision, 2);
			assert_stale(await review(app, root_owner, pending, 'reject', 1), 'takedown stale');
			const taken_down = await review(app, root_owner, pending, 'reject', 2);
			assert.ok(taken_down.ok, JSON.stringify(taken_down));
		});

		test('the from-state refusal answers before the stale one', async () => {
			const { app, root_owner, author, root } = await setup();
			const rejected = await contribution(app, author, root.id, 'public', 'rejected');
			await edit(app, author, rejected, { label: 'still rejected' });
			const after = await read(app, author, rejected);
			assert.strictEqual(after.review_state, 'rejected', 'an edit leaves a rejection');
			assert.strictEqual(after.revision, 1);
			assert_not_pending(await review(app, root_owner, rejected, 'admit', 0), 'stale + final');
		});

		test('the audit row records the revision decided', async () => {
			const { app, root_owner, author, root } = await setup();
			const pending = await contribution(app, author, root.id, 'public', 'pending');
			await edit(app, author, pending, { label: 'one' });
			const admitted = await review(app, root_owner, pending, 'admit', 1);
			assert.ok(admitted.ok, JSON.stringify(admitted));
			const rows = await query_audit_log_list({ db: get_db() }, { event_type: 'cell_review' });
			assert.strictEqual(rows.length, 1);
			const decisions = await query_cell_review_decisions_for_target(
				{ db: get_db() },
				pending,
				null,
				1
			);
			assert.strictEqual(decisions.length, 1);
			assert.deepStrictEqual(rows[0]!.metadata, {
				cell_id: pending,
				root_id: root.id,
				verdict: 'admit',
				decision_id: decisions[0]!.id,
				revision: 1,
				review_state: 'admitted'
			});
		});

		test('each verdict is recorded with its reason, trimmed, empty as none', async () => {
			const { app, root_owner, author, root } = await setup();
			const pending = await contribution(app, author, root.id, 'public', 'pending');
			const admitted = await review(app, root_owner, pending, 'admit', 0, '  looks good  ');
			assert.ok(admitted.ok, JSON.stringify(admitted));
			const taken_down = await review(app, root_owner, pending, 'reject', 0, '   ');
			assert.ok(taken_down.ok, JSON.stringify(taken_down));
			const refused = await review(app, root_owner, pending, 'reject', 0, 'again');
			assert_not_pending(refused, 'a refused verdict');
			const decisions = await query_cell_review_decisions_for_target(
				{ db: get_db() },
				pending,
				null,
				0
			);
			assert.deepStrictEqual(
				decisions.map((d) => [
					d.verdict,
					d.reason,
					d.decided_revision,
					d.decided_by,
					d.proposal_id
				]),
				[
					['admit', 'looks good', 0, root_owner.actor.id, null],
					['reject', null, 0, root_owner.actor.id, null]
				],
				'a refused verdict records nothing'
			);
		});

		test('a reason over the bound is refused before anything is written', async () => {
			const { app, root_owner, author, root } = await setup();
			const pending = await contribution(app, author, root.id, 'public', 'pending');
			const refused = await review(app, root_owner, pending, 'admit', 0, 'x'.repeat(2001));
			assert.ok(!refused.ok);
			assert.strictEqual(refused.error.code, JSONRPC_ERROR_CODES.invalid_params);
			assert.strictEqual((await read(app, author, pending)).review_state, 'pending');
		});
	});

	test('query_cell_set_review_state moves only an allowed from-state at the expected revision', async () => {
		const { app, author, root } = await setup();
		const db = get_db();
		for (const marker of ['admitted', 'rejected', null]) {
			const id = await contribution(app, author, root.id, 'private', marker);
			const row = await query_cell_set_review_state({ db }, id, 'admitted', {
				expected_revision: 0
			});
			assert.strictEqual(row, null, String(marker));
			const after = await read(app, author, id);
			assert.strictEqual(after.visibility, 'private', String(marker));
			assert.strictEqual(after.review_state, marker, String(marker));
		}
		for (const marker of ['rejected', null]) {
			const id = await contribution(app, author, root.id, 'private', marker);
			const row = await query_cell_set_review_state({ db }, id, 'rejected', {
				expected_revision: 0
			});
			assert.strictEqual(row, null, `reject ${String(marker)}`);
			assert.strictEqual((await read(app, author, id)).review_state, marker);
		}
		const pending = await contribution(app, author, root.id, 'private', 'pending');
		assert.strictEqual(
			await query_cell_set_review_state({ db }, pending, 'admitted', { expected_revision: 1 }),
			null,
			'a revision the cell is not at'
		);
		const row = await query_cell_set_review_state({ db }, pending, 'admitted', {
			expected_revision: 0
		});
		assert.ok(row);
		assert.strictEqual(row.review_state, 'admitted');
		assert.strictEqual(row.visibility, 'private', 'admission never publishes');
		const taken_down = await query_cell_set_review_state({ db }, pending, 'rejected', {
			expected_revision: 0
		});
		assert.ok(taken_down);
		assert.strictEqual(taken_down.review_state, 'rejected');
		assert.strictEqual(taken_down.visibility, 'private');
	});
});
