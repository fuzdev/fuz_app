/**
 * A moderator of a root — an active grant of a `scope_authority: 'moderator'`
 * role scoped to it — reviews the contributions under it: decides them and
 * their proposals, reads pending and rejected ones (the steward arm, the
 * fact route included), lists both review queues and sees `decided_by`. It
 * holds no manage power, and decides nothing its own account authored (403
 * `cell_review_own_contribution`). A grant at another root, a global grant
 * row, and a revoked or expired grant confer nothing. Twin of the Rust
 * `fuz_cell_actions/tests/cell_moderator.rs`.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import {
	cell_create_action_spec,
	cell_delete_action_spec,
	cell_get_action_spec,
	cell_list_action_spec,
	cell_policy_set_action_spec,
	cell_proposal_list_action_spec,
	cell_proposal_review_action_spec,
	cell_review_action_spec,
	cell_review_list_action_spec,
	cell_update_action_spec,
	ERROR_CELL_POLICY_MANAGE_ONLY,
	ERROR_CELL_REVIEW_FORBIDDEN,
	ERROR_CELL_REVIEW_OWN_CONTRIBUTION,
	type CellJson
} from '#lib/auth/cell_action_specs.ts';
import { cell_grant_create_action_spec } from '#lib/auth/cell_grant_action_specs.ts';
import { cell_audit_list_action_spec } from '#lib/auth/cell_audit_action_specs.ts';
import type { CellContributionAuthorize } from '#lib/auth/cell_contribution_authorize.ts';
import type { CellProposalJson, CellReviewVerdict } from '#lib/auth/cell_proposal_schema.ts';
import { create_role_registry } from '#lib/auth/role_schema.ts';
import { create_scope_kind_registry } from '#lib/auth/scope_kind_schema.ts';
import { create_cell_scope_kind } from '#lib/auth/grant_scope.ts';
import { query_create_role_grant } from '#lib/auth/role_grant_queries.ts';
import { query_cell_create } from '#lib/db/cell_queries.ts';
import { PgFactStore } from '#lib/db/fact_store.ts';
import { create_test_extra_actor } from '#lib/testing/db_entities.ts';
import { TEST_ORIGIN } from '#lib/testing/test_origin.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';
import type { TestApp, TestAccount } from '#lib/testing/test_app.ts';
import { create_cell_test_app, call } from './cell_test_helpers.ts';
import { error_reason } from './rpc_test_helpers.ts';
import { describe_db } from '../cell_db_fixture.ts';

const GATED = 'post';
const ROOT_KIND = 'forum';
const MODERATOR_ROLE = 'moderator';
const SCOPE_KIND = 'space';

const roles = create_role_registry(
	[
		{ name: 'member' },
		{
			name: MODERATOR_ROLE,
			scope_authority: 'moderator',
			applicable_scope_kinds: [SCOPE_KIND]
		}
	],
	{ scope_kinds: create_scope_kind_registry({ [SCOPE_KIND]: create_cell_scope_kind(ROOT_KIND) }) }
);

/** A `post` under a root is reviewed on create and on edit; anything else is open. */
const authorizer: CellContributionAuthorize = {
	authorize: (_auth, input) =>
		input.root_id !== null && input.kind === GATED
			? { allow: true, review_required: true }
			: { allow: true, review_required: false },
	validate_policy: () => undefined
};

describe_db('cell moderator', (get_db) => {
	const setup = async () => {
		const app = await create_cell_test_app(get_db, { authorize_contribution: authorizer, roles });
		const root_owner = await app.create_account({ username: 'modr_root_owner' });
		const author = await app.create_account({ username: 'modr_author' });
		const moderator = await app.create_account({ username: 'modr_moderator' });
		const stranger = await app.create_account({ username: 'modr_stranger' });
		const root = await create(app, root_owner, { kind: ROOT_KIND, visibility: 'public' });
		const other_root = await create(app, root_owner, { kind: ROOT_KIND, visibility: 'public' });
		await grant_moderator(moderator, root.id);
		return { app, root_owner, author, moderator, stranger, root, other_root };
	};

	const grant_moderator = async (who: TestAccount, scope_id: Uuid | null): Promise<{ id: Uuid }> =>
		query_create_role_grant(
			{ db: get_db() },
			{
				actor_id: who.actor.id,
				role: MODERATOR_ROLE,
				scope_kind: scope_id === null ? null : SCOPE_KIND,
				scope_id,
				granted_by: null
			}
		);

	const create = async (
		app: TestApp,
		who: TestAccount,
		params: { kind: string; visibility?: 'public' | 'private'; parent_id?: Uuid }
	): Promise<CellJson> => {
		const res = await call(
			app,
			cell_create_action_spec,
			{ data: {}, ...params },
			who.create_session_headers()
		);
		assert.ok(res.ok, JSON.stringify(res));
		return res.result.cell;
	};

	/** A private pending post by `who` under `root`. */
	const pending_post = async (app: TestApp, who: TestAccount, root: Uuid): Promise<CellJson> => {
		const post = await create(app, who, { kind: GATED, parent_id: root, visibility: 'private' });
		assert.strictEqual(post.review_state, 'pending');
		return post;
	};

	const review = (
		app: TestApp,
		who: TestAccount,
		cell_id: Uuid,
		verdict: CellReviewVerdict,
		expected_revision = 0
	) =>
		call(
			app,
			cell_review_action_spec,
			{ cell_id, verdict, expected_revision },
			who.create_session_headers()
		);

	/** A public post by `who` under `root`, admitted by the root owner. */
	const admitted_post = async (
		app: TestApp,
		who: TestAccount,
		root_owner: TestAccount,
		root: Uuid
	): Promise<CellJson> => {
		const post = await create(app, who, { kind: GATED, parent_id: root, visibility: 'public' });
		const res = await review(app, root_owner, post.id, 'admit');
		assert.ok(res.ok, JSON.stringify(res));
		return post;
	};

	/** Stage an edit of an admitted post by `who`, returning the proposal. */
	const stage = async (
		app: TestApp,
		who: TestAccount,
		cell_id: Uuid,
		label: string
	): Promise<CellProposalJson> => {
		const res = await call(
			app,
			cell_update_action_spec,
			{ cell_id, data: { label } },
			who.create_session_headers()
		);
		assert.ok(res.ok, JSON.stringify(res));
		assert.ok(res.result.proposal, 'the edit is staged');
		return res.result.proposal;
	};

	const review_proposal = (
		app: TestApp,
		who: TestAccount,
		proposal: CellProposalJson,
		verdict: CellReviewVerdict = 'admit'
	) =>
		call(
			app,
			cell_proposal_review_action_spec,
			{ proposal_id: proposal.id, verdict, expected_revision: proposal.revision },
			who.create_session_headers()
		);

	/** The ids `cell_list`'s pending review queue answers `who`. */
	const queue = async (app: TestApp, who: TestAccount): Promise<Array<Uuid>> => {
		const res = await call(
			app,
			cell_list_action_spec,
			{ review_state: 'pending' },
			who.create_session_headers()
		);
		assert.ok(res.ok, JSON.stringify(res));
		return res.result.cells.map((c) => c.id);
	};

	/** The ids of the open proposals `cell_proposal_list` answers `who`. */
	const proposals = async (app: TestApp, who: TestAccount): Promise<Array<Uuid>> => {
		const res = await call(app, cell_proposal_list_action_spec, {}, who.create_session_headers());
		assert.ok(res.ok, JSON.stringify(res));
		return res.result.proposals.map((p) => p.id);
	};

	const assert_refused = (
		res: { ok: boolean; status: number },
		status: number,
		reason: string | undefined,
		label: string
	): void => {
		assert.ok(!res.ok, `${label}: admitted`);
		assert.strictEqual(res.status, status, label);
		assert.strictEqual(error_reason(res as never), reason, label);
	};

	describe('reviews contributions under the root', () => {
		test('admits one pending post and takes another down', async () => {
			const { app, author, moderator, root } = await setup();
			const first = await pending_post(app, author, root.id);
			const second = await pending_post(app, author, root.id);

			const admitted = await review(app, moderator, first.id, 'admit');
			assert.ok(admitted.ok, JSON.stringify(admitted));
			// an admitted private post is no moderator's to read: the output omits it
			assert.strictEqual(admitted.result.cell, undefined, 'review authority is no read');

			const rejected = await review(app, moderator, second.id, 'reject');
			assert.ok(rejected.ok, JSON.stringify(rejected));
			// a rejected post is the steward's to read, the moderator among them
			assert.strictEqual(rejected.result.cell?.review_state, 'rejected');
		});

		test('reads a pending post, and the fact it references', async () => {
			const { app, author, moderator, stranger, root, other_root } = await setup();
			const elsewhere = await app.create_account({ username: 'modr_elsewhere' });
			await grant_moderator(elsewhere, other_root.id);
			const post = await pending_post(app, author, root.id);
			const got = await call(
				app,
				cell_get_action_spec,
				{ id: post.id },
				moderator.create_session_headers()
			);
			assert.ok(got.ok, JSON.stringify(got));
			assert.strictEqual(got.result.cell.id, post.id);
			assert.isFalse(got.result.can_edit, 'a steward edits nothing');
			assert.isFalse(got.result.can_grant, 'a steward manages nothing');
			const masked = await call(
				app,
				cell_get_action_spec,
				{ id: post.id },
				stranger.create_session_headers()
			);
			assert.ok(!masked.ok, 'a stranger is masked');

			const bytes = new TextEncoder().encode('pending post bytes');
			const hash = await new PgFactStore({ deps: { db: get_db() } }).put(bytes, {
				content_type: 'application/octet-stream',
				holder: author.actor.id
			});
			const with_fact = await query_cell_create(
				{ db: get_db() },
				{
					data: { cover: hash },
					kind: GATED,
					visibility: 'private',
					parent_id: root.id,
					root_id: root.id,
					review_state: 'pending',
					created_by: author.actor.id
				}
			);
			const fetch_fact = (who: TestAccount) =>
				app.app.request(`/api/cells/${with_fact.id}/facts/${hash}`, {
					method: 'GET',
					headers: { host: 'localhost:5173', origin: TEST_ORIGIN, ...who.create_session_headers() }
				});
			const served = await fetch_fact(moderator);
			assert.strictEqual(served.status, 200, 'the moderator reads the bytes');
			assert.deepEqual(new Uint8Array(await served.arrayBuffer()), bytes);
			assert.strictEqual((await fetch_fact(stranger)).status, 404, 'a stranger does not');
			assert.strictEqual((await fetch_fact(elsewhere)).status, 404, "another root's moderator");
		});

		test('a root with no owner is moderatable', async () => {
			const { app, author, moderator, root } = await setup();
			const post = await pending_post(app, author, root.id);
			await get_db().query('UPDATE cell SET created_by = NULL WHERE id = $1', [root.id]);
			const res = await review(app, moderator, post.id, 'admit');
			assert.ok(res.ok, JSON.stringify(res));
		});

		test('decides a proposal, and sees who decided', async () => {
			const { app, root_owner, author, moderator, root } = await setup();
			const post = await admitted_post(app, author, root_owner, root.id);
			const proposal = await stage(app, author, post.id, 'edited');
			const res = await review_proposal(app, moderator, proposal);
			assert.ok(res.ok, JSON.stringify(res));
			assert.strictEqual(res.result.proposal.state, 'applied');
			// the post is public and admitted, so the output carries it
			assert.strictEqual(res.result.cell?.data.label, 'edited');

			const as_moderator = await call(
				app,
				cell_review_list_action_spec,
				{ cell_id: post.id },
				moderator.create_session_headers()
			);
			assert.ok(as_moderator.ok, JSON.stringify(as_moderator));
			assert.ok(
				as_moderator.result.decisions.some((d) => d.decided_by === moderator.actor.id),
				'the moderator sees its own decision named'
			);
			assert.ok(
				as_moderator.result.decisions.some((d) => d.decided_by === root_owner.actor.id),
				"and the root owner's"
			);
			const as_author = await call(
				app,
				cell_review_list_action_spec,
				{ cell_id: post.id },
				author.create_session_headers()
			);
			assert.ok(as_author.ok, JSON.stringify(as_author));
			assert.ok(as_author.result.decisions.length > 0);
			assert.ok(
				as_author.result.decisions.every((d) => d.decided_by === null),
				'reviewers stay pseudonymous to the author'
			);
		});

		test('lists both review queues of the root', async () => {
			const { app, root_owner, author, moderator, stranger, root, other_root } = await setup();
			const pending = await pending_post(app, author, root.id);
			const elsewhere = await pending_post(app, author, other_root.id);
			const post = await admitted_post(app, author, root_owner, root.id);
			const proposal = await stage(app, author, post.id, 'queued');

			// a proposal under the other root, which the moderator must not list
			const other_post = await admitted_post(app, author, root_owner, other_root.id);
			const other_proposal = await stage(app, author, other_post.id, 'elsewhere');

			assert.deepEqual(await queue(app, moderator), [pending.id], 'its root only');
			assert.deepEqual(await queue(app, stranger), [], 'a stranger lists none');
			assert.sameMembers(
				await queue(app, author),
				[pending.id, elsewhere.id],
				'the author its own'
			);

			assert.deepEqual(await proposals(app, moderator), [proposal.id], 'its root only');
			assert.deepEqual(await proposals(app, stranger), []);
			assert.sameMembers(await proposals(app, root_owner), [proposal.id, other_proposal.id]);

			// a tombstoned root moderates nothing
			await get_db().query('UPDATE cell SET deleted_at = NOW() WHERE id = $1', [root.id]);
			assert.deepEqual(await queue(app, moderator), [], 'a deleted root: no queue');
			assert.deepEqual(await proposals(app, moderator), [], 'a deleted root: no proposals');
		});

		test('sees the reviewer on its own post in the audit timeline, as no plain author does', async () => {
			const { app, root_owner, author, moderator, root } = await setup();
			const reviewer_on = async (who: TestAccount, cell_id: Uuid) => {
				const res = await call(
					app,
					cell_audit_list_action_spec,
					{ cell_id },
					who.create_session_headers()
				);
				assert.ok(res.ok, JSON.stringify(res));
				const reviews = res.result.events.filter((e) => e.event_type === 'cell_review');
				assert.strictEqual(reviews.length, 1);
				return reviews[0]!.actor_id;
			};
			// the timeline is its owner's to read; the moderator owns this post
			const own = await admitted_post(app, moderator, root_owner, root.id);
			assert.strictEqual(await reviewer_on(moderator, own.id), root_owner.actor.id, 'moderator');
			const theirs = await admitted_post(app, author, root_owner, root.id);
			assert.isNull(await reviewer_on(author, theirs.id), 'a plain author');
		});
	});

	describe('decides nothing its own account authored', () => {
		test('its own contribution', async () => {
			const { app, root_owner, moderator, root } = await setup();
			const own = await pending_post(app, moderator, root.id);
			assert_refused(
				await review(app, moderator, own.id, 'admit'),
				403,
				ERROR_CELL_REVIEW_OWN_CONTRIBUTION,
				'own post'
			);
			// a second actor of the moderator's account is no way around it
			const second = await create_test_extra_actor(get_db(), moderator.account.id, 'modr_alt');
			const by_alt = await query_cell_create(
				{ db: get_db() },
				{
					data: {},
					kind: GATED,
					visibility: 'private',
					parent_id: root.id,
					root_id: root.id,
					review_state: 'pending',
					created_by: second.id
				}
			);
			// acting as the moderator actor, deciding the post its other actor wrote
			assert_refused(
				await call(
					app,
					cell_review_action_spec,
					{
						cell_id: by_alt.id,
						verdict: 'reject',
						expected_revision: 0,
						acting: moderator.actor.id
					},
					moderator.create_session_headers()
				),
				403,
				ERROR_CELL_REVIEW_OWN_CONTRIBUTION,
				"its other actor's post"
			);
			// the root owner, a manager, decides it
			const decided = await review(app, root_owner, own.id, 'admit');
			assert.ok(decided.ok, JSON.stringify(decided));
		});

		test('the refusal precedes the from-state and the revision checks', async () => {
			const { app, root_owner, moderator, root } = await setup();
			const own = await admitted_post(app, moderator, root_owner, root.id);
			// admitting an admitted post would be 400 `cell_not_pending`
			assert_refused(
				await review(app, moderator, own.id, 'admit'),
				403,
				ERROR_CELL_REVIEW_OWN_CONTRIBUTION,
				'admit an admitted own post'
			);
			// a revision the post never had would be 409 `cell_review_stale`
			assert_refused(
				await review(app, moderator, own.id, 'reject', 99),
				403,
				ERROR_CELL_REVIEW_OWN_CONTRIBUTION,
				'reject at a stale revision'
			);
		});

		test('a root owner who also moderates the root decides its own post', async () => {
			const { app, root_owner, root } = await setup();
			await grant_moderator(root_owner, root.id);
			const own = await pending_post(app, root_owner, root.id);
			const decided = await review(app, root_owner, own.id, 'admit');
			assert.ok(decided.ok, JSON.stringify(decided));
		});

		test('the authority follows the acting actor', async () => {
			const { app, author, moderator, root } = await setup();
			const post = await pending_post(app, author, root.id);
			// a sibling actor of the moderator's account holds no grant
			const sibling = await create_test_extra_actor(get_db(), moderator.account.id, 'modr_sib');
			const res = await call(
				app,
				cell_review_action_spec,
				{ cell_id: post.id, verdict: 'admit', expected_revision: 0, acting: sibling.id },
				moderator.create_session_headers()
			);
			assert.ok(!res.ok, 'the sibling decided');
			assert.strictEqual(res.status, 404);
			const as_moderator = await call(
				app,
				cell_review_action_spec,
				{ cell_id: post.id, verdict: 'admit', expected_revision: 0, acting: moderator.actor.id },
				moderator.create_session_headers()
			);
			assert.ok(as_moderator.ok, JSON.stringify(as_moderator));
		});

		test('its own proposal, and another author proposing on its contribution', async () => {
			const { app, root_owner, author, moderator, root } = await setup();
			const own = await admitted_post(app, moderator, root_owner, root.id);
			// own edits are still reviewed
			const own_proposal = await stage(app, moderator, own.id, 'mine');
			assert_refused(
				await review_proposal(app, moderator, own_proposal),
				403,
				ERROR_CELL_REVIEW_OWN_CONTRIBUTION,
				'own proposal'
			);

			const granted = await call(
				app,
				cell_grant_create_action_spec,
				{
					cell_id: own.id,
					level: 'editor',
					principal: { kind: 'actor', actor_id: author.actor.id }
				},
				moderator.create_session_headers()
			);
			assert.ok(granted.ok, JSON.stringify(granted));
			const theirs = await stage(app, author, own.id, 'theirs');
			assert_refused(
				await review_proposal(app, moderator, theirs, 'reject'),
				403,
				ERROR_CELL_REVIEW_OWN_CONTRIBUTION,
				"someone else's proposal on its post"
			);

			const by_owner = await review_proposal(app, root_owner, theirs);
			assert.ok(by_owner.ok, JSON.stringify(by_owner));
		});
	});

	describe('confers nothing past its grant', () => {
		test('another root, a global grant row, a revoked or expired grant', async () => {
			const { app, root_owner, author, root, other_root } = await setup();
			const post = await pending_post(app, author, root.id);
			// an open proposal under the root, for the proposal queue
			const visible = await admitted_post(app, author, root_owner, root.id);
			await stage(app, author, visible.id, 'queued');

			const elsewhere = await app.create_account({ username: 'modr_elsewhere' });
			await grant_moderator(elsewhere, other_root.id);
			const global = await app.create_account({ username: 'modr_global' });
			await grant_moderator(global, null);
			const revoked = await app.create_account({ username: 'modr_revoked' });
			const revoked_grant = await grant_moderator(revoked, root.id);
			await get_db().query(
				`UPDATE role_grant SET revoked_at = NOW(), revoked_by = $2 WHERE id = $1`,
				[revoked_grant.id, root_owner.actor.id]
			);
			const expired = await app.create_account({ username: 'modr_expired' });
			const expired_grant = await grant_moderator(expired, root.id);
			await get_db().query(
				`UPDATE role_grant SET created_at = NOW() - INTERVAL '2 hours', expires_at = NOW() - INTERVAL '1 hour' WHERE id = $1`,
				[expired_grant.id]
			);

			for (const [label, who] of [
				['another root', elsewhere],
				['a global grant row', global],
				['a revoked grant', revoked],
				['an expired grant', expired]
			] as const) {
				// the pending post is unreadable to them, so the review masks
				const res = await review(app, who, post.id, 'admit');
				assert.ok(!res.ok, `${label}: decided`);
				assert.strictEqual(res.status, 404, label);
				const got = await call(
					app,
					cell_get_action_spec,
					{ id: post.id },
					who.create_session_headers()
				);
				assert.ok(!got.ok, `${label}: read`);
				// the grants come through the request's loader, and neither queue
				// lists the root's pending post or proposal
				assert.deepEqual(await queue(app, who), [], `${label}: review queue`);
				assert.deepEqual(await proposals(app, who), [], `${label}: proposal queue`);
			}

			// a public admitted post they read: the review answers 403
			assert_refused(
				await review(app, elsewhere, visible.id, 'reject'),
				403,
				ERROR_CELL_REVIEW_FORBIDDEN,
				'another root, a visible post'
			);
		});

		test('no manage power: policy, grants, delete, the audit timeline', async () => {
			const { app, author, moderator, root } = await setup();
			const post = await pending_post(app, author, root.id);
			const headers = moderator.create_session_headers();

			assert_refused(
				await call(app, cell_policy_set_action_spec, { cell_id: root.id, policy: null }, headers),
				403,
				ERROR_CELL_POLICY_MANAGE_ONLY,
				'policy set'
			);
			const grant = await call(
				app,
				cell_grant_create_action_spec,
				{
					cell_id: post.id,
					level: 'viewer',
					principal: { kind: 'actor', actor_id: moderator.actor.id }
				},
				headers
			);
			assert.ok(!grant.ok, 'grant create');
			const deleted = await call(app, cell_delete_action_spec, { cell_id: post.id }, headers);
			assert.ok(!deleted.ok, 'delete');
			const audit = await call(app, cell_audit_list_action_spec, { cell_id: post.id }, headers);
			assert.ok(!audit.ok, 'audit list');
			assert.strictEqual(audit.status, 404);
		});
	});
});
