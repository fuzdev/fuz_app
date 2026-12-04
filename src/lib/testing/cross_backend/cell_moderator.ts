import '../assert_dev_env.ts';

/**
 * Cross-backend parity suite for **scoped moderators** — an active grant of a
 * `scope_authority: 'moderator'` role (`SPINE_MODERATOR_ROLE`) scoped to a
 * `space` root reviews the contributions under it — over the directory-model
 * test authorizer both spines mount (`test_cell_gated_create_authorize.ts`),
 * the sibling of `describe_cell_review_cross_tests` in `cell_review.ts` and
 * `describe_cell_proposal_cross_tests` in `cell_proposal.ts`. The cases are
 * listed on `describe_cell_moderator_cross_tests`.
 *
 * @module
 */

import { describe, assert } from 'vitest';

import {
	CellCreateOutput,
	CellGetOutput,
	CellListOutput,
	CellProposalListOutput,
	CellProposalReviewOutput,
	CellReviewListOutput,
	CellReviewOutput,
	CellUpdateOutput,
	ERROR_CELL_NOT_FOUND,
	ERROR_CELL_POLICY_MANAGE_ONLY,
	ERROR_CELL_REVIEW_FORBIDDEN,
	ERROR_CELL_REVIEW_OWN_CONTRIBUTION,
	type CellJson
} from '../../auth/cell_action_specs.ts';
import type { CellProposalJson } from '../../auth/cell_proposal_schema.ts';
import { CellGrantCreateOutput } from '../../auth/cell_grant_action_specs.ts';
import { CellAuditListOutput } from '../../auth/cell_audit_action_specs.ts';
import { AdminAccountListOutput } from '../../auth/admin_action_specs.ts';
import {
	ERROR_ROLE_GRANT_SCOPE_KIND_NOT_APPLICABLE,
	RoleGrantAssignOutput
} from '../../auth/role_grant_offer_action_specs.ts';
import { requires, test_if } from './capabilities.ts';
import { cross_rpc_call, error_reason, expect_output } from './cross_rpc.ts';
import { cross_put_fact } from './fact_serving.ts';
import type { RpcPathCapabilityGatedCrossSuiteOptions } from './setup.ts';
import {
	SPINE_MODERATOR_ROLE,
	SPINE_RPC_PATH,
	SPINE_SCOPE_KIND
} from './spine_surface_constants.ts';
import {
	PARTICIPATION_ROLE,
	SPACE_CELL_KIND,
	TEST_SPACE_POLICY
} from './test_cell_gated_create_authorize.ts';

/**
 * What a manage-tier verb (`cell_grant_create`, a visibility write,
 * `cell_delete`, `cell_audit_list`) answers a caller who can't manage the
 * cell: the 404 mask, the same to a moderator who reads the cell as to a
 * stranger. `cell_policy_set` is the exception, answering 403
 * `cell_policy_manage_only`.
 */
const MANAGE_MASK = { status: 404, reason: ERROR_CELL_NOT_FOUND } as const;

/**
 * Cross-backend parity for **scoped moderators**. Builds an admin-owned public
 * `space` root (`TEST_SPACE_POLICY`: `post` reviewed), a `participant` author,
 * and a `participant` moderator granted `SPINE_MODERATOR_ROLE` at the root
 * through `role_grant_assign` — the production grant path on both spines —
 * then proves both spines agree that the moderator:
 *
 * - **decides contributions** — admits one pending post (the output omits
 *   the admitted private post, review authority being no read) and rejects
 *   another (the rejected post is the steward's to read, so it's returned).
 * - **decides a proposal, and sees who decided** — admits an author's staged
 *   edit of an admitted post, applying it; `cell_review_list` names the
 *   moderator and the root owner as `decided_by` to the moderator, and no
 *   one to the author.
 * - **lists both review queues of its root only** — `cell_list`'s pending
 *   queue and `cell_proposal_list`, a pending post and a proposal under
 *   another space left out; a stranger lists none.
 * - **holds no manage power** — `cell_policy_set` on the root (403
 *   `cell_policy_manage_only`); a cell grant, a visibility write, a
 *   `cell_delete` and `cell_audit_list` each answer the 404
 *   `cell_not_found` mask, as to a stranger, on a pending post it reads
 *   too, and so does a `cell_delete` of its root.
 * - **decides nothing its own account authored** — 403
 *   `cell_review_own_contribution` on its own pending post, on its own
 *   proposal, and on another author's proposal on its post; the root
 *   manager decides the post and the other author's proposal. Its own
 *   post's `cell_audit_list` names that post's reviewer to it.
 * - **another space's moderator is a stranger here** — every read and
 *   verdict answers it what a stranger gets (the 404 mask on a pending post,
 *   403 `cell_review_forbidden` on a visible one), and its queues are empty.
 * - **confers nothing past its grant** — a revoked grant answers as a
 *   stranger; a global `role_grant_assign` or offer of the role is refused
 *   400 `role_grant_scope_kind_not_applicable`.
 * - **the space's delete revokes the grant** — a `cell_delete` of the root
 *   tears its scope down: the grant there leaves the account's active
 *   grants and its pending post the moderator's queue, while a grant at a
 *   live space stays; `admin_account_list.grantable_roles` leaves the role
 *   out.
 * - **reads a pending post's fact** (with `capabilities.fact_serving`) — the
 *   cell fact route serves the moderator the bytes, and 404s a stranger and
 *   another space's moderator.
 *
 * Gated on `capabilities.cell_gated_create` — nothing is pending without the
 * test authorizer. The in-process cases, the multi-actor and expired-grant
 * ones among them, are `auth/cell_moderator.db.test.ts`.
 */
export const describe_cell_moderator_cross_tests = (
	options: RpcPathCapabilityGatedCrossSuiteOptions
): void => {
	const { setup_test, capabilities } = options;
	const rpc_path = options.rpc_path ?? SPINE_RPC_PATH;

	type Fixture = Awaited<ReturnType<typeof setup_test>>;
	type Account = Awaited<ReturnType<Fixture['create_account']>>;
	type Headers = Record<string, string>;

	const call = (fixture: Fixture, method: string, params: Record<string, unknown>, h: Headers) =>
		cross_rpc_call(fixture.transport, rpc_path, method, params, h);

	/** `'ok'`, or `{status, reason}` of the refusal — what two callers compare on. */
	const outcome = async (
		fixture: Fixture,
		method: string,
		params: Record<string, unknown>,
		h: Headers
	): Promise<unknown> => {
		const r = await call(fixture, method, params, h);
		return r.ok ? 'ok' : { status: r.status, reason: error_reason(r) };
	};

	/** An admin-owned public `space` root under `TEST_SPACE_POLICY`. */
	const create_space = async (fixture: Fixture): Promise<CellJson> =>
		expect_output(
			await call(
				fixture,
				'cell_create',
				{ kind: SPACE_CELL_KIND, data: {}, policy: TEST_SPACE_POLICY, visibility: 'public' },
				fixture.create_session_headers()
			),
			CellCreateOutput
		).cell;

	/** Grant `SPINE_MODERATOR_ROLE` at `root_id` as the keeper, returning the grant's id. */
	const assign_moderator = async (
		fixture: Fixture,
		who: Account,
		root_id: string
	): Promise<string> => {
		const assigned = await call(
			fixture,
			'role_grant_assign',
			{
				to_account_id: who.account.id,
				role: SPINE_MODERATOR_ROLE,
				scope_kind: SPINE_SCOPE_KIND,
				scope_id: root_id
			},
			fixture.create_session_headers()
		);
		return expect_output(assigned, RoleGrantAssignOutput).role_grant_id;
	};

	/** A participant account, which the space policy lets post. */
	const create_participant = (fixture: Fixture, username: string): Promise<Account> =>
		fixture.create_account({ username, roles: [PARTICIPATION_ROLE] });

	const setup = async () => {
		const fixture = await setup_test();
		const root = await create_space(fixture);
		const other_root = await create_space(fixture);
		const author = await create_participant(fixture, 'modr_author');
		const moderator = await create_participant(fixture, 'modr_moderator');
		const stranger = await fixture.create_account({ username: 'modr_stranger' });
		const grant_id = await assign_moderator(fixture, moderator, root.id);
		return { fixture, root, other_root, author, moderator, stranger, grant_id };
	};

	/** A pending post by `who` under `root_id`, private unless `visibility` says. */
	const pending_post = async (
		fixture: Fixture,
		who: Account,
		root_id: string,
		data: Record<string, unknown> = {},
		visibility: 'public' | 'private' = 'private'
	): Promise<CellJson> => {
		const post = expect_output(
			await call(
				fixture,
				'cell_create',
				{ kind: 'post', data, parent_id: root_id, visibility },
				who.create_session_headers()
			),
			CellCreateOutput
		).cell;
		assert.strictEqual(post.review_state, 'pending', 'the space policy reviews a post');
		return post;
	};

	const review = (
		fixture: Fixture,
		who: Account | Fixture,
		cell_id: string,
		verdict: 'admit' | 'reject',
		expected_revision = 0
	) =>
		call(
			fixture,
			'cell_review',
			{ cell_id, verdict, expected_revision },
			who.create_session_headers()
		);

	/** A public post by `who` under `root_id`, admitted by the keeper (the root's manager). */
	const admitted_post = async (
		fixture: Fixture,
		who: Account,
		root_id: string
	): Promise<CellJson> => {
		const post = await pending_post(fixture, who, root_id, { label: 'v0' }, 'public');
		expect_output(await review(fixture, fixture, post.id, 'admit'), CellReviewOutput);
		return post;
	};

	/** Stage an edit of an admitted post by `who`, returning the proposal. */
	const stage = async (
		fixture: Fixture,
		who: Account,
		cell_id: string,
		label: string
	): Promise<CellProposalJson> => {
		const res = expect_output(
			await call(
				fixture,
				'cell_update',
				{ cell_id, data: { label } },
				who.create_session_headers()
			),
			CellUpdateOutput
		);
		assert.ok(res.proposal, 'the edit is staged');
		return res.proposal;
	};

	const review_proposal = (
		fixture: Fixture,
		who: Account | Fixture,
		proposal: CellProposalJson,
		verdict: 'admit' | 'reject' = 'admit'
	) =>
		call(
			fixture,
			'cell_proposal_review',
			{ proposal_id: proposal.id, verdict, expected_revision: proposal.revision },
			who.create_session_headers()
		);

	/** The ids `cell_list`'s pending review queue answers `who`. */
	const queue = async (fixture: Fixture, who: Account): Promise<Array<string>> =>
		expect_output(
			await call(fixture, 'cell_list', { review_state: 'pending' }, who.create_session_headers()),
			CellListOutput
		).cells.map((c) => c.id);

	/** The ids of the open proposals `cell_proposal_list` answers `who`. */
	const proposals = async (fixture: Fixture, who: Account): Promise<Array<string>> =>
		expect_output(
			await call(fixture, 'cell_proposal_list', {}, who.create_session_headers()),
			CellProposalListOutput
		).proposals.map((p) => p.id);

	const assert_refused = (
		res: Awaited<ReturnType<typeof call>>,
		status: number,
		reason: string,
		label: string
	): void => {
		assert.ok(!res.ok, `${label}: admitted`);
		assert.strictEqual(res.status, status, label);
		assert.strictEqual(error_reason(res), reason, label);
	};

	describe('cell moderator (parity)', () => {
		test_if(
			requires(capabilities, ['cell_gated_create']),
			'a moderator admits one pending post and rejects another',
			async () => {
				const { fixture, root, author, moderator } = await setup();
				const first = await pending_post(fixture, author, root.id);
				const second = await pending_post(fixture, author, root.id);

				const admitted = expect_output(
					await review(fixture, moderator, first.id, 'admit'),
					CellReviewOutput
				);
				assert.strictEqual(admitted.cell, undefined, 'review authority is no read');
				const rejected = expect_output(
					await review(fixture, moderator, second.id, 'reject'),
					CellReviewOutput
				);
				assert.strictEqual(rejected.cell?.review_state, 'rejected', 'a steward reads it');

				const states = await Promise.all(
					[first.id, second.id].map(async (id) => {
						const got = await call(fixture, 'cell_get', { id }, fixture.create_session_headers());
						return expect_output(got, CellGetOutput).cell.review_state;
					})
				);
				assert.deepStrictEqual(states, ['admitted', 'rejected']);
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			'a moderator decides a proposal and sees decided_by; the author sees none',
			async () => {
				const { fixture, author, moderator, root } = await setup();
				const post = await admitted_post(fixture, author, root.id);
				const proposal = await stage(fixture, author, post.id, 'edited');
				const decided = expect_output(
					await review_proposal(fixture, moderator, proposal),
					CellProposalReviewOutput
				);
				assert.strictEqual(decided.proposal.state, 'applied');
				assert.deepStrictEqual(decided.cell?.data, { label: 'edited' }, 'a public post reads');

				const as_moderator = expect_output(
					await call(
						fixture,
						'cell_review_list',
						{ cell_id: post.id },
						moderator.create_session_headers()
					),
					CellReviewListOutput
				);
				assert.sameMembers(
					as_moderator.decisions.map((d) => d.decided_by),
					[moderator.actor.id, fixture.actor.id],
					"the moderator sees its decision and the root manager's, named"
				);
				const as_author = expect_output(
					await call(
						fixture,
						'cell_review_list',
						{ cell_id: post.id },
						author.create_session_headers()
					),
					CellReviewListOutput
				);
				assert.strictEqual(as_author.decisions.length, 2);
				assert.ok(
					as_author.decisions.every((d) => d.decided_by === null),
					'reviewers stay pseudonymous to the author'
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			"a moderator lists both review queues of its root, and no other space's",
			async () => {
				const { fixture, root, other_root, author, moderator, stranger } = await setup();
				const pending = await pending_post(fixture, author, root.id);
				await pending_post(fixture, author, other_root.id);
				const post = await admitted_post(fixture, author, root.id);
				const proposal = await stage(fixture, author, post.id, 'queued');
				const other_post = await admitted_post(fixture, author, other_root.id);
				await stage(fixture, author, other_post.id, 'elsewhere');

				assert.deepStrictEqual(await queue(fixture, moderator), [pending.id], 'review queue');
				assert.deepStrictEqual(await proposals(fixture, moderator), [proposal.id], 'proposals');
				assert.deepStrictEqual(await queue(fixture, stranger), [], 'a stranger: no queue');
				assert.deepStrictEqual(await proposals(fixture, stranger), [], 'a stranger: none');
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			'a moderator holds no manage power: policy, grants, visibility, delete, audit',
			async () => {
				const { fixture, root, author, moderator, stranger } = await setup();
				const post = await pending_post(fixture, author, root.id);
				const visible = await admitted_post(fixture, author, root.id);

				assert_refused(
					await call(
						fixture,
						'cell_policy_set',
						{ cell_id: root.id, policy: null },
						moderator.create_session_headers()
					),
					403,
					ERROR_CELL_POLICY_MANAGE_ONLY,
					'policy set on the root'
				);

				// each manage verb masks the cell from the moderator — as from a
				// stranger on the visible post, and on the pending one it reads
				const manage_calls = (cell_id: string): Array<[string, Record<string, unknown>]> => [
					[
						'cell_grant_create',
						{ cell_id, level: 'viewer', principal: { kind: 'actor', actor_id: stranger.actor.id } }
					],
					['cell_update', { cell_id, visibility: 'private' }],
					['cell_delete', { cell_id }],
					['cell_audit_list', { cell_id }]
				];
				for (const [method, params] of manage_calls(visible.id)) {
					const as_moderator = await outcome(
						fixture,
						method,
						params,
						moderator.create_session_headers()
					);
					assert.deepStrictEqual(as_moderator, MANAGE_MASK, `${method}: the moderator`);
					assert.deepStrictEqual(
						as_moderator,
						await outcome(fixture, method, params, stranger.create_session_headers()),
						`${method}: the moderator answers as a stranger`
					);
				}
				for (const [method, params] of manage_calls(post.id)) {
					assert.deepStrictEqual(
						await outcome(fixture, method, params, moderator.create_session_headers()),
						MANAGE_MASK,
						`${method} on a pending post it reads`
					);
				}
				assert.deepStrictEqual(
					await outcome(
						fixture,
						'cell_delete',
						{ cell_id: root.id },
						moderator.create_session_headers()
					),
					MANAGE_MASK,
					'cell_delete of its root'
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			'a moderator decides nothing its account authored: 403 cell_review_own_contribution',
			async () => {
				const { fixture, root, author, moderator } = await setup();
				const own = await pending_post(fixture, moderator, root.id);
				assert_refused(
					await review(fixture, moderator, own.id, 'admit'),
					403,
					ERROR_CELL_REVIEW_OWN_CONTRIBUTION,
					'its own post'
				);
				expect_output(await review(fixture, fixture, own.id, 'reject'), CellReviewOutput);

				// its own edits are still reviewed, and not by itself
				const own_post = await admitted_post(fixture, moderator, root.id);
				// the timeline is its owner's to read, and names the reviewer to a moderator
				const own_audit = expect_output(
					await call(
						fixture,
						'cell_audit_list',
						{ cell_id: own_post.id },
						moderator.create_session_headers()
					),
					CellAuditListOutput
				);
				assert.deepStrictEqual(
					own_audit.events.filter((e) => e.event_type === 'cell_review').map((e) => e.actor_id),
					[fixture.actor.id],
					'the moderator sees who reviewed its post'
				);
				const own_proposal = await stage(fixture, moderator, own_post.id, 'mine');
				assert_refused(
					await review_proposal(fixture, moderator, own_proposal),
					403,
					ERROR_CELL_REVIEW_OWN_CONTRIBUTION,
					'its own proposal'
				);

				// another author's proposal on the moderator's post
				expect_output(
					await call(
						fixture,
						'cell_grant_create',
						{
							cell_id: own_post.id,
							level: 'editor',
							principal: { kind: 'actor', actor_id: author.actor.id }
						},
						moderator.create_session_headers()
					),
					CellGrantCreateOutput
				);
				const theirs = await stage(fixture, author, own_post.id, 'theirs');
				assert_refused(
					await review_proposal(fixture, moderator, theirs, 'reject'),
					403,
					ERROR_CELL_REVIEW_OWN_CONTRIBUTION,
					"another author's proposal on its post"
				);
				const by_manager = expect_output(
					await review_proposal(fixture, fixture, theirs, 'reject'),
					CellProposalReviewOutput
				);
				assert.strictEqual(by_manager.proposal.state, 'rejected', 'the root manager decides it');
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			"another space's moderator gets a stranger's answers",
			async () => {
				const { fixture, root, other_root, author, moderator, stranger } = await setup();
				const elsewhere = await fixture.create_account({ username: 'modr_elsewhere' });
				await assign_moderator(fixture, elsewhere, other_root.id);
				const post = await pending_post(fixture, author, root.id);
				const visible = await admitted_post(fixture, author, root.id);
				const proposal = await stage(fixture, author, visible.id, 'queued');

				// reads of the pending post, which the root's own moderator passes
				const reads: Array<[string, Record<string, unknown>]> = [
					['cell_get', { id: post.id }],
					['cell_review_list', { cell_id: post.id }]
				];
				for (const [method, params] of reads) {
					assert.strictEqual(
						await outcome(fixture, method, params, moderator.create_session_headers()),
						'ok',
						`${method}: the root's moderator`
					);
				}
				const probes: Array<[string, Record<string, unknown>]> = [
					...reads,
					['cell_review', { cell_id: post.id, verdict: 'admit', expected_revision: 0 }],
					['cell_review', { cell_id: visible.id, verdict: 'reject', expected_revision: 0 }],
					[
						'cell_proposal_review',
						{ proposal_id: proposal.id, verdict: 'admit', expected_revision: proposal.revision }
					]
				];
				for (const [method, params] of probes) {
					assert.deepStrictEqual(
						await outcome(fixture, method, params, elsewhere.create_session_headers()),
						await outcome(fixture, method, params, stranger.create_session_headers()),
						`${method} ${JSON.stringify(params)}`
					);
				}
				assert_refused(
					await review(fixture, elsewhere, visible.id, 'reject'),
					403,
					ERROR_CELL_REVIEW_FORBIDDEN,
					'a visible post'
				);
				assert.deepStrictEqual(await queue(fixture, elsewhere), [], 'review queue');
				assert.deepStrictEqual(await proposals(fixture, elsewhere), [], 'proposals');
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			'a revoked grant confers nothing; a global grant or offer of the role is refused',
			async () => {
				const { fixture, root, author, moderator, stranger, grant_id } = await setup();
				const post = await pending_post(fixture, author, root.id);
				assert.strictEqual(
					await outcome(fixture, 'cell_get', { id: post.id }, moderator.create_session_headers()),
					'ok',
					'the live grant reads the pending post'
				);
				const revoked = await call(
					fixture,
					'role_grant_revoke',
					{ actor_id: moderator.actor.id, role_grant_id: grant_id },
					fixture.create_session_headers()
				);
				assert.ok(revoked.ok, JSON.stringify(revoked));

				const verdict = { cell_id: post.id, verdict: 'admit', expected_revision: 0 };
				assert.deepStrictEqual(
					await outcome(fixture, 'cell_review', verdict, moderator.create_session_headers()),
					await outcome(fixture, 'cell_review', verdict, stranger.create_session_headers()),
					'a revoked moderator reviews as a stranger'
				);
				assert.deepStrictEqual(await queue(fixture, moderator), [], 'review queue');

				assert_refused(
					await call(
						fixture,
						'role_grant_assign',
						{ to_account_id: stranger.account.id, role: SPINE_MODERATOR_ROLE },
						fixture.create_session_headers()
					),
					400,
					ERROR_ROLE_GRANT_SCOPE_KIND_NOT_APPLICABLE,
					'a global assign'
				);
				assert_refused(
					await call(
						fixture,
						'role_grant_offer_create',
						{ to_account_id: stranger.account.id, role: SPINE_MODERATOR_ROLE },
						fixture.create_session_headers()
					),
					400,
					ERROR_ROLE_GRANT_SCOPE_KIND_NOT_APPLICABLE,
					'a global offer'
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			"deleting the space revokes its moderator's grant",
			async () => {
				const { fixture, root, other_root, author, moderator, grant_id } = await setup();
				const live_grant_id = await assign_moderator(fixture, moderator, other_root.id);
				const torn_pending = await pending_post(fixture, author, root.id);
				const live_pending = await pending_post(fixture, author, other_root.id);
				assert.sameMembers(
					await queue(fixture, moderator),
					[torn_pending.id, live_pending.id],
					'both spaces queue before the delete'
				);

				const deleted = await call(
					fixture,
					'cell_delete',
					{ cell_id: root.id },
					fixture.create_session_headers()
				);
				assert.ok(deleted.ok, `cell_delete of the space failed: ${JSON.stringify(deleted)}`);

				const listed = expect_output(
					await call(fixture, 'admin_account_list', {}, fixture.create_session_headers()),
					AdminAccountListOutput
				);
				assert.notInclude(
					listed.grantable_roles,
					SPINE_MODERATOR_ROLE,
					'a scoped-only role is not offered globally'
				);
				const entry = listed.accounts.find((a) => a.account.id === moderator.account.id);
				assert.ok(entry, 'the moderator is listed');
				const active: Array<string> = entry.role_grants.map((g) => g.id);
				assert.ok(!active.includes(grant_id), 'the grant at the deleted space is revoked');
				assert.ok(active.includes(live_grant_id), 'the grant at the live space stays');
				assert.deepStrictEqual(
					await queue(fixture, moderator),
					[live_pending.id],
					'only the live space queues'
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create', 'fact_serving']),
			"a moderator fetches a pending post's fact; a stranger and another space's moderator 404",
			async () => {
				const { fixture, root, other_root, author, moderator, stranger } = await setup();
				const elsewhere = await fixture.create_account({ username: 'modr_fact_elsewhere' });
				await assign_moderator(fixture, elsewhere, other_root.id);
				const content = 'moderated-post-fact';
				const hash = await cross_put_fact(fixture, rpc_path, {
					content,
					holder: author.actor.id
				});
				const post = await pending_post(fixture, author, root.id, { cover: hash });
				const path = `/api/cells/${post.id}/facts/${hash}`;
				const fetch_fact = async (who: Account) => {
					const res = await fixture.transport(path, {
						method: 'GET',
						headers: who.create_session_headers()
					});
					return { status: res.status, text: await res.text() };
				};
				assert.deepStrictEqual(await fetch_fact(moderator), { status: 200, text: content });
				assert.strictEqual((await fetch_fact(stranger)).status, 404, 'a stranger');
				assert.strictEqual((await fetch_fact(elsewhere)).status, 404, "another space's moderator");
			}
		);
	});
};
