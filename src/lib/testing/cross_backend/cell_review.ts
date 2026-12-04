import '../assert_dev_env.ts';

/**
 * Cross-backend parity suite for the **`cell_review` verb** and the review
 * read gate, over the directory-model test authorizer both spines mount
 * (`test_cell_gated_create_authorize.ts`) — the sibling of
 * `describe_cell_gated_create_cross_tests` in `cell_gated_create.ts`, whose
 * authorizer is what produces a `pending` contribution, and of
 * `describe_cell_proposal_cross_tests` in `cell_proposal.ts`. The suite's
 * cases are listed on `describe_cell_review_cross_tests`.
 *
 * @module
 */

import { describe, assert } from 'vitest';
import { fractional_index_between } from '@fuzdev/fuz_util/fractional_index.ts';

import {
	CellCloneOutput,
	CellCreateOutput,
	CellGetOutput,
	CellListOutput,
	CellReviewListOutput,
	CellReviewOutput,
	CellUpdateOutput
} from '../../auth/cell_action_specs.ts';
import { CellItemInsertOutput, CellItemListOutput } from '../../auth/cell_item_action_specs.ts';
import { CellGrantCreateOutput } from '../../auth/cell_grant_action_specs.ts';
import { CellFieldListOutput, CellFieldSetOutput } from '../../auth/cell_field_action_specs.ts';
import { JSONRPC_ERROR_CODES } from '../../http/jsonrpc_errors.ts';
import { requires, test_if } from './capabilities.ts';
import { cross_rpc_call, error_reason, expect_output } from './cross_rpc.ts';
import { cross_put_fact } from './fact_serving.ts';
import type { RpcPathCapabilityGatedCrossSuiteOptions } from './setup.ts';
import { SPINE_RPC_PATH } from './spine_surface_constants.ts';
import {
	PARTICIPATION_ROLE,
	SPACE_CELL_KIND,
	TEST_SPACE_POLICY
} from './test_cell_gated_create_authorize.ts';

/**
 * Cross-backend parity for the **`cell_review` verb** (a verdict on a pending
 * contribution, and the `admitted → rejected` takedown) — root-authority-gated
 * and bound to a revision.
 *
 * Builds a reviewed public space (admin) + a `participant`'s `post` (born
 * `pending` under the `review_required: true` policy, at the visibility its
 * author asked for), then proves both spines agree:
 *
 * - **a root manager (admin) admits** → `review_state: 'admitted'`, visibility
 *   untouched; **reject** → `'rejected'`, visibility untouched.
 * - **the author cannot self-admit** → `403 cell_review_forbidden`; **a
 *   non-viewer is 404-masked** → `cell_not_found`.
 * - **a cell with no governing root** → `400 cell_not_a_contribution` for any
 *   viewer, after the 404 mask.
 * - **admit needs a pending contribution, reject a pending or admitted one**
 *   → else `400 cell_not_pending`, the cell left as it was; rejected is final.
 * - **a decision binds to a revision** → an author's edit of the pending post
 *   moves `revision`, and a verdict on the old one is `409 cell_review_stale`.
 * - **the decision record** → `cell_review_list` gives the reviewer the
 *   decision with `decided_by`, the author the same with `decided_by: null`,
 *   the reason trimmed; a non-viewer the 404 mask.
 * - **the review authority reaches what the reads don't** → a non-admin root
 *   owner takes down an admitted post its author narrowed to private, though
 *   `cell_get` keeps the 404 for it.
 *
 * And that review gates reads — a cell's effective audience is its
 * visibility or grants **and** its review admission (unreviewed or
 * `admitted`): an author's self-flip to public admits nobody while pending;
 * rejection holds a public post back, and a grant made while admitted stops
 * admitting; relation reads and fact serving follow (fact serving also gated
 * on `capabilities.fact_serving`).
 *
 * And the steward arm — the owner of a **non-admin** root reads the pending
 * posts under it (`cell_list({root_id, review_state: 'pending'})`, `cell_get`
 * with `can_edit` / `can_grant` false) and reviews them; the arm stops at
 * `cell_clone` and contributions; a stranger 404s.
 *
 * And that `cell_grant_create` refuses a pending contribution — **403**
 * `cell_grant_unadmitted` — while a non-manager keeps the **404** mask; the
 * same grant lands once the post is admitted.
 *
 * Gated on `capabilities.cell_gated_create` — a `pending` contribution only
 * exists when the directory authorizer is mounted (reference spine binaries).
 */
export const describe_cell_review_cross_tests = (
	options: RpcPathCapabilityGatedCrossSuiteOptions
): void => {
	const { setup_test, capabilities } = options;
	const rpc_path = options.rpc_path ?? SPINE_RPC_PATH;

	type Fixture = Awaited<ReturnType<typeof setup_test>>;

	// Seed `content` as an embedded fact the author holds (as their upload
	// would) — a non-admin cell may reference only a fact its writer holds —
	// and return the post `data` referencing it, `{}` for no fact.
	const author_post_data = async (
		fixture: Fixture,
		author: { actor: { id: string } },
		post_fact_content: string | undefined
	): Promise<{ post_data: Record<string, unknown>; hash: string | null }> => {
		if (post_fact_content === undefined) return { post_data: {}, hash: null };
		const hash = await cross_put_fact(fixture, rpc_path, {
			content: post_fact_content,
			holder: author.actor.id
		});
		return { post_data: { cover: hash }, hash };
	};

	// Build an admin-owned public space (reviewed `post` policy) + a
	// participant's pending post under it, optionally carrying a fact the
	// author put.
	const setup_pending_post_on = async (fixture: Fixture, post_fact_content?: string) => {
		const space = expect_output(
			await cross_rpc_call(
				fixture.transport,
				rpc_path,
				'cell_create',
				{ kind: SPACE_CELL_KIND, data: {}, policy: TEST_SPACE_POLICY, visibility: 'public' },
				fixture.create_session_headers()
			),
			CellCreateOutput
		);
		const author = await fixture.create_account({
			username: 'review_author',
			roles: [PARTICIPATION_ROLE]
		});
		const { post_data, hash } = await author_post_data(fixture, author, post_fact_content);
		const post = expect_output(
			await cross_rpc_call(
				fixture.transport,
				rpc_path,
				'cell_create',
				{ kind: 'post', data: post_data, parent_id: space.cell.id },
				author.create_session_headers()
			),
			CellCreateOutput
		);
		return { fixture, space, author, post, hash };
	};
	const setup_pending_post = async () => setup_pending_post_on(await setup_test());

	// A non-admin's policy root (a parentless non-`space` kind stays open under
	// the test authorizer, and contributions read the policy off any root) + a
	// participant's pending post under it, optionally carrying a fact the author
	// put.
	const setup_stewarded_post_on = async (fixture: Fixture, post_fact_content?: string) => {
		const root_owner = await fixture.create_account({ username: 'steward_root_owner' });
		const root = expect_output(
			await cross_rpc_call(
				fixture.transport,
				rpc_path,
				'cell_create',
				{ kind: 'forum', data: {}, policy: TEST_SPACE_POLICY, visibility: 'public' },
				root_owner.create_session_headers()
			),
			CellCreateOutput
		);
		const author = await fixture.create_account({
			username: 'steward_author',
			roles: [PARTICIPATION_ROLE]
		});
		const { post_data, hash } = await author_post_data(fixture, author, post_fact_content);
		const post = expect_output(
			await cross_rpc_call(
				fixture.transport,
				rpc_path,
				'cell_create',
				{ kind: 'post', data: post_data, parent_id: root.cell.id },
				author.create_session_headers()
			),
			CellCreateOutput
		);
		assert.strictEqual(post.cell.review_state, 'pending', "the root's policy gates the post");
		return { fixture, root, root_owner, author, post, hash };
	};
	const setup_stewarded_post = async () => setup_stewarded_post_on(await setup_test());

	/** The status of a fact GET — `null` headers = anon. */
	const fact_status = async (
		fixture: Fixture,
		path: string,
		headers: Record<string, string> | null
	): Promise<number> => {
		const transport =
			headers === null ? fixture.fresh_transport({ origin: null }) : fixture.transport;
		const res = await transport(path, { method: 'GET', headers: headers ?? {} });
		await res.text();
		return res.status;
	};

	/** `'ok'`, or the refusal reason, for one caller's RPC — `null` headers = anon. */
	const outcome = async (
		fixture: Fixture,
		method: string,
		params: Record<string, unknown>,
		headers: Record<string, string> | null
	): Promise<unknown> => {
		const r =
			headers === null
				? await cross_rpc_call(
						fixture.fresh_transport({ origin: null }),
						rpc_path,
						method,
						params,
						{}
					)
				: await cross_rpc_call(fixture.transport, rpc_path, method, params, headers);
		return r.ok ? 'ok' : error_reason(r);
	};

	/** The ids a caller's `cell_list` returns — `null` headers = anon. */
	const listed_ids = async (
		fixture: Fixture,
		params: Record<string, unknown>,
		headers: Record<string, string> | null
	): Promise<Array<string>> => {
		const r =
			headers === null
				? await cross_rpc_call(
						fixture.fresh_transport({ origin: null }),
						rpc_path,
						'cell_list',
						params,
						{}
					)
				: await cross_rpc_call(fixture.transport, rpc_path, 'cell_list', params, headers);
		return expect_output(r, CellListOutput).cells.map((c) => c.id);
	};

	/** A cell's current `revision`, read as the keeper (an admin reads every cell). */
	const current_revision = async (fixture: Fixture, cell_id: string): Promise<number> =>
		expect_output(
			await cross_rpc_call(
				fixture.transport,
				rpc_path,
				'cell_get',
				{ id: cell_id },
				fixture.create_session_headers()
			),
			CellGetOutput
		).cell.revision;

	/** Review `cell_id` at its current revision; the output's cell, absent when the caller doesn't read it. */
	const review_output = async (
		fixture: Fixture,
		cell_id: string,
		verdict: 'admit' | 'reject',
		headers: Record<string, string> = fixture.create_session_headers()
	) =>
		expect_output(
			await cross_rpc_call(
				fixture.transport,
				rpc_path,
				'cell_review',
				{ cell_id, verdict, expected_revision: await current_revision(fixture, cell_id) },
				headers
			),
			CellReviewOutput
		).cell;

	/** `review_output` for a caller who reads the cell after the verdict. */
	const review = async (
		fixture: Fixture,
		cell_id: string,
		verdict: 'admit' | 'reject',
		headers?: Record<string, string>
	) => {
		const cell = await review_output(fixture, cell_id, verdict, headers);
		assert.ok(cell, 'the reviewer reads the cell after its verdict');
		return cell;
	};

	const set_visibility = async (
		fixture: Fixture,
		headers: Record<string, string>,
		cell_id: string,
		visibility: 'public' | 'private'
	) =>
		expect_output(
			await cross_rpc_call(
				fixture.transport,
				rpc_path,
				'cell_update',
				{ cell_id, visibility },
				headers
			),
			CellUpdateOutput
		).cell;

	describe('cell_review verb parity (root-authority-gated)', () => {
		test_if(
			requires(capabilities, ['cell_gated_create']),
			'a root manager (admin) admits a pending post → admitted, visibility kept',
			async () => {
				const { fixture, post } = await setup_pending_post();
				assert.strictEqual(post.cell.review_state, 'pending', 'the post is born pending');
				const reviewed = expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_review',
						{ cell_id: post.cell.id, verdict: 'admit', expected_revision: 0 },
						fixture.create_session_headers() // keeper = admin = root manager
					),
					CellReviewOutput
				);
				assert.ok(reviewed.cell, 'the reviewer reads the cell');
				assert.strictEqual(reviewed.cell.review_state, 'admitted', 'admission sets the marker');
				assert.strictEqual(
					reviewed.cell.visibility,
					'private',
					'admission keeps the visibility its author chose'
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			'the author (non-manager) cannot review their own pending post → 403',
			async () => {
				const { fixture, author, post } = await setup_pending_post();
				const denied = await cross_rpc_call(
					fixture.transport,
					rpc_path,
					'cell_review',
					{ cell_id: post.cell.id, verdict: 'admit', expected_revision: 0 },
					author.create_session_headers()
				);
				assert.ok(!denied.ok, 'the author must not self-admit');
				assert.strictEqual(error_reason(denied), 'cell_review_forbidden');
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			'a non-viewer is 404-masked from reviewing a pending post',
			async () => {
				const { fixture, post } = await setup_pending_post();
				const stranger = await fixture.create_account({ username: 'review_stranger' });
				const masked = await cross_rpc_call(
					fixture.transport,
					rpc_path,
					'cell_review',
					{ cell_id: post.cell.id, verdict: 'admit', expected_revision: 0 },
					stranger.create_session_headers()
				);
				assert.ok(!masked.ok, 'a non-viewer must not review');
				assert.strictEqual(
					error_reason(masked),
					'cell_not_found',
					'a non-viewer never learns the pending post exists'
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			'a root manager rejects a pending post → rejected, stays private',
			async () => {
				const { fixture, post } = await setup_pending_post();
				const reviewed = expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_review',
						{ cell_id: post.cell.id, verdict: 'reject', expected_revision: 0 },
						fixture.create_session_headers()
					),
					CellReviewOutput
				);
				assert.ok(reviewed.cell, 'the reviewer reads the cell');
				assert.strictEqual(reviewed.cell.review_state, 'rejected', 'rejection sets the marker');
				assert.strictEqual(
					reviewed.cell.visibility,
					'private',
					'rejection leaves the post private'
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			'reviewing a cell with no governing root → 400 cell_not_a_contribution, after the view check',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'review_root_owner' });
				const owner_h = owner.create_session_headers();
				const create = async (visibility: 'public' | 'private') =>
					expect_output(
						await cross_rpc_call(
							fixture.transport,
							rpc_path,
							'cell_create',
							{ kind: 'note', data: {}, visibility },
							owner_h
						),
						CellCreateOutput
					).cell;
				const pub = await create('public');
				const priv = await create('private');
				// a viewer of a parentless cell — its owner, an admin, anyone on a
				// public one — reaches the root check and is refused there
				for (const [label, cell_id, headers] of [
					['the owner', priv.id, owner_h],
					['an admin', priv.id, fixture.create_session_headers()],
					['the owner, public', pub.id, owner_h]
				] as const) {
					const refused = await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_review',
						{ cell_id, verdict: 'admit', expected_revision: 0 },
						headers
					);
					assert.ok(!refused.ok, `${label}: reviewed a cell with no governing root`);
					assert.strictEqual(
						refused.error?.code,
						JSONRPC_ERROR_CODES.invalid_params,
						`${label}: code`
					);
					assert.strictEqual(error_reason(refused), 'cell_not_a_contribution', `${label}: reason`);
				}
				// a non-viewer meets the 404 mask first, never the shape refusal
				const stranger = await fixture.create_account({ username: 'review_root_stranger' });
				const masked = await cross_rpc_call(
					fixture.transport,
					rpc_path,
					'cell_review',
					{ cell_id: priv.id, verdict: 'admit', expected_revision: 0 },
					stranger.create_session_headers()
				);
				assert.strictEqual(error_reason(masked), 'cell_not_found');
				// the refusals left the cell unreviewed
				const got = expect_output(
					await cross_rpc_call(fixture.transport, rpc_path, 'cell_get', { id: priv.id }, owner_h),
					CellGetOutput
				);
				assert.strictEqual(got.cell.review_state, null);
				assert.strictEqual(got.cell.visibility, 'private');
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			'a root owner shown a private admitted contribution cannot publish it → 400 cell_not_pending',
			async () => {
				// the contribution is admitted at birth (`comment` is unreviewed
				// under the policy), so it was never pending; its author shares it
				// with the root owner, who "admits" it
				const fixture = await setup_test();
				const root_owner = await fixture.create_account({ username: 'not_pending_root_owner' });
				const root = expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_create',
						{ kind: 'forum', data: {}, policy: TEST_SPACE_POLICY, visibility: 'public' },
						root_owner.create_session_headers()
					),
					CellCreateOutput
				);
				const author = await fixture.create_account({
					username: 'not_pending_author',
					roles: [PARTICIPATION_ROLE]
				});
				const author_h = author.create_session_headers();
				const comment = expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_create',
						{ kind: 'comment', data: {}, parent_id: root.cell.id, visibility: 'private' },
						author_h
					),
					CellCreateOutput
				);
				assert.strictEqual(comment.cell.review_state, 'admitted', 'born admitted');
				expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_grant_create',
						{
							cell_id: comment.cell.id,
							level: 'viewer',
							principal: { kind: 'actor', actor_id: root_owner.actor.id }
						},
						author_h
					),
					CellGrantCreateOutput
				);
				const refused = await cross_rpc_call(
					fixture.transport,
					rpc_path,
					'cell_review',
					{ cell_id: comment.cell.id, verdict: 'admit', expected_revision: 0 },
					root_owner.create_session_headers()
				);
				assert.ok(!refused.ok, 'an admitted contribution is not admitted again');
				assert.strictEqual(refused.error?.code, JSONRPC_ERROR_CODES.invalid_params);
				assert.strictEqual(error_reason(refused), 'cell_not_pending');
				const after = expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_get',
						{ id: comment.cell.id },
						author_h
					),
					CellGetOutput
				).cell;
				assert.strictEqual(after.visibility, 'private', 'the refusal publishes nothing');
				assert.strictEqual(after.review_state, 'admitted');
				assert.strictEqual(
					await outcome(fixture, 'cell_get', { id: comment.cell.id }, null),
					'cell_not_found',
					'still hidden from anon'
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			'admission needs a pending post, rejection a pending or admitted one → else 400 cell_not_pending',
			async () => {
				const try_review = async (fixture: Fixture, cell_id: string, verdict: 'admit' | 'reject') =>
					outcome(
						fixture,
						'cell_review',
						{ cell_id, verdict, expected_revision: await current_revision(fixture, cell_id) },
						fixture.create_session_headers()
					);
				const state = async (fixture: Fixture, id: string) => {
					const { cell } = expect_output(
						await cross_rpc_call(
							fixture.transport,
							rpc_path,
							'cell_get',
							{ id },
							fixture.create_session_headers()
						),
						CellGetOutput
					);
					return [cell.review_state, cell.visibility];
				};

				// admitted: admitting again is refused; the takedown is not
				{
					const { fixture, post } = await setup_pending_post();
					await review(fixture, post.cell.id, 'admit');
					assert.strictEqual(
						await try_review(fixture, post.cell.id, 'admit'),
						'cell_not_pending',
						'admitted, admit'
					);
					assert.deepStrictEqual(await state(fixture, post.cell.id), ['admitted', 'private']);
					assert.strictEqual(
						await try_review(fixture, post.cell.id, 'reject'),
						'ok',
						'admitted, reject'
					);
					// rejected is terminal
					for (const again of ['admit', 'reject'] as const) {
						assert.strictEqual(
							await try_review(fixture, post.cell.id, again),
							'cell_not_pending',
							`taken down, ${again}`
						);
					}
					assert.deepStrictEqual(await state(fixture, post.cell.id), ['rejected', 'private']);
				}

				// rejected from pending: neither decision moves it
				{
					const { fixture, post } = await setup_pending_post();
					await review(fixture, post.cell.id, 'reject');
					for (const again of ['admit', 'reject'] as const) {
						assert.strictEqual(
							await try_review(fixture, post.cell.id, again),
							'cell_not_pending',
							`rejected, ${again}`
						);
					}
					assert.deepStrictEqual(await state(fixture, post.cell.id), ['rejected', 'private']);
					assert.strictEqual(
						await outcome(fixture, 'cell_get', { id: post.cell.id }, null),
						'cell_not_found'
					);
				}
			}
		);
	});

	describe('review gates reads (parity)', () => {
		test_if(
			requires(capabilities, ['cell_gated_create']),
			'a pending post its author flips public stays hidden past the author and admins',
			async () => {
				const { fixture, space, author, post } = await setup_pending_post();
				const author_h = author.create_session_headers();
				const flipped = await set_visibility(fixture, author_h, post.cell.id, 'public');
				assert.strictEqual(flipped.visibility, 'public', 'the author manages their own post');
				assert.strictEqual(flipped.review_state, 'pending', 'a visibility write leaves review');

				const stranger = await fixture.create_account({ username: 'flip_stranger' });
				const stranger_h = stranger.create_session_headers();
				const get = { id: post.cell.id };
				assert.strictEqual(await outcome(fixture, 'cell_get', get, null), 'cell_not_found');
				assert.strictEqual(await outcome(fixture, 'cell_get', get, stranger_h), 'cell_not_found');
				assert.strictEqual(await outcome(fixture, 'cell_get', get, author_h), 'ok');
				assert.strictEqual(
					await outcome(fixture, 'cell_get', get, fixture.create_session_headers()),
					'ok'
				);

				const feed = { root_id: space.cell.id };
				assert.notInclude(await listed_ids(fixture, feed, null), post.cell.id, 'anon list');
				assert.notInclude(await listed_ids(fixture, feed, stranger_h), post.cell.id, 'stranger');
				assert.include(await listed_ids(fixture, feed, author_h), post.cell.id, 'author list');
				assert.include(
					await listed_ids(fixture, feed, fixture.create_session_headers()),
					post.cell.id,
					'admin list'
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			'pending → rejected → public stays hidden past the author',
			async () => {
				const { fixture, author, post } = await setup_pending_post();
				const author_h = author.create_session_headers();
				assert.strictEqual(
					(await review(fixture, post.cell.id, 'reject')).review_state,
					'rejected'
				);
				await set_visibility(fixture, author_h, post.cell.id, 'public');
				const stranger = await fixture.create_account({ username: 'rejected_stranger' });
				const get = { id: post.cell.id };
				assert.strictEqual(await outcome(fixture, 'cell_get', get, null), 'cell_not_found');
				assert.strictEqual(
					await outcome(fixture, 'cell_get', get, stranger.create_session_headers()),
					'cell_not_found'
				);
				assert.strictEqual(await outcome(fixture, 'cell_get', get, author_h), 'ok');
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			'admitted → rejected stays hidden, and a grant made while admitted stops admitting',
			async () => {
				const { fixture, author, post } = await setup_pending_post();
				const author_h = author.create_session_headers();
				const friend = await fixture.create_account({ username: 'admitted_friend' });
				const friend_h = friend.create_session_headers();
				const stranger = await fixture.create_account({ username: 'admitted_stranger' });
				const get = { id: post.cell.id };
				const shared = { shared_with: 'me' };

				// The control: its author publishes it, and admission makes it live.
				await set_visibility(fixture, author_h, post.cell.id, 'public');
				assert.strictEqual(
					(await review(fixture, post.cell.id, 'admit')).visibility,
					'public',
					'admission keeps the visibility'
				);
				assert.strictEqual(await outcome(fixture, 'cell_get', get, null), 'ok', 'admitted is live');
				assert.strictEqual(
					await outcome(fixture, 'cell_get', get, stranger.create_session_headers()),
					'ok'
				);

				// A grant made while admitted admits on its own once the post is private.
				expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_grant_create',
						{
							cell_id: post.cell.id,
							level: 'viewer',
							principal: { kind: 'actor', actor_id: friend.actor.id }
						},
						author_h
					),
					CellGrantCreateOutput
				);
				await set_visibility(fixture, author_h, post.cell.id, 'private');
				assert.strictEqual(await outcome(fixture, 'cell_get', get, friend_h), 'ok', 'grant admits');
				assert.include(await listed_ids(fixture, shared, friend_h), post.cell.id);

				// Rejection holds it back from the grant holder ...
				assert.strictEqual(
					(await review(fixture, post.cell.id, 'reject')).review_state,
					'rejected'
				);
				assert.strictEqual(await outcome(fixture, 'cell_get', get, friend_h), 'cell_not_found');
				assert.notInclude(await listed_ids(fixture, shared, friend_h), post.cell.id);

				// ... and from everyone once public again; the author still reads it.
				await set_visibility(fixture, author_h, post.cell.id, 'public');
				assert.strictEqual(await outcome(fixture, 'cell_get', get, null), 'cell_not_found');
				assert.strictEqual(
					await outcome(fixture, 'cell_get', get, stranger.create_session_headers()),
					'cell_not_found'
				);
				assert.strictEqual(await outcome(fixture, 'cell_get', get, friend_h), 'cell_not_found');
				assert.strictEqual(await outcome(fixture, 'cell_get', get, author_h), 'ok');
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			'review leaves visibility alone: an admitted-then-rejected public post is still public, and hidden',
			async () => {
				const { fixture, author, post } = await setup_pending_post();
				await set_visibility(fixture, author.create_session_headers(), post.cell.id, 'public');
				await review(fixture, post.cell.id, 'admit');
				const rejected = await review(fixture, post.cell.id, 'reject');
				assert.strictEqual(rejected.visibility, 'public', 'rejection does not reset visibility');
				assert.strictEqual(
					await outcome(fixture, 'cell_get', { id: post.cell.id }, null),
					'cell_not_found'
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			'an editor grant made while admitted admits no write once rejected; the author keeps the owner arm',
			async () => {
				const { fixture, author, post } = await setup_pending_post();
				const author_h = author.create_session_headers();
				const editor = await fixture.create_account({ username: 'rejected_editor' });
				const editor_h = editor.create_session_headers();
				const other = expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_create',
						{ kind: 'note', data: {}, visibility: 'public' },
						editor_h
					),
					CellCreateOutput
				);
				await review(fixture, post.cell.id, 'admit');
				expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_grant_create',
						{
							cell_id: post.cell.id,
							level: 'editor',
							principal: { kind: 'actor', actor_id: editor.actor.id }
						},
						author_h
					),
					CellGrantCreateOutput
				);
				const update = { cell_id: post.cell.id };
				assert.strictEqual(
					await outcome(fixture, 'cell_update', update, editor_h),
					'ok',
					'the grant admits a write while admitted'
				);

				await review(fixture, post.cell.id, 'reject');
				const writes: Array<[string, Record<string, unknown>]> = [
					['cell_get', { id: post.cell.id }],
					['cell_update', update],
					['cell_field_set', { source_id: post.cell.id, name: 'link', target_id: other.cell.id }],
					[
						'cell_item_insert',
						{ parent_id: post.cell.id, child_id: other.cell.id, position: 'a0' }
					],
					['cell_delete', { cell_id: post.cell.id }]
				];
				for (const [method, params] of writes) {
					assert.strictEqual(
						await outcome(fixture, method, params, editor_h),
						'cell_not_found',
						method
					);
				}
				assert.strictEqual(await outcome(fixture, 'cell_update', update, author_h), 'ok', 'author');
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			'a pending post in a public collection is omitted from anon cell_item_list',
			async () => {
				const { fixture, space, author, post } = await setup_pending_post();
				const author_h = author.create_session_headers();
				// A live sibling under the same space: a `react` is born admitted + public.
				const react = expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_create',
						{ kind: 'react', data: {}, parent_id: space.cell.id, visibility: 'public' },
						author_h
					),
					CellCreateOutput
				);
				await set_visibility(fixture, author_h, post.cell.id, 'public');
				const collection = expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_create',
						{ kind: 'collection', data: {}, visibility: 'public' },
						author_h
					),
					CellCreateOutput
				);
				const pos_a = fractional_index_between(null, null, { jitter: false });
				const pos_b = fractional_index_between(pos_a, null, { jitter: false });
				for (const [child_id, position] of [
					[post.cell.id, pos_a],
					[react.cell.id, pos_b]
				] as const) {
					expect_output(
						await cross_rpc_call(
							fixture.transport,
							rpc_path,
							'cell_item_insert',
							{ parent_id: collection.cell.id, child_id, position },
							author_h
						),
						CellItemInsertOutput
					);
				}
				const items = async (headers: Record<string, string> | null) => {
					const params = { parent_id: collection.cell.id };
					const r =
						headers === null
							? await cross_rpc_call(
									fixture.fresh_transport({ origin: null }),
									rpc_path,
									'cell_item_list',
									params,
									{}
								)
							: await cross_rpc_call(
									fixture.transport,
									rpc_path,
									'cell_item_list',
									params,
									headers
								);
					return expect_output(r, CellItemListOutput).items.map((i) => i.child_id);
				};
				assert.deepStrictEqual(
					await items(null),
					[react.cell.id],
					'anon sees the live sibling only'
				);
				assert.deepStrictEqual(await items(author_h), [post.cell.id, react.cell.id]);
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			'every relation list hides a pending end, and a rejected one from its grant holder',
			async () => {
				const { fixture, author, post } = await setup_pending_post();
				const author_h = author.create_session_headers();
				const holder = await fixture.create_account({ username: 'relation_grant_holder' });
				const holder_h = holder.create_session_headers();
				const create = async (kind: string) =>
					expect_output(
						await cross_rpc_call(
							fixture.transport,
							rpc_path,
							'cell_create',
							{ kind, data: {}, visibility: 'public' },
							author_h
						),
						CellCreateOutput
					).cell.id;
				const call = async (method: string, params: Record<string, unknown>) =>
					cross_rpc_call(fixture.transport, rpc_path, method, params, author_h);
				// The post at the far end of all four lists: a public source and
				// collection point at it, and it points at a public target and child.
				const source = await create('note');
				const collection = await create('collection');
				const target = await create('note');
				const child = await create('note');
				const post_id = post.cell.id;
				expect_output(
					await call('cell_field_set', { source_id: source, name: 'post', target_id: post_id }),
					CellFieldSetOutput
				);
				expect_output(
					await call('cell_item_insert', {
						parent_id: collection,
						child_id: post_id,
						position: 'a0'
					}),
					CellItemInsertOutput
				);
				expect_output(
					await call('cell_field_set', { source_id: post_id, name: 'link', target_id: target }),
					CellFieldSetOutput
				);
				expect_output(
					await call('cell_item_insert', { parent_id: post_id, child_id: child, position: 'a0' }),
					CellItemInsertOutput
				);
				// Which lists show the post to a caller — `null` headers = anon.
				const reach = async (headers: Record<string, string> | null) => {
					const list = async (method: string, params: Record<string, unknown>) =>
						headers === null
							? cross_rpc_call(
									fixture.fresh_transport({ origin: null }),
									rpc_path,
									method,
									params,
									{}
								)
							: cross_rpc_call(fixture.transport, rpc_path, method, params, headers);
					const forward_fields = expect_output(
						await list('cell_field_list', { source_id: source }),
						CellFieldListOutput
					).fields.map((f) => f.target_id);
					const forward_items = expect_output(
						await list('cell_item_list', { parent_id: collection }),
						CellItemListOutput
					).items.map((i) => i.child_id);
					const reverse_fields = expect_output(
						await list('cell_field_list', { target_id: target }),
						CellFieldListOutput
					).fields.map((f) => f.source_id);
					const reverse_items = expect_output(
						await list('cell_item_list', { child_id: child }),
						CellItemListOutput
					).items.map((i) => i.parent_id);
					return [forward_fields, forward_items, reverse_fields, reverse_items].map((ids) =>
						ids.includes(post_id)
					);
				};
				const everywhere = [true, true, true, true];
				const nowhere = [false, false, false, false];

				// pending, flipped public: the audience sees nothing, the author all
				await set_visibility(fixture, author_h, post_id, 'public');
				assert.deepStrictEqual(await reach(null), nowhere, 'anon, pending + public');
				assert.deepStrictEqual(await reach(author_h), everywhere, 'author, pending + public');

				// admitted and granted, then private: the grant admits it
				await review(fixture, post_id, 'admit');
				expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_grant_create',
						{
							cell_id: post_id,
							level: 'viewer',
							principal: { kind: 'actor', actor_id: holder.actor.id }
						},
						author_h
					),
					CellGrantCreateOutput
				);
				await set_visibility(fixture, author_h, post_id, 'private');
				assert.deepStrictEqual(await reach(holder_h), everywhere, 'grant holder, admitted');
				assert.deepStrictEqual(await reach(null), nowhere, 'anon, admitted + private');

				// rejected: the grant admits nothing, public or not
				await review(fixture, post_id, 'reject');
				assert.deepStrictEqual(await reach(holder_h), nowhere, 'grant holder, rejected');
				await set_visibility(fixture, author_h, post_id, 'public');
				assert.deepStrictEqual(await reach(holder_h), nowhere, 'grant holder, rejected + public');
				assert.deepStrictEqual(await reach(null), nowhere, 'anon, rejected + public');
				assert.deepStrictEqual(await reach(author_h), everywhere, 'author, rejected');
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create', 'fact_serving']),
			"a pending post's fact is 404 to anon, even flipped public; live once admitted",
			async () => {
				const { fixture, author, post, hash } = await setup_pending_post_on(
					await setup_test(),
					'pending-post-fact'
				);
				assert.ok(hash !== null);
				await set_visibility(fixture, author.create_session_headers(), post.cell.id, 'public');
				const path = `/api/cells/${post.cell.id}/facts/${hash}`;
				assert.strictEqual(await fact_status(fixture, path, null), 404, 'anon');
				assert.strictEqual(
					await fact_status(fixture, path, author.create_session_headers()),
					200,
					'author'
				);
				await review(fixture, post.cell.id, 'admit');
				assert.strictEqual(await fact_status(fixture, path, null), 200, 'admitted is live');
			}
		);
	});

	describe('the steward arm: a root owner reviews (parity)', () => {
		test_if(
			requires(capabilities, ['cell_gated_create']),
			'a non-admin root owner reads the pending queue and the post, and reviews it',
			async () => {
				const { fixture, root, root_owner, author, post } = await setup_stewarded_post();
				const steward_h = root_owner.create_session_headers();
				const stranger = await fixture.create_account({ username: 'steward_stranger' });
				const stranger_h = stranger.create_session_headers();

				const queue = { root_id: root.cell.id, review_state: 'pending' };
				assert.deepStrictEqual(await listed_ids(fixture, queue, steward_h), [post.cell.id]);
				assert.deepStrictEqual(await listed_ids(fixture, queue, stranger_h), []);

				const got = expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_get',
						{ id: post.cell.id },
						steward_h
					),
					CellGetOutput
				);
				assert.strictEqual(got.cell.id, post.cell.id);
				assert.isFalse(got.can_edit, 'a steward does not edit');
				assert.isFalse(got.can_grant, 'a steward does not manage');
				assert.strictEqual(
					await outcome(fixture, 'cell_get', { id: post.cell.id }, stranger_h),
					'cell_not_found'
				);

				// a self-flip to public still reaches no one past author, steward, and admin
				await set_visibility(fixture, author.create_session_headers(), post.cell.id, 'public');
				assert.strictEqual(
					await outcome(fixture, 'cell_get', { id: post.cell.id }, null),
					'cell_not_found'
				);
				assert.strictEqual(
					await outcome(fixture, 'cell_get', { id: post.cell.id }, steward_h),
					'ok'
				);

				const by_author = await cross_rpc_call(
					fixture.transport,
					rpc_path,
					'cell_review',
					{ cell_id: post.cell.id, verdict: 'admit', expected_revision: 0 },
					author.create_session_headers()
				);
				assert.strictEqual(error_reason(by_author), 'cell_review_forbidden');
				assert.strictEqual(
					await outcome(
						fixture,
						'cell_review',
						{ cell_id: post.cell.id, verdict: 'admit', expected_revision: 0 },
						stranger_h
					),
					'cell_not_found'
				);
				const admitted = await review(fixture, post.cell.id, 'admit', steward_h);
				assert.strictEqual(admitted.review_state, 'admitted', 'the root owner reviews');
				assert.strictEqual(admitted.visibility, 'public');
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			'the steward arm stops at the reviewer surfaces: clone and create-under are 404',
			async () => {
				const { fixture, root_owner, post } = await setup_stewarded_post();
				const steward_h = root_owner.create_session_headers();
				assert.strictEqual(
					await outcome(fixture, 'cell_clone', { source_id: post.cell.id }, steward_h),
					'cell_not_found'
				);
				assert.strictEqual(
					await outcome(
						fixture,
						'cell_create',
						{ kind: 'comment', data: {}, parent_id: post.cell.id },
						steward_h
					),
					'cell_not_found'
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			'the steward arm keys on the governing root, not the parent: a rejected comment under an admitted post',
			async () => {
				const { fixture, root_owner, author, post } = await setup_stewarded_post();
				const steward_h = root_owner.create_session_headers();
				// an admitted private post is no longer the root owner's to read
				assert.isUndefined(await review_output(fixture, post.cell.id, 'admit', steward_h));
				// admission keeps the post private; its author publishes it so a
				// stranger can comment under it
				expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_update',
						{ cell_id: post.cell.id, visibility: 'public' },
						author.create_session_headers()
					),
					CellUpdateOutput
				);
				const commenter = await fixture.create_account({
					username: 'steward_commenter',
					roles: [PARTICIPATION_ROLE]
				});
				const commenter_h = commenter.create_session_headers();
				const comment = expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_create',
						{ kind: 'comment', data: {}, parent_id: post.cell.id, visibility: 'public' },
						commenter_h
					),
					CellCreateOutput
				);
				assert.strictEqual(comment.cell.root_id, post.cell.root_id, 'governed by the root');
				const rejected = await review(fixture, comment.cell.id, 'reject', steward_h);
				assert.strictEqual(rejected.review_state, 'rejected');

				const get = { id: comment.cell.id };
				assert.strictEqual(await outcome(fixture, 'cell_get', get, steward_h), 'ok', 'root owner');
				assert.strictEqual(
					await outcome(fixture, 'cell_get', get, author.create_session_headers()),
					'cell_not_found',
					"the parent's author is not the steward"
				);
				assert.strictEqual(await outcome(fixture, 'cell_get', get, commenter_h), 'ok', 'author');
				assert.strictEqual(await outcome(fixture, 'cell_get', get, null), 'cell_not_found', 'anon');
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create', 'fact_serving']),
			"the root owner fetches a pending post's fact; anon 404",
			async () => {
				const { fixture, root_owner, post, hash } = await setup_stewarded_post_on(
					await setup_test(),
					'stewarded-post-fact'
				);
				assert.ok(hash !== null);
				const path = `/api/cells/${post.cell.id}/facts/${hash}`;
				assert.strictEqual(await fact_status(fixture, path, null), 404, 'anon');
				assert.strictEqual(
					await fact_status(fixture, path, root_owner.create_session_headers()),
					200,
					'steward'
				);
			}
		);
	});

	describe('cell_grant_create refuses an unadmitted contribution (parity)', () => {
		test_if(
			requires(capabilities, ['cell_gated_create']),
			'a grant on a pending post → 403 cell_grant_unadmitted; non-manager 404; lands after admission',
			async () => {
				const { fixture, author, post } = await setup_pending_post();
				const friend = await fixture.create_account({ username: 'unadmitted_friend' });
				const stranger = await fixture.create_account({ username: 'unadmitted_stranger' });
				const actor_shaped = {
					cell_id: post.cell.id,
					level: 'viewer',
					principal: { kind: 'actor', actor_id: friend.actor.id }
				};
				const role_shaped = {
					cell_id: post.cell.id,
					level: 'viewer',
					principal: { kind: 'role', role: PARTICIPATION_ROLE }
				};
				for (const headers of [author.create_session_headers(), fixture.create_session_headers()]) {
					for (const params of [actor_shaped, role_shaped]) {
						const refused = await cross_rpc_call(
							fixture.transport,
							rpc_path,
							'cell_grant_create',
							params,
							headers
						);
						assert.ok(!refused.ok, 'a grant on a pending post must be refused');
						assert.strictEqual(refused.error?.code, JSONRPC_ERROR_CODES.forbidden, 'a 403');
						assert.strictEqual(error_reason(refused), 'cell_grant_unadmitted');
					}
				}
				assert.strictEqual(
					await outcome(
						fixture,
						'cell_grant_create',
						actor_shaped,
						stranger.create_session_headers()
					),
					'cell_not_found',
					'a non-manager keeps the 404 mask'
				);

				await review(fixture, post.cell.id, 'admit');
				for (const params of [actor_shaped, role_shaped]) {
					expect_output(
						await cross_rpc_call(
							fixture.transport,
							rpc_path,
							'cell_grant_create',
							params,
							author.create_session_headers()
						),
						CellGrantCreateOutput
					);
				}
			}
		);
	});

	describe('cell_clone runs the creation authorizer (parity)', () => {
		test_if(
			requires(capabilities, ['cell_gated_create']),
			'a non-admin clone of a viewable `space` root → 403, admin clone succeeds',
			async () => {
				const fixture = await setup_test();
				const space = expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_create',
						{ kind: SPACE_CELL_KIND, data: {}, policy: TEST_SPACE_POLICY, visibility: 'public' },
						fixture.create_session_headers()
					),
					CellCreateOutput
				);

				// Every cell a clone writes is a parentless create of the source's
				// kind, gated like `cell_create` — so a caller denied a `space` root
				// can't clone one they can see into one they own.
				const stranger = await fixture.create_account({ username: 'clone_stranger' });
				const denied = await cross_rpc_call(
					fixture.transport,
					rpc_path,
					'cell_clone',
					{ source_id: space.cell.id },
					stranger.create_session_headers()
				);
				assert.ok(!denied.ok, 'a non-admin must not clone a space root');
				assert.strictEqual(denied.error?.code, JSONRPC_ERROR_CODES.forbidden, 'a 403');
				assert.strictEqual(error_reason(denied), 'cell_create_forbidden');

				const cloned = expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_clone',
						{ source_id: space.cell.id },
						fixture.create_session_headers()
					),
					CellCloneOutput
				);
				assert.strictEqual(cloned.cell.kind, SPACE_CELL_KIND, 'the admin clones the space');
				assert.notStrictEqual(cloned.cell.id, space.cell.id);
				assert.strictEqual(cloned.cell.review_state, null, 'a clone stamps no review');
			}
		);
	});

	describe('cell_review binds to a revision, and records its decisions (parity)', () => {
		test_if(
			requires(capabilities, ['cell_gated_create']),
			'a gated create keeps its requested visibility; the pending marker alone hides it',
			async () => {
				const fixture = await setup_test();
				const space = expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_create',
						{ kind: SPACE_CELL_KIND, data: {}, policy: TEST_SPACE_POLICY, visibility: 'public' },
						fixture.create_session_headers()
					),
					CellCreateOutput
				);
				const author = await fixture.create_account({
					username: 'visible_author',
					roles: [PARTICIPATION_ROLE]
				});
				const post = expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_create',
						{ kind: 'post', data: {}, parent_id: space.cell.id, visibility: 'public' },
						author.create_session_headers()
					),
					CellCreateOutput
				).cell;
				assert.strictEqual(post.review_state, 'pending');
				assert.strictEqual(post.visibility, 'public', "the author's visibility holds");
				assert.strictEqual(post.revision, 0, 'born at revision 0');
				assert.strictEqual(
					await outcome(fixture, 'cell_get', { id: post.id }, null),
					'cell_not_found'
				);
				const admitted = await review(fixture, post.id, 'admit');
				assert.strictEqual(admitted.visibility, 'public');
				assert.strictEqual(await outcome(fixture, 'cell_get', { id: post.id }, null), 'ok');
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			'an edit landing before the decision → 409 cell_review_stale, for admit and reject',
			async () => {
				const { fixture, author, post } = await setup_pending_post();
				// a pending post's edits are its author's, direct: the revision moves
				const edited = expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_update',
						{ cell_id: post.cell.id, data: { label: 'edited' } },
						author.create_session_headers()
					),
					CellUpdateOutput
				);
				assert.strictEqual(edited.cell.revision, 1, 'a content write moves the revision');
				assert.strictEqual(edited.proposal, undefined, 'a pending post is edited directly');
				for (const verdict of ['admit', 'reject'] as const) {
					const stale = await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_review',
						{ cell_id: post.cell.id, verdict, expected_revision: 0 },
						fixture.create_session_headers()
					);
					assert.strictEqual(stale.error?.code, JSONRPC_ERROR_CODES.conflict, verdict);
					assert.strictEqual(error_reason(stale), 'cell_review_stale', verdict);
				}
				const admitted = expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_review',
						{ cell_id: post.cell.id, verdict: 'admit', expected_revision: 1, reason: '  ok  ' },
						fixture.create_session_headers()
					),
					CellReviewOutput
				).cell;
				assert.ok(admitted, 'the reviewer reads the cell');
				assert.strictEqual(admitted.review_state, 'admitted');
				assert.strictEqual(admitted.revision, 1, 'a decision moves no revision');
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			"cell_review_list: the reviewer sees who decided, the author doesn't; reasons trimmed",
			async () => {
				const { fixture, root_owner, author, post } = await setup_stewarded_post();
				const steward_h = root_owner.create_session_headers();
				expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_review',
						{ cell_id: post.cell.id, verdict: 'admit', expected_revision: 0, reason: '  fine  ' },
						steward_h
					),
					CellReviewOutput
				);
				const as_reviewer = expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_review_list',
						{ cell_id: post.cell.id },
						steward_h
					),
					CellReviewListOutput
				).decisions;
				assert.strictEqual(as_reviewer.length, 1);
				assert.strictEqual(as_reviewer[0]!.verdict, 'admit');
				assert.strictEqual(as_reviewer[0]!.reason, 'fine');
				assert.strictEqual(as_reviewer[0]!.proposal_id, null);
				assert.strictEqual(as_reviewer[0]!.decided_revision, 0);
				assert.strictEqual(as_reviewer[0]!.decided_by, root_owner.actor.id);
				const as_author = expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_review_list',
						{ cell_id: post.cell.id },
						author.create_session_headers()
					),
					CellReviewListOutput
				).decisions;
				assert.strictEqual(as_author.length, 1, 'the owner reads the decisions');
				assert.strictEqual(as_author[0]!.reason, 'fine');
				assert.strictEqual(as_author[0]!.decided_by, null, 'the reviewer stays pseudonymous');
				const stranger = await fixture.create_account({ username: 'review_list_stranger' });
				await set_visibility(fixture, author.create_session_headers(), post.cell.id, 'private');
				assert.strictEqual(
					await outcome(
						fixture,
						'cell_review_list',
						{ cell_id: post.cell.id },
						stranger.create_session_headers()
					),
					'cell_not_found'
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			'a non-admin root owner takes down an admitted post its author narrowed to private',
			async () => {
				const { fixture, root_owner, author, post } = await setup_stewarded_post();
				const steward_h = root_owner.create_session_headers();
				await review_output(fixture, post.cell.id, 'admit', steward_h);
				await set_visibility(fixture, author.create_session_headers(), post.cell.id, 'private');
				// the reads keep the steward rule: an admitted private post is not the root owner's to read
				assert.strictEqual(
					await outcome(fixture, 'cell_get', { id: post.cell.id }, steward_h),
					'cell_not_found'
				);
				// the review authority reaches it
				const taken_down = await review(fixture, post.cell.id, 'reject', steward_h);
				assert.strictEqual(taken_down.review_state, 'rejected');
				assert.strictEqual(taken_down.visibility, 'private');
			}
		);
	});
};
