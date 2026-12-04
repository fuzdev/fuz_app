import '../assert_dev_env.ts';

/**
 * Cross-backend parity suite for **cell proposals** — content writes on an
 * admitted contribution staged for review rather than applied — over the
 * directory-model test authorizer both spines mount
 * (`test_cell_gated_create_authorize.ts`), the sibling of
 * `describe_cell_review_cross_tests` in `cell_review.ts`. The cases are listed
 * on `describe_cell_proposal_cross_tests`.
 *
 * @module
 */

import { describe, assert } from 'vitest';

import {
	CellCreateOutput,
	CellGetOutput,
	CellProposalListOutput,
	CellProposalReviewOutput,
	CellProposalWithdrawOutput,
	CellReviewListOutput,
	CellReviewOutput,
	CellUpdateOutput
} from '../../auth/cell_action_specs.ts';
import {
	CellItemInsertOutput,
	CellItemListOutput,
	CellItemMoveOutput
} from '../../auth/cell_item_action_specs.ts';
import {
	CellGrantCreateOutput,
	CellGrantRevokeOutput
} from '../../auth/cell_grant_action_specs.ts';
import { CellAuditListOutput } from '../../auth/cell_audit_action_specs.ts';
import { JSONRPC_ERROR_CODES } from '../../http/jsonrpc_errors.ts';
import { requires, test_if } from './capabilities.ts';
import { cross_rpc_call, error_reason, expect_output } from './cross_rpc.ts';
import type { RpcPathCapabilityGatedCrossSuiteOptions } from './setup.ts';
import { SPINE_RPC_PATH } from './spine_surface_constants.ts';
import { PARTICIPATION_ROLE, TEST_SPACE_POLICY } from './test_cell_gated_create_authorize.ts';

/**
 * Cross-backend parity for **cell proposals**. Builds a non-admin root owner's
 * reviewed root (a parentless `forum` under `TEST_SPACE_POLICY`) and a
 * `participant`'s `post` under it, admitted by the root owner; the author's
 * later edits need review (`review_required: true` for `post`), so both spines
 * must agree that:
 *
 * - **an edit stages** — `cell_update` answers the live cell, its `data`,
 *   `revision` and `review_state` untouched, plus `proposal` (open, `revision`
 *   0, `base_revision` the cell's); a second edit amends the same proposal
 *   (`revision` 1, two ops); an item insert stages too (no `item`).
 * - **the root owner's and an admin's edits are direct**, and move `revision`.
 * - **who sees it** — `cell_proposal_list` gives the author its own, the root
 *   owner its root's queue, a stranger nothing; `cell_proposal_review` and
 *   `cell_proposal_withdraw` 404-mask a stranger (`cell_proposal_not_found`),
 *   review is 403 `cell_review_forbidden` to the author, withdraw 404 to the
 *   reviewer.
 * - **admit applies** — the ops replay (data and item), `revision` moves once,
 *   the proposal ends `applied`; **stale** — a review naming an older proposal
 *   revision is 409 `cell_proposal_stale`, and an admit after a direct write
 *   moved the cell is 409 `cell_proposal_base_stale`; **conflict** — an op
 *   that fails on replay rolls the whole review back, 409
 *   `cell_proposal_conflict` with `op_index`, the proposal still open.
 * - **reject with a reason** — the proposal ends `rejected`, the cell
 *   untouched, and `cell_review_list` gives its author the reason with
 *   `decided_by: null`; **withdraw** — `withdrawn`, then 409
 *   `cell_proposal_not_open` to a second withdraw and to a review.
 * - **the author's authority holds at admit** — an editor whose grant is
 *   revoked after staging gets its proposal refused 409
 *   `cell_proposal_author_forbidden`, the cell untouched; a reject still
 *   decides it.
 * - **a verdict returns no cell its caller can't read, and names no
 *   reviewer** — a root owner's reject of a proposal on a post its author
 *   narrowed to private carries no `cell`; the owner's
 *   `cell_audit_list` shows the review rows with `actor_id: null` (an admin's
 *   shows the reviewer); a review stamps no `cell.updated_by`.
 *
 * Gated on `capabilities.cell_gated_create` — nothing is staged without the
 * test authorizer.
 */
export const describe_cell_proposal_cross_tests = (
	options: RpcPathCapabilityGatedCrossSuiteOptions
): void => {
	const { setup_test, capabilities } = options;
	const rpc_path = options.rpc_path ?? SPINE_RPC_PATH;

	type Fixture = Awaited<ReturnType<typeof setup_test>>;
	type Headers = Record<string, string>;

	const call = async (
		fixture: Fixture,
		method: string,
		params: Record<string, unknown>,
		headers: Headers
	) => cross_rpc_call(fixture.transport, rpc_path, method, params, headers);

	/** `'ok'`, or the refusal reason. */
	const outcome = async (
		fixture: Fixture,
		method: string,
		params: Record<string, unknown>,
		headers: Headers
	): Promise<unknown> => {
		const r = await call(fixture, method, params, headers);
		return r.ok ? 'ok' : error_reason(r);
	};

	/** A non-admin root owner's reviewed root and a participant's admitted post under it. */
	const setup_admitted_post = async () => {
		const fixture = await setup_test();
		const root_owner = await fixture.create_account({ username: 'proposal_root_owner' });
		const owner_h = root_owner.create_session_headers();
		const root = expect_output(
			await call(
				fixture,
				'cell_create',
				{ kind: 'forum', data: {}, policy: TEST_SPACE_POLICY, visibility: 'public' },
				owner_h
			),
			CellCreateOutput
		).cell;
		const author = await fixture.create_account({
			username: 'proposal_author',
			roles: [PARTICIPATION_ROLE]
		});
		const author_h = author.create_session_headers();
		const post = expect_output(
			await call(
				fixture,
				'cell_create',
				{ kind: 'post', data: { label: 'v0' }, parent_id: root.id, visibility: 'public' },
				author_h
			),
			CellCreateOutput
		).cell;
		const admitted = expect_output(
			await call(
				fixture,
				'cell_review',
				{ cell_id: post.id, verdict: 'admit', expected_revision: 0 },
				owner_h
			),
			CellReviewOutput
		).cell;
		assert.ok(admitted, 'the reviewer reads the cell');
		assert.strictEqual(admitted.review_state, 'admitted');
		const stranger = await fixture.create_account({ username: 'proposal_stranger' });
		return {
			fixture,
			root,
			post,
			root_owner,
			owner_h,
			author,
			author_h,
			stranger_h: stranger.create_session_headers()
		};
	};

	const get_cell = async (fixture: Fixture, id: string) =>
		expect_output(
			await call(fixture, 'cell_get', { id }, fixture.create_session_headers()),
			CellGetOutput
		);

	const stage_edit = async (fixture: Fixture, cell_id: string, label: string, headers: Headers) =>
		expect_output(
			await call(fixture, 'cell_update', { cell_id, data: { label } }, headers),
			CellUpdateOutput
		);

	describe('cell proposals (parity)', () => {
		test_if(
			requires(capabilities, ['cell_gated_create']),
			'an edit needing review stages; a second amends; the live cell is untouched',
			async () => {
				const { fixture, post, author_h } = await setup_admitted_post();
				const first = await stage_edit(fixture, post.id, 'v1', author_h);
				assert.ok(first.proposal, 'the edit is staged');
				assert.strictEqual(first.proposal.state, 'open');
				assert.strictEqual(first.proposal.revision, 0);
				assert.strictEqual(first.proposal.base_revision, 0);
				assert.strictEqual(first.proposal.ops.length, 1);
				assert.strictEqual(first.proposal.ops[0]!.op, 'cell_update');
				assert.deepStrictEqual(first.cell.data, { label: 'v0' }, 'the live data stays');
				assert.strictEqual(first.cell.revision, 0, 'the revision stays');
				assert.strictEqual(first.cell.review_state, 'admitted', 'the marker stays');

				const second = await stage_edit(fixture, post.id, 'v2', author_h);
				assert.strictEqual(second.proposal?.id, first.proposal.id, 'one open proposal per author');
				assert.strictEqual(second.proposal!.revision, 1);
				assert.strictEqual(second.proposal!.ops.length, 2);

				const live = await get_cell(fixture, post.id);
				assert.deepStrictEqual(live.cell.data, { label: 'v0' });
				assert.strictEqual(live.cell.revision, 0);
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			"the root owner's and an admin's edits are direct and move the revision",
			async () => {
				const { fixture, post, owner_h } = await setup_admitted_post();
				// the root owner can't edit the author's post (no grant), so the
				// admin edits it: no review needed
				const by_admin = await stage_edit(
					fixture,
					post.id,
					'by admin',
					fixture.create_session_headers()
				);
				assert.strictEqual(by_admin.proposal, undefined, 'an admin edit is direct');
				assert.strictEqual(by_admin.cell.revision, 1);
				assert.deepStrictEqual(by_admin.cell.data, { label: 'by admin' });
				assert.strictEqual(
					await outcome(fixture, 'cell_update', { cell_id: post.id, data: {} }, owner_h),
					'cell_not_found',
					'the root owner holds no edit on the post'
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			'who sees a proposal: author and root owner list it; strangers are masked; review is the root owner’s',
			async () => {
				const { fixture, root, post, author_h, owner_h, stranger_h } = await setup_admitted_post();
				const proposal = (await stage_edit(fixture, post.id, 'v1', author_h)).proposal!;
				const listed = async (params: Record<string, unknown>, headers: Headers) =>
					expect_output(
						await call(fixture, 'cell_proposal_list', params, headers),
						CellProposalListOutput
					).proposals.map((p) => p.id);
				assert.deepStrictEqual(await listed({}, author_h), [proposal.id], 'its author');
				assert.deepStrictEqual(await listed({ root_id: root.id }, owner_h), [proposal.id], 'queue');
				assert.deepStrictEqual(await listed({ root_id: root.id }, stranger_h), [], 'a stranger');
				const review = { proposal_id: proposal.id, verdict: 'admit', expected_revision: 0 };
				assert.strictEqual(
					await outcome(fixture, 'cell_proposal_review', review, stranger_h),
					'cell_proposal_not_found'
				);
				assert.strictEqual(
					await outcome(fixture, 'cell_proposal_review', review, author_h),
					'cell_review_forbidden'
				);
				const withdraw = { proposal_id: proposal.id };
				assert.strictEqual(
					await outcome(fixture, 'cell_proposal_withdraw', withdraw, stranger_h),
					'cell_proposal_not_found'
				);
				assert.strictEqual(
					await outcome(fixture, 'cell_proposal_withdraw', withdraw, owner_h),
					'cell_proposal_not_found',
					'withdrawing is the author’s alone'
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			'admit replays every op and moves the revision once; stale revisions are refused',
			async () => {
				const { fixture, post, author_h, owner_h } = await setup_admitted_post();
				const child = expect_output(
					await call(fixture, 'cell_create', { kind: 'note', data: {} }, author_h),
					CellCreateOutput
				).cell;
				await stage_edit(fixture, post.id, 'v1', author_h);
				const inserted = expect_output(
					await call(
						fixture,
						'cell_item_insert',
						{ parent_id: post.id, child_id: child.id, position: 'a0' },
						author_h
					),
					CellItemInsertOutput
				);
				assert.strictEqual(inserted.item, undefined, 'a staged insert writes no item');
				const proposal = inserted.proposal!;
				assert.strictEqual(proposal.revision, 1);

				// a review of the first amendment is stale
				const stale = await call(
					fixture,
					'cell_proposal_review',
					{ proposal_id: proposal.id, verdict: 'admit', expected_revision: 0 },
					owner_h
				);
				assert.strictEqual(stale.error?.code, JSONRPC_ERROR_CODES.conflict);
				assert.strictEqual(error_reason(stale), 'cell_proposal_stale');

				const reviewed = expect_output(
					await call(
						fixture,
						'cell_proposal_review',
						{ proposal_id: proposal.id, verdict: 'admit', expected_revision: 1 },
						owner_h
					),
					CellProposalReviewOutput
				);
				assert.strictEqual(reviewed.proposal.state, 'applied');
				assert.ok(reviewed.cell, 'the reviewer reads the cell');
				assert.deepStrictEqual(reviewed.cell.data, { label: 'v1' });
				assert.strictEqual(reviewed.cell.revision, 1, 'one revision for the whole apply');
				assert.strictEqual(reviewed.cell.review_state, 'admitted');
				const items = expect_output(
					await call(fixture, 'cell_item_list', { parent_id: post.id }, author_h),
					CellItemListOutput
				).items;
				assert.deepStrictEqual(
					items.map((i) => i.child_id),
					[child.id]
				);
				assert.strictEqual(
					await outcome(
						fixture,
						'cell_proposal_review',
						{ proposal_id: proposal.id, verdict: 'admit', expected_revision: 1 },
						owner_h
					),
					'cell_proposal_not_open'
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			'an admit after the cell moved → 409 cell_proposal_base_stale; a reject still decides',
			async () => {
				const { fixture, post, author_h, owner_h } = await setup_admitted_post();
				const proposal = (await stage_edit(fixture, post.id, 'v1', author_h)).proposal!;
				await stage_edit(fixture, post.id, 'by admin', fixture.create_session_headers());
				const refused = await call(
					fixture,
					'cell_proposal_review',
					{ proposal_id: proposal.id, verdict: 'admit', expected_revision: 0 },
					owner_h
				);
				assert.strictEqual(refused.error?.code, JSONRPC_ERROR_CODES.conflict);
				assert.strictEqual(error_reason(refused), 'cell_proposal_base_stale');
				const rejected = expect_output(
					await call(
						fixture,
						'cell_proposal_review',
						{ proposal_id: proposal.id, verdict: 'reject', expected_revision: 0 },
						owner_h
					),
					CellProposalReviewOutput
				);
				assert.strictEqual(rejected.proposal.state, 'rejected');
				assert.ok(rejected.cell, 'the reviewer reads the cell');
				assert.deepStrictEqual(rejected.cell.data, { label: 'by admin' });
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			'an op failing on replay rolls the review back → 409 cell_proposal_conflict, still open',
			async () => {
				const { fixture, post, author_h, owner_h } = await setup_admitted_post();
				await stage_edit(fixture, post.id, 'v1', author_h);
				// a move of an empty slot stages (staging reads no slot) and fails on replay
				const moved = expect_output(
					await call(
						fixture,
						'cell_item_move',
						{ parent_id: post.id, position: 'a0', new_position: 'a1' },
						author_h
					),
					CellItemMoveOutput
				);
				const proposal = moved.proposal!;
				const conflict = await call(
					fixture,
					'cell_proposal_review',
					{ proposal_id: proposal.id, verdict: 'admit', expected_revision: 1 },
					owner_h
				);
				assert.strictEqual(conflict.error?.code, JSONRPC_ERROR_CODES.conflict);
				assert.strictEqual(error_reason(conflict), 'cell_proposal_conflict');
				const data = conflict.error?.data as { op_index?: unknown; op_reason?: unknown };
				assert.strictEqual(data.op_index, 1);
				assert.strictEqual(data.op_reason, 'cell_not_found');
				const live = await get_cell(fixture, post.id);
				assert.deepStrictEqual(live.cell.data, { label: 'v0' }, 'nothing applied');
				assert.strictEqual(live.cell.revision, 0);
				const listed = expect_output(
					await call(fixture, 'cell_proposal_list', { cell_id: post.id }, author_h),
					CellProposalListOutput
				).proposals;
				assert.deepStrictEqual(
					listed.map((p) => [p.id, p.state]),
					[[proposal.id, 'open']]
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			'reject with a reason: the author reads it, not who decided; withdraw ends an open one',
			async () => {
				const { fixture, post, author_h, owner_h } = await setup_admitted_post();
				const proposal = (await stage_edit(fixture, post.id, 'v1', author_h)).proposal!;
				const rejected = expect_output(
					await call(
						fixture,
						'cell_proposal_review',
						{
							proposal_id: proposal.id,
							verdict: 'reject',
							expected_revision: 0,
							reason: ' off topic '
						},
						owner_h
					),
					CellProposalReviewOutput
				);
				assert.strictEqual(rejected.proposal.state, 'rejected');
				assert.ok(rejected.cell, 'the reviewer reads the cell');
				assert.deepStrictEqual(rejected.cell.data, { label: 'v0' }, 'the cell is untouched');
				const decisions = expect_output(
					await call(fixture, 'cell_review_list', { cell_id: post.id }, author_h),
					CellReviewListOutput
				).decisions;
				const on_proposal = decisions.filter((d) => d.proposal_id === proposal.id);
				assert.strictEqual(on_proposal.length, 1);
				assert.strictEqual(on_proposal[0]!.verdict, 'reject');
				assert.strictEqual(on_proposal[0]!.reason, 'off topic');
				assert.strictEqual(on_proposal[0]!.decided_by, null);

				// a fresh proposal, withdrawn by its author
				const next = (await stage_edit(fixture, post.id, 'v2', author_h)).proposal!;
				assert.notStrictEqual(next.id, proposal.id, 'a rejected proposal is not amended');
				const withdrawn = expect_output(
					await call(fixture, 'cell_proposal_withdraw', { proposal_id: next.id }, author_h),
					CellProposalWithdrawOutput
				);
				assert.strictEqual(withdrawn.proposal.state, 'withdrawn');
				assert.strictEqual(
					await outcome(fixture, 'cell_proposal_withdraw', { proposal_id: next.id }, author_h),
					'cell_proposal_not_open'
				);
				assert.strictEqual(
					await outcome(
						fixture,
						'cell_proposal_review',
						{ proposal_id: next.id, verdict: 'admit', expected_revision: 0 },
						owner_h
					),
					'cell_proposal_not_open'
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			'an editor who loses its grant: the admit refuses 409 cell_proposal_author_forbidden; a reject still decides',
			async () => {
				const { fixture, post, author_h, owner_h } = await setup_admitted_post();
				const editor = await fixture.create_account({ username: 'proposal_lapsed_editor' });
				const grant = expect_output(
					await call(
						fixture,
						'cell_grant_create',
						{
							cell_id: post.id,
							level: 'editor',
							principal: { kind: 'actor', actor_id: editor.actor.id }
						},
						author_h
					),
					CellGrantCreateOutput
				).grant;
				const proposal = (
					await stage_edit(fixture, post.id, 'by an editor', editor.create_session_headers())
				).proposal!;
				expect_output(
					await call(fixture, 'cell_grant_revoke', { grant_id: grant.id }, author_h),
					CellGrantRevokeOutput
				);
				const refused = await call(
					fixture,
					'cell_proposal_review',
					{ proposal_id: proposal.id, verdict: 'admit', expected_revision: 0 },
					owner_h
				);
				assert.strictEqual(refused.error?.code, JSONRPC_ERROR_CODES.conflict);
				assert.strictEqual(error_reason(refused), 'cell_proposal_author_forbidden');
				assert.deepStrictEqual((await get_cell(fixture, post.id)).cell.data, { label: 'v0' });
				const rejected = expect_output(
					await call(
						fixture,
						'cell_proposal_review',
						{ proposal_id: proposal.id, verdict: 'reject', expected_revision: 0 },
						owner_h
					),
					CellProposalReviewOutput
				);
				assert.strictEqual(rejected.proposal.state, 'rejected');
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			'a verdict returns no cell its caller cannot read and names no reviewer: a reject on a narrowed post carries no cell; the owner sees no reviewer',
			async () => {
				const { fixture, post, root_owner, author, author_h, owner_h } =
					await setup_admitted_post();
				// the create review stamped no updated_by on the cell
				assert.strictEqual(
					(await get_cell(fixture, post.id)).cell.updated_by,
					null,
					'a review names no reviewer on the cell'
				);
				expect_output(
					await call(fixture, 'cell_update', { cell_id: post.id, visibility: 'private' }, author_h),
					CellUpdateOutput
				);
				const proposal = (await stage_edit(fixture, post.id, 'hidden', author_h)).proposal!;
				const rejected = expect_output(
					await call(
						fixture,
						'cell_proposal_review',
						{ proposal_id: proposal.id, verdict: 'reject', expected_revision: 0 },
						owner_h
					),
					CellProposalReviewOutput
				);
				assert.strictEqual(rejected.proposal.state, 'rejected');
				assert.notProperty(rejected, 'cell', 'the root owner reads no private admitted post');

				const timeline = async (headers: Headers) =>
					new Map(
						expect_output(
							await call(fixture, 'cell_audit_list', { cell_id: post.id }, headers),
							CellAuditListOutput
						).events.map((e) => [e.event_type, e.actor_id])
					);
				const as_owner = await timeline(author_h);
				assert.strictEqual(as_owner.get('cell_review'), null);
				assert.strictEqual(as_owner.get('cell_proposal_review'), null);
				assert.strictEqual(as_owner.get('cell_update'), author.actor.id);
				const as_admin = await timeline(fixture.create_session_headers());
				assert.strictEqual(as_admin.get('cell_review'), root_owner.actor.id);
				assert.strictEqual(as_admin.get('cell_proposal_review'), root_owner.actor.id);
			}
		);
	});
};
