/**
 * Staged edits of an admitted contribution and their review: staging,
 * amending, who writes directly, each op kind staged and replayed, the
 * review refusals (stale, base stale, conflict), reject and withdraw, who
 * sees a proposal, `cell_review_list`'s access and redaction, the ops cap,
 * the `review_outcome` seam, the review authority's reach, and the cascade
 * and delete floor of the two review tables.
 *
 * A pure authorizer double gates `post` on create and edit, opens `comment`,
 * and refuses `fragile` edits; the root owner is a non-admin. Twin of the
 * Rust `fuz_cell_actions` proposal tests.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';
import { fractional_indices_between } from '@fuzdev/fuz_util/fractional_index.ts';

import {
	cell_create_action_spec,
	cell_get_action_spec,
	cell_proposal_list_action_spec,
	cell_proposal_review_action_spec,
	cell_proposal_withdraw_action_spec,
	cell_review_action_spec,
	cell_review_list_action_spec,
	cell_update_action_spec,
	ERROR_CELL_NOT_FOUND,
	ERROR_CELL_PROPOSAL_AUTHOR_FORBIDDEN,
	ERROR_CELL_PROPOSAL_BASE_STALE,
	ERROR_CELL_PROPOSAL_CONFLICT,
	ERROR_CELL_PROPOSAL_NOT_FOUND,
	ERROR_CELL_PROPOSAL_NOT_OPEN,
	ERROR_CELL_PROPOSAL_OPS_LIMIT,
	ERROR_CELL_PROPOSAL_STALE,
	ERROR_CELL_REVIEW_FORBIDDEN,
	type CellJson
} from '#lib/auth/cell_action_specs.ts';
import {
	cell_grant_create_action_spec,
	cell_grant_revoke_action_spec
} from '#lib/auth/cell_grant_action_specs.ts';
import { cell_audit_list_action_spec } from '#lib/auth/cell_audit_action_specs.ts';
import { prepare_cell_content_write } from '#lib/auth/cell_proposal_staging.ts';
import { build_request_context } from '#lib/auth/request_context.ts';
import { query_actor_by_id } from '#lib/auth/account_queries.ts';
import type { ActionContext } from '#lib/actions/action_types.ts';
import {
	cell_field_delete_action_spec,
	cell_field_set_action_spec,
	type CellFieldName
} from '#lib/auth/cell_field_action_specs.ts';
import {
	cell_item_delete_action_spec,
	cell_item_insert_action_spec,
	cell_item_list_action_spec,
	cell_item_move_action_spec,
	type CellItemPosition
} from '#lib/auth/cell_item_action_specs.ts';
import {
	CELL_PROPOSAL_OPS_MAX,
	CELL_REVIEW_REASON_LENGTH_MAX
} from '#lib/auth/cell_proposal_schema.ts';
import type {
	CellContributionAuthorize,
	CellContributionAuthorizeInput
} from '#lib/auth/cell_contribution_authorize.ts';
import { query_audit_log_list } from '#lib/auth/audit_log_queries.ts';
import { query_cell_proposal_get } from '#lib/db/cell_proposal_queries.ts';
import { query_cell_field_list_for_source } from '#lib/db/cell_field_queries.ts';
import { CELL_VIEWER_UNRESTRICTED } from '#lib/db/cell_access_sql.ts';
import { NON_DELETABLE_TABLES } from '#lib/http/db_routes.ts';
import { JSONRPC_ERROR_CODES, to_thrown_jsonrpc_error } from '#lib/http/jsonrpc_errors.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';
import type { TestApp, TestAccount } from '#lib/testing/test_app.ts';
import { create_cell_test_app, call } from './cell_test_helpers.ts';
import { error_reason } from './rpc_test_helpers.ts';
import { describe_db } from '../cell_db_fixture.ts';

const GATED = 'post';
const OPEN = 'comment';
const FRAGILE = 'fragile';

const create_authorizer = (
	review_outcome?: CellContributionAuthorize['review_outcome']
): { authorizer: CellContributionAuthorize; asked: Array<CellContributionAuthorizeInput> } => {
	const asked: Array<CellContributionAuthorizeInput> = [];
	const authorizer: CellContributionAuthorize = {
		authorize: (_auth, input) => {
			asked.push(input);
			if (input.root_id === null) return { allow: true, review_required: false };
			if (input.kind === GATED) return { allow: true, review_required: true };
			if (input.kind === OPEN) return { allow: true, review_required: false };
			if (input.kind === FRAGILE) {
				return input.op === 'create' ? { allow: true, review_required: false } : { allow: false };
			}
			return { allow: false };
		},
		validate_policy: () => undefined,
		...(review_outcome && { review_outcome })
	};
	return { authorizer, asked };
};

const positions = (n: number): Array<CellItemPosition> =>
	fractional_indices_between(null, null, n) as Array<CellItemPosition>;

describe_db('cell proposals', (get_db) => {
	const setup = async (review_outcome?: CellContributionAuthorize['review_outcome']) => {
		const { authorizer, asked } = create_authorizer(review_outcome);
		const app = await create_cell_test_app(get_db, { authorize_contribution: authorizer });
		const root_owner = await app.create_account({ username: 'prop_root_owner' });
		const author = await app.create_account({ username: 'prop_author' });
		const stranger = await app.create_account({ username: 'prop_stranger' });
		const root = await create(app, root_owner, { kind: 'forum', visibility: 'public' });
		return { app, root_owner, author, stranger, root, asked };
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

	const headers = (app: TestApp, who: TestAccount | null) =>
		who ? who.create_session_headers() : app.create_session_headers();

	/** A `kind` contribution by `author` under `root`, admitted by the root owner when pending. */
	const admitted = async (
		app: TestApp,
		root_owner: TestAccount,
		author: TestAccount,
		root: Uuid,
		kind = GATED
	): Promise<CellJson> => {
		const cell = await create(app, author, { kind, visibility: 'public', parent_id: root });
		if (cell.review_state === 'admitted') return cell;
		const res = await call(
			app,
			cell_review_action_spec,
			{ cell_id: cell.id, verdict: 'admit', expected_revision: cell.revision },
			root_owner.create_session_headers()
		);
		assert.ok(res.ok, JSON.stringify(res));
		const admitted_cell = res.result.cell;
		assert.ok(admitted_cell, 'the root owner reads the public post');
		return admitted_cell;
	};

	const update = (app: TestApp, who: TestAccount | null, cell_id: Uuid, label: string) =>
		call(app, cell_update_action_spec, { cell_id, data: { label } }, headers(app, who));

	const row = async (id: Uuid) => {
		const r = await get_db().query_one<{
			revision: number;
			review_state: string | null;
			data: unknown;
			visibility: string;
		}>('SELECT revision, review_state, data, visibility FROM cell WHERE id = $1', [id]);
		assert.ok(r, 'the row');
		return r;
	};

	const review = (
		app: TestApp,
		who: TestAccount | null,
		proposal_id: Uuid,
		verdict: 'admit' | 'reject',
		expected_revision: number,
		reason?: string
	) =>
		call(
			app,
			cell_proposal_review_action_spec,
			{ proposal_id, verdict, expected_revision, ...(reason !== undefined && { reason }) },
			headers(app, who)
		);

	const grant_editor = async (app: TestApp, owner: TestAccount, cell_id: Uuid, to: TestAccount) => {
		const res = await call(
			app,
			cell_grant_create_action_spec,
			{ cell_id, level: 'editor', principal: { kind: 'actor', actor_id: to.actor.id } },
			owner.create_session_headers()
		);
		assert.ok(res.ok, JSON.stringify(res));
		return res.result.grant.id;
	};

	const last_metadata = async (event_type: string) => {
		const rows = await query_audit_log_list({ db: get_db() }, { event_type, limit: 1 });
		assert.ok(rows[0], `a ${event_type} row`);
		return rows[0].metadata!;
	};

	describe('staging', () => {
		test('an edit of an admitted post by its gated author stages; the live cell is untouched', async () => {
			const { app, root_owner, author, root, asked } = await setup();
			const post = await admitted(app, root_owner, author, root.id);
			const res = await update(app, author, post.id, 'proposed');
			assert.ok(res.ok, JSON.stringify(res));
			const proposal = res.result.proposal;
			assert.ok(proposal, 'staged');
			assert.strictEqual(proposal.state, 'open');
			assert.strictEqual(proposal.cell_id, post.id);
			assert.strictEqual(proposal.root_id, root.id);
			assert.strictEqual(proposal.created_by, author.actor.id);
			assert.strictEqual(proposal.base_revision, 0);
			assert.strictEqual(proposal.revision, 0);
			assert.deepStrictEqual(proposal.ops, [
				{ op: 'cell_update', input: { data: { label: 'proposed' } } }
			]);
			assert.deepStrictEqual(res.result.cell.data, {}, 'the output carries the live cell');
			const live = await row(post.id);
			assert.deepStrictEqual(live.data, {}, 'data');
			assert.strictEqual(live.revision, 0, 'revision');
			assert.strictEqual(live.review_state, 'admitted', 'marker');
			assert.strictEqual((await last_metadata('cell_update')).proposal_id, proposal.id);
			const input = asked.at(-1);
			assert.ok(input);
			assert.strictEqual(input.op, 'edit');
			assert.strictEqual(input.kind, GATED);
			assert.strictEqual(input.root_id, root.id);
			assert.strictEqual(input.parent_kind, 'forum');
			assert.deepStrictEqual(input.data, { label: 'proposed' });

			const amended = await update(app, author, post.id, 'amended');
			assert.ok(amended.ok, JSON.stringify(amended));
			assert.strictEqual(amended.result.proposal?.id, proposal.id, 'the open proposal amends');
			assert.strictEqual(amended.result.proposal!.revision, 1);
			assert.strictEqual(amended.result.proposal!.ops.length, 2);
			assert.strictEqual(amended.result.proposal!.base_revision, 0);
		});

		test('the root manager, an admin and an ungated verdict write directly', async () => {
			const { app, root_owner, author, root } = await setup();
			const post = await admitted(app, root_owner, author, root.id);
			await grant_editor(app, author, post.id, root_owner);
			const by_manager = await update(app, root_owner, post.id, 'by the manager');
			assert.ok(by_manager.ok && !by_manager.result.proposal, JSON.stringify(by_manager));
			assert.strictEqual(by_manager.result.cell.revision, 1);
			const by_admin = await update(app, null, post.id, 'by the admin');
			assert.ok(by_admin.ok && !by_admin.result.proposal, JSON.stringify(by_admin));
			assert.strictEqual(by_admin.result.cell.revision, 2);
			assert.strictEqual(by_admin.result.cell.review_state, 'admitted');
			assert.strictEqual((await last_metadata('cell_update')).proposal_id, undefined);

			const comment = await admitted(app, root_owner, author, root.id, OPEN);
			const ungated = await update(app, author, comment.id, 'open');
			assert.ok(ungated.ok && !ungated.result.proposal, JSON.stringify(ungated));
			assert.strictEqual(ungated.result.cell.revision, 1);
		});

		test('a refusing verdict stages (fail closed)', async () => {
			const { app, root_owner, author, root } = await setup();
			const fragile = await admitted(app, root_owner, author, root.id, FRAGILE);
			assert.strictEqual(fragile.review_state, 'admitted');
			const res = await update(app, author, fragile.id, 'refused');
			assert.ok(res.ok, JSON.stringify(res));
			assert.ok(res.result.proposal, 'staged');
			assert.strictEqual((await row(fragile.id)).revision, 0);
		});

		test('a visibility change beside staged data applies at once; alone it asks nothing', async () => {
			const { app, root_owner, author, root, asked } = await setup();
			const post = await admitted(app, root_owner, author, root.id);
			const before = asked.length;
			const narrowed = await call(
				app,
				cell_update_action_spec,
				{ cell_id: post.id, visibility: 'private' },
				author.create_session_headers()
			);
			assert.ok(narrowed.ok && !narrowed.result.proposal, JSON.stringify(narrowed));
			assert.strictEqual(asked.length, before, 'a visibility-only write is not reviewed');
			const both = await call(
				app,
				cell_update_action_spec,
				{ cell_id: post.id, visibility: 'public', data: { label: 'with it' } },
				author.create_session_headers()
			);
			assert.ok(both.ok, JSON.stringify(both));
			assert.ok(both.result.proposal, 'the data is staged');
			assert.strictEqual(both.result.cell.visibility, 'public', 'the visibility applied');
			const live = await row(post.id);
			assert.strictEqual(live.visibility, 'public');
			assert.strictEqual(live.revision, 0);
			assert.deepStrictEqual(both.result.proposal.ops[0]!.input, { data: { label: 'with it' } });
		});

		test('two authors stage two proposals on one cell', async () => {
			const { app, root_owner, author, root } = await setup();
			const post = await admitted(app, root_owner, author, root.id);
			const co_author = await app.create_account({ username: 'prop_co_author' });
			await grant_editor(app, author, post.id, co_author);
			const a = await update(app, author, post.id, 'a');
			const b = await update(app, co_author, post.id, 'b');
			assert.ok(a.ok && b.ok);
			assert.ok(a.result.proposal && b.result.proposal);
			assert.notStrictEqual(a.result.proposal.id, b.result.proposal.id);
			assert.strictEqual(b.result.proposal.created_by, co_author.actor.id);
		});

		test('a proposal at the ops cap refuses the next staging → 409', async () => {
			const { app, root_owner, author, root } = await setup();
			const post = await admitted(app, root_owner, author, root.id);
			const first = await update(app, author, post.id, 'one');
			assert.ok(first.ok && first.result.proposal);
			const op = { op: 'cell_update', input: { data: { label: 'filler' } } };
			await get_db().query('UPDATE cell_proposal SET ops = $2::jsonb WHERE id = $1', [
				first.result.proposal.id,
				JSON.stringify(Array.from({ length: CELL_PROPOSAL_OPS_MAX }, () => op))
			]);
			const refused = await update(app, author, post.id, 'one too many');
			assert.ok(!refused.ok);
			assert.strictEqual(refused.error.code, JSONRPC_ERROR_CODES.conflict);
			assert.strictEqual(error_reason(refused), ERROR_CELL_PROPOSAL_OPS_LIMIT);
		});
	});

	describe('review', () => {
		test('each op kind stages and replays; the apply moves the revision once', async () => {
			const { app, root_owner, author, root } = await setup();
			const post = await admitted(app, root_owner, author, root.id);
			const [p1, p2, p3] = positions(3) as [CellItemPosition, CellItemPosition, CellItemPosition];
			const kept = await create(app, author, { kind: 'note', visibility: 'public' });
			// private: the replay checks a target and a child against the author's
			// view, as the direct verb did when it staged — not the reviewer's
			const added = await create(app, author, { kind: 'note', visibility: 'private' });
			// the starting content, written directly by an admin
			const seed_item = await call(
				app,
				cell_item_insert_action_spec,
				{ parent_id: post.id, child_id: kept.id, position: p1 },
				app.create_session_headers()
			);
			assert.ok(seed_item.ok, JSON.stringify(seed_item));
			const seed_field = await call(
				app,
				cell_field_set_action_spec,
				{ source_id: post.id, name: 'old' as CellFieldName, target_id: kept.id },
				app.create_session_headers()
			);
			assert.ok(seed_field.ok, JSON.stringify(seed_field));
			assert.strictEqual((await row(post.id)).revision, 2);

			const h = author.create_session_headers();
			const staged = [
				await update(app, author, post.id, 'replayed'),
				await call(
					app,
					cell_field_set_action_spec,
					{ source_id: post.id, name: 'link' as CellFieldName, target_id: added.id },
					h
				),
				await call(
					app,
					cell_field_delete_action_spec,
					{ source_id: post.id, name: 'old' as CellFieldName },
					h
				),
				await call(
					app,
					cell_item_insert_action_spec,
					{ parent_id: post.id, child_id: added.id, position: p2 },
					h
				),
				await call(
					app,
					cell_item_move_action_spec,
					{ parent_id: post.id, position: p1, new_position: p3 },
					h
				),
				await call(app, cell_item_delete_action_spec, { parent_id: post.id, position: p2 }, h)
			];
			for (const res of staged) assert.ok(res.ok && res.result.proposal, JSON.stringify(res));
			const field_delete = staged[2]!;
			assert.ok(field_delete.ok && 'deleted' in field_delete.result);
			assert.isFalse(field_delete.result.deleted, 'a staged delete removes nothing yet');
			const proposal_id = staged[0]!.ok ? staged[0]!.result.proposal!.id : ('' as Uuid);
			const proposal = await query_cell_proposal_get({ db: get_db() }, proposal_id);
			assert.ok(proposal);
			assert.deepStrictEqual(
				proposal.ops.map((o) => (o as { op: string }).op),
				[
					'cell_update',
					'cell_field_set',
					'cell_field_delete',
					'cell_item_insert',
					'cell_item_move',
					'cell_item_delete'
				]
			);
			assert.strictEqual(proposal.revision, 5);
			assert.strictEqual((await row(post.id)).revision, 2, 'nothing applied while staged');
			for (const event of [
				'cell_field_set',
				'cell_field_delete',
				'cell_item_insert',
				'cell_item_move',
				'cell_item_delete'
			]) {
				assert.strictEqual((await last_metadata(event)).proposal_id, proposal_id, event);
			}

			const applied = await review(app, root_owner, proposal_id, 'admit', 5);
			assert.ok(applied.ok, JSON.stringify(applied));
			assert.strictEqual(applied.result.proposal.state, 'applied');
			assert.ok(applied.result.cell, 'the reviewer reads the cell');
			assert.strictEqual(applied.result.cell.revision, 3, 'one revision for the whole apply');
			assert.deepStrictEqual(applied.result.cell.data, { label: 'replayed' });
			assert.strictEqual(
				applied.result.cell.updated_by,
				author.actor.id,
				'stamped with the author'
			);
			const fields = await query_cell_field_list_for_source(
				{ db: get_db() },
				CELL_VIEWER_UNRESTRICTED,
				post.id
			);
			assert.deepStrictEqual(
				fields.map((f) => [f.name, f.target_id]),
				[['link', added.id]]
			);
			const items = await call(
				app,
				cell_item_list_action_spec,
				{ parent_id: post.id },
				app.create_session_headers()
			);
			assert.ok(items.ok);
			assert.deepStrictEqual(
				items.result.items.map((i) => [i.position, i.child_id]),
				[[p3, kept.id]]
			);
			const audit = await last_metadata('cell_proposal_review');
			assert.strictEqual(audit.proposal_id, proposal_id);
			assert.strictEqual(audit.state, 'applied');
			assert.strictEqual(audit.verdict, 'admit');
		});

		test('a field-only apply stamps the author and the time, with its one revision', async () => {
			const { app, root_owner, author, root } = await setup();
			const post = await admitted(app, root_owner, author, root.id);
			const target = await create(app, author, { kind: 'note', visibility: 'public' });
			const stamp = () =>
				get_db().query_one<{
					updated_by: string | null;
					updated_at: string | null;
					revision: number;
				}>('SELECT updated_by, updated_at::text AS updated_at, revision FROM cell WHERE id = $1', [
					post.id
				]);
			const before = await stamp();
			assert.ok(before);
			const staged = await call(
				app,
				cell_field_set_action_spec,
				{ source_id: post.id, name: 'only' as CellFieldName, target_id: target.id },
				author.create_session_headers()
			);
			assert.ok(staged.ok && staged.result.proposal, JSON.stringify(staged));
			const applied = await review(app, root_owner, staged.result.proposal.id, 'admit', 0);
			assert.ok(applied.ok, JSON.stringify(applied));
			const after = await stamp();
			assert.ok(after);
			assert.strictEqual(after.revision, before.revision + 1);
			assert.strictEqual(after.updated_by, author.actor.id, 'the author, not the reviewer');
			assert.notStrictEqual(after.updated_at, before.updated_at, 'updated_at moves');
			assert.ok(applied.result.cell, 'the reviewer reads the public post');
			assert.strictEqual(applied.result.cell.updated_by, author.actor.id);
		});

		test('a stale proposal revision → 409; a moved base → 409 on admit; a reject still decides', async () => {
			const { app, root_owner, author, root } = await setup();
			const post = await admitted(app, root_owner, author, root.id);
			const first = await update(app, author, post.id, 'one');
			assert.ok(first.ok && first.result.proposal);
			const id = first.result.proposal.id;
			await update(app, author, post.id, 'two');
			const stale = await review(app, root_owner, id, 'admit', 0);
			assert.ok(!stale.ok);
			assert.strictEqual(stale.error.code, JSONRPC_ERROR_CODES.conflict);
			assert.strictEqual(error_reason(stale), ERROR_CELL_PROPOSAL_STALE);

			const direct = await update(app, null, post.id, 'by the admin');
			assert.ok(direct.ok && !direct.result.proposal);
			const base_stale = await review(app, root_owner, id, 'admit', 1);
			assert.ok(!base_stale.ok);
			assert.strictEqual(error_reason(base_stale), ERROR_CELL_PROPOSAL_BASE_STALE);
			assert.strictEqual((await query_cell_proposal_get({ db: get_db() }, id))?.state, 'open');

			const rejected = await review(app, root_owner, id, 'reject', 1, ' moved on ');
			assert.ok(rejected.ok, JSON.stringify(rejected));
			assert.strictEqual(rejected.result.proposal.state, 'rejected');
			assert.ok(rejected.result.cell, 'the reviewer reads the cell');
			assert.deepStrictEqual(rejected.result.cell.data, { label: 'by the admin' });
			assert.strictEqual(rejected.result.cell.revision, 1, 'a rejection writes no content');
			assert.strictEqual(
				error_reason(await review(app, root_owner, id, 'admit', 1)),
				ERROR_CELL_PROPOSAL_NOT_OPEN
			);
		});

		test('an op failing on replay rolls everything back → 409 with its index', async () => {
			const { app, root_owner, author, root } = await setup();
			const post = await admitted(app, root_owner, author, root.id);
			const [p1, p2] = positions(2) as [CellItemPosition, CellItemPosition];
			await update(app, author, post.id, 'first op');
			const move = await call(
				app,
				cell_item_move_action_spec,
				{ parent_id: post.id, position: p1, new_position: p2 },
				author.create_session_headers()
			);
			assert.ok(move.ok && move.result.proposal, JSON.stringify(move));
			const conflict = await review(app, root_owner, move.result.proposal.id, 'admit', 1);
			assert.ok(!conflict.ok);
			assert.strictEqual(conflict.error.code, JSONRPC_ERROR_CODES.conflict);
			assert.strictEqual(error_reason(conflict), ERROR_CELL_PROPOSAL_CONFLICT);
			const data = conflict.error.data as { op_index: number; op_reason: string };
			assert.strictEqual(data.op_index, 1);
			assert.strictEqual(data.op_reason, 'cell_not_found');
			const live = await row(post.id);
			assert.deepStrictEqual(live.data, {}, 'the first op is rolled back too');
			assert.strictEqual(live.revision, 0);
			const after = await query_cell_proposal_get({ db: get_db() }, move.result.proposal.id);
			assert.strictEqual(after?.state, 'open');
			const decided = await get_db().query('SELECT id FROM cell_review_decision');
			assert.strictEqual(
				decided.length,
				1,
				'only the create review: the conflicted decision rolled back'
			);
		});

		test('withdraw: the author only; ended proposals refuse withdraw and review', async () => {
			const { app, root_owner, author, stranger, root } = await setup();
			const post = await admitted(app, root_owner, author, root.id);
			const staged = await update(app, author, post.id, 'withdrawn soon');
			assert.ok(staged.ok && staged.result.proposal);
			const proposal_id = staged.result.proposal.id;
			for (const who of [stranger, root_owner]) {
				const masked = await call(
					app,
					cell_proposal_withdraw_action_spec,
					{ proposal_id },
					who.create_session_headers()
				);
				assert.strictEqual(error_reason(masked), ERROR_CELL_PROPOSAL_NOT_FOUND);
			}
			const withdrawn = await call(
				app,
				cell_proposal_withdraw_action_spec,
				{ proposal_id },
				author.create_session_headers()
			);
			assert.ok(withdrawn.ok, JSON.stringify(withdrawn));
			assert.strictEqual(withdrawn.result.proposal.state, 'withdrawn');
			assert.strictEqual((await last_metadata('cell_proposal_withdraw')).proposal_id, proposal_id);
			const again = await call(
				app,
				cell_proposal_withdraw_action_spec,
				{ proposal_id },
				author.create_session_headers()
			);
			assert.strictEqual(error_reason(again), ERROR_CELL_PROPOSAL_NOT_OPEN);
			assert.strictEqual(
				error_reason(await review(app, root_owner, proposal_id, 'admit', 0)),
				ERROR_CELL_PROPOSAL_NOT_OPEN
			);
		});

		test('who sees a proposal: the author and the root manager; review is the manager’s', async () => {
			const { app, root_owner, author, stranger, root } = await setup();
			const post = await admitted(app, root_owner, author, root.id);
			const staged = await update(app, author, post.id, 'seen');
			assert.ok(staged.ok && staged.result.proposal);
			const proposal_id = staged.result.proposal.id;
			const list = async (who: TestAccount | null, params: Record<string, unknown> = {}) => {
				const res = await call(app, cell_proposal_list_action_spec, params, headers(app, who));
				assert.ok(res.ok, JSON.stringify(res));
				return res.result.proposals.map((p) => p.id);
			};
			assert.deepStrictEqual(await list(author), [proposal_id]);
			assert.deepStrictEqual(await list(root_owner, { root_id: root.id }), [proposal_id]);
			assert.deepStrictEqual(await list(null), [proposal_id], 'an admin');
			assert.deepStrictEqual(await list(stranger), []);
			assert.deepStrictEqual(await list(author, { state: 'applied' }), []);
			const by_stranger = await review(app, stranger, proposal_id, 'admit', 0);
			assert.strictEqual(error_reason(by_stranger), ERROR_CELL_PROPOSAL_NOT_FOUND);
			assert.strictEqual(by_stranger.ok ? 0 : by_stranger.status, 404);
			const by_author = await review(app, author, proposal_id, 'admit', 0);
			assert.strictEqual(error_reason(by_author), ERROR_CELL_REVIEW_FORBIDDEN);
			// a deleted cell masks its proposals
			await get_db().query('UPDATE cell SET deleted_at = NOW() WHERE id = $1', [post.id]);
			assert.deepStrictEqual(await list(author), []);
			assert.strictEqual(
				error_reason(await review(app, root_owner, proposal_id, 'admit', 0)),
				ERROR_CELL_PROPOSAL_NOT_FOUND
			);
		});

		test('cell_review_list: reviewers see who decided; owners and authors see the rest', async () => {
			const { app, root_owner, author, stranger, root } = await setup();
			const post = await admitted(app, root_owner, author, root.id);
			const co_author = await app.create_account({ username: 'prop_list_co_author' });
			await grant_editor(app, author, post.id, co_author);
			const mine = await update(app, co_author, post.id, 'co');
			assert.ok(mine.ok && mine.result.proposal);
			const rejected = await review(app, root_owner, mine.result.proposal.id, 'reject', 0, 'no');
			assert.ok(rejected.ok, JSON.stringify(rejected));
			const list = async (who: TestAccount | null) => {
				const res = await call(
					app,
					cell_review_list_action_spec,
					{ cell_id: post.id },
					headers(app, who)
				);
				assert.ok(res.ok, JSON.stringify(res));
				return res.result.decisions;
			};
			const as_manager = await list(root_owner);
			assert.deepStrictEqual(
				as_manager.map((d) => [d.verdict, d.proposal_id === null, d.decided_by]),
				[
					['reject', false, root_owner.actor.id],
					['admit', true, root_owner.actor.id]
				],
				'newest first, every decision, who decided'
			);
			const as_owner = await list(author);
			assert.strictEqual(as_owner.length, 2, 'the owner reads every decision');
			assert.ok(
				as_owner.every((d) => d.decided_by === null),
				'without who decided'
			);
			const as_co_author = await list(co_author);
			assert.deepStrictEqual(
				as_co_author.map((d) => [d.verdict, d.reason, d.decided_by]),
				[['reject', 'no', null]],
				"a proposal author reads its own proposals' decisions"
			);
			assert.strictEqual(
				(await list(null)).every((d) => d.decided_by !== null),
				true,
				'an admin'
			);
			await call(
				app,
				cell_update_action_spec,
				{ cell_id: post.id, visibility: 'private' },
				author.create_session_headers()
			);
			const masked = await call(
				app,
				cell_review_list_action_spec,
				{ cell_id: post.id },
				stranger.create_session_headers()
			);
			assert.ok(!masked.ok);
			assert.strictEqual(masked.status, 404);
		});

		test('the review_outcome seam: two accounts at the current revision admit; an older admit counts for nothing', async () => {
			// two admits from distinct accounts admit; any reject rejects — over
			// the decisions the spine hands it, those at the current revision
			const { app, root_owner, author, root } = await setup(async (input, ctx) => {
				if (input.decisions.some((d) => d.verdict === 'reject')) return 'rejected';
				const accounts = await ctx.db.query<{ account_id: string }>(
					'SELECT DISTINCT account_id FROM actor WHERE id = ANY($1::uuid[])',
					[input.decisions.map((d) => d.decided_by)]
				);
				return accounts.length >= 2 ? 'admitted' : 'pending';
			});
			// the create review now needs two admits as well
			const post = await create(app, author, {
				kind: GATED,
				visibility: 'public',
				parent_id: root.id
			});
			const one = await call(
				app,
				cell_review_action_spec,
				{ cell_id: post.id, verdict: 'admit', expected_revision: 0 },
				root_owner.create_session_headers()
			);
			assert.ok(one.ok, JSON.stringify(one));
			assert.ok(one.result.cell, 'the reviewer reads the cell');
			assert.strictEqual(one.result.cell.review_state, 'pending', 'one admit is not enough');
			const two = await call(
				app,
				cell_review_action_spec,
				{ cell_id: post.id, verdict: 'admit', expected_revision: 0 },
				app.create_session_headers()
			);
			assert.ok(two.ok, JSON.stringify(two));
			assert.ok(two.result.cell, 'the reviewer reads the cell');
			assert.strictEqual(two.result.cell.review_state, 'admitted');

			const staged = await update(app, author, post.id, 'needs two');
			assert.ok(staged.ok && staged.result.proposal);
			const proposal_id = staged.result.proposal.id;
			const first = await review(app, root_owner, proposal_id, 'admit', 0);
			assert.ok(first.ok, JSON.stringify(first));
			assert.strictEqual(first.result.proposal.state, 'open', 'held open after one admit');
			assert.ok(first.result.cell, 'the reviewer reads the cell');
			assert.deepStrictEqual(first.result.cell.data, {});
			// the author amends: the root owner's admit was of content now replaced
			const amended = await update(app, author, post.id, 'amended after one admit');
			assert.ok(amended.ok && amended.result.proposal?.revision === 1);
			const second = await review(app, null, proposal_id, 'admit', 1);
			assert.ok(second.ok, JSON.stringify(second));
			assert.strictEqual(
				second.result.proposal.state,
				'open',
				'the revision-0 admit adds to no quorum at revision 1'
			);
			const third = await review(app, root_owner, proposal_id, 'admit', 1);
			assert.ok(third.ok, JSON.stringify(third));
			assert.strictEqual(third.result.proposal.state, 'applied');
			assert.ok(third.result.cell, 'the reviewer reads the cell');
			assert.deepStrictEqual(third.result.cell.data, { label: 'amended after one admit' });
		});
	});

	describe('the review authority', () => {
		test('a non-admin root owner takes down an admitted post narrowed to private', async () => {
			const { app, root_owner, author, root } = await setup();
			const post = await admitted(app, root_owner, author, root.id);
			await call(
				app,
				cell_update_action_spec,
				{ cell_id: post.id, visibility: 'private' },
				author.create_session_headers()
			);
			const read = await call(
				app,
				cell_get_action_spec,
				{ id: post.id },
				root_owner.create_session_headers()
			);
			assert.ok(!read.ok, 'the reads keep the steward rule');
			const taken_down = await call(
				app,
				cell_review_action_spec,
				{ cell_id: post.id, verdict: 'reject', expected_revision: 0 },
				root_owner.create_session_headers()
			);
			assert.ok(taken_down.ok, JSON.stringify(taken_down));
			assert.ok(taken_down.result.cell, 'the reviewer reads the cell');
			assert.strictEqual(taken_down.result.cell.review_state, 'rejected');
		});
	});

	describe("the author's authority at admit", () => {
		test('an editor stages, loses the grant, and the admit refuses → 409; a reject still decides', async () => {
			const { app, root_owner, author, root } = await setup();
			const post = await admitted(app, root_owner, author, root.id);
			const editor = await app.create_account({ username: 'prop_lapsed_editor' });
			const grant_id = await grant_editor(app, author, post.id, editor);
			const staged = await update(app, editor, post.id, 'by an editor');
			assert.ok(staged.ok && staged.result.proposal, JSON.stringify(staged));
			const proposal_id = staged.result.proposal.id;
			const revoked = await call(
				app,
				cell_grant_revoke_action_spec,
				{ grant_id },
				author.create_session_headers()
			);
			assert.ok(revoked.ok, JSON.stringify(revoked));

			const refused = await review(app, root_owner, proposal_id, 'admit', 0);
			assert.ok(!refused.ok);
			assert.strictEqual(refused.error.code, JSONRPC_ERROR_CODES.conflict);
			assert.strictEqual(error_reason(refused), ERROR_CELL_PROPOSAL_AUTHOR_FORBIDDEN);
			assert.strictEqual(
				(await query_cell_proposal_get({ db: get_db() }, proposal_id))?.state,
				'open'
			);
			assert.deepStrictEqual((await row(post.id)).data, {}, 'nothing applied');
			const rejected = await review(app, root_owner, proposal_id, 'reject', 0);
			assert.ok(rejected.ok, JSON.stringify(rejected));
			assert.strictEqual(rejected.result.proposal.state, 'rejected');
		});

		test("a purged author's proposal and decisions stand; its admit refuses → 409", async () => {
			const { app, root_owner, author, root } = await setup();
			const post = await admitted(app, root_owner, author, root.id);
			const editor = await app.create_account({ username: 'prop_purged_editor' });
			await grant_editor(app, author, post.id, editor);
			const staged = await update(app, editor, post.id, 'by a purged editor');
			assert.ok(staged.ok && staged.result.proposal, JSON.stringify(staged));
			const proposal_id = staged.result.proposal.id;
			await review(app, root_owner, proposal_id, 'admit', 0).then((r) =>
				assert.ok(r.ok, 'admitted while the editor stands')
			);
			// a second proposal by the editor, then the editor's account is purged
			const again = await update(app, editor, post.id, 'second');
			assert.ok(again.ok && again.result.proposal);
			const second_id = again.result.proposal.id;
			await get_db().query('DELETE FROM account WHERE id = $1', [editor.account.id]);
			const left = await query_cell_proposal_get({ db: get_db() }, second_id);
			assert.ok(left, 'no FK cascade takes the proposal');
			assert.strictEqual(
				left.created_by,
				editor.actor.id,
				'the stamp still names the purged actor'
			);
			const decisions = await get_db().query<{ n: number }>(
				'SELECT COUNT(*)::int AS n FROM cell_review_decision WHERE proposal_id = $1',
				[proposal_id]
			);
			assert.strictEqual(decisions[0]!.n, 1, 'the applied proposal keeps its decision');
			const refused = await review(app, root_owner, second_id, 'admit', 0);
			assert.strictEqual(error_reason(refused), ERROR_CELL_PROPOSAL_AUTHOR_FORBIDDEN);
		});

		test('a content write re-checks the edit gate on the locked row', async () => {
			const { app, author, root } = await setup();
			const comment = await create(app, author, {
				kind: OPEN,
				visibility: 'private',
				parent_id: root.id
			});
			const editor = await app.create_account({ username: 'prop_toctou_editor' });
			const grant_id = await grant_editor(app, author, comment.id, editor);
			const editor_auth = await build_request_context(
				{ db: get_db() },
				{ id: editor.account.id, username: editor.account.username },
				(await query_actor_by_id({ db: get_db() }, editor.actor.id))!
			);
			const prepare = () =>
				get_db().transaction((db) =>
					prepare_cell_content_write(
						{ db } as unknown as ActionContext,
						undefined,
						editor_auth,
						comment.id,
						null
					)
				);
			const before = await prepare();
			assert.isFalse(before.staged, 'the editor writes directly');
			// the grant is revoked after the handler's gate read it
			await get_db().query('DELETE FROM cell_grant WHERE id = $1', [grant_id]);
			try {
				await prepare();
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

	describe('reviewers stay pseudonymous', () => {
		test('a review writes no updated_by; an apply stamps the author', async () => {
			const { app, root_owner, author, root } = await setup();
			const post = await create(app, author, {
				kind: GATED,
				visibility: 'public',
				parent_id: root.id
			});
			const stamp = async () =>
				(
					await get_db().query_one<{ updated_by: string | null }>(
						'SELECT updated_by FROM cell WHERE id = $1',
						[post.id]
					)
				)?.updated_by;
			const before = await stamp();
			const admitted_res = await call(
				app,
				cell_review_action_spec,
				{ cell_id: post.id, verdict: 'admit', expected_revision: 0 },
				root_owner.create_session_headers()
			);
			assert.ok(admitted_res.ok, JSON.stringify(admitted_res));
			assert.strictEqual(await stamp(), before, 'the review left updated_by');
			assert.notStrictEqual(await stamp(), root_owner.actor.id);
			const staged = await update(app, author, post.id, 'applied');
			assert.ok(staged.ok && staged.result.proposal);
			const applied = await review(app, root_owner, staged.result.proposal.id, 'admit', 0);
			assert.ok(applied.ok, JSON.stringify(applied));
			assert.strictEqual(await stamp(), author.actor.id, 'the apply stamps the author');
		});

		test('cell_audit_list hides who reviewed from the owner; an admin sees it', async () => {
			const { app, root_owner, author, root } = await setup();
			const post = await admitted(app, root_owner, author, root.id);
			const staged = await update(app, author, post.id, 'audited');
			assert.ok(staged.ok && staged.result.proposal);
			const rejected = await review(app, root_owner, staged.result.proposal.id, 'reject', 0);
			assert.ok(rejected.ok, JSON.stringify(rejected));
			const timeline = async (who: TestAccount | null) => {
				const res = await call(
					app,
					cell_audit_list_action_spec,
					{ cell_id: post.id },
					headers(app, who)
				);
				assert.ok(res.ok, JSON.stringify(res));
				return new Map(res.result.events.map((e) => [e.event_type, e.actor_id]));
			};
			const as_owner = await timeline(author);
			assert.strictEqual(as_owner.get('cell_review'), null);
			assert.strictEqual(as_owner.get('cell_proposal_review'), null);
			assert.strictEqual(
				as_owner.get('cell_update'),
				author.actor.id,
				'other rows keep their actor'
			);
			const as_admin = await timeline(null);
			assert.strictEqual(as_admin.get('cell_review'), root_owner.actor.id);
			assert.strictEqual(as_admin.get('cell_proposal_review'), root_owner.actor.id);
		});
	});

	describe('review outputs are no read path', () => {
		test('a root owner rejecting a proposal on a post narrowed to private gets no cell back', async () => {
			const { app, root_owner, author, root } = await setup();
			const post = await admitted(app, root_owner, author, root.id);
			const narrowed = await call(
				app,
				cell_update_action_spec,
				{ cell_id: post.id, visibility: 'private' },
				author.create_session_headers()
			);
			assert.ok(narrowed.ok, JSON.stringify(narrowed));
			const staged = await update(app, author, post.id, 'hidden');
			assert.ok(staged.ok && staged.result.proposal);
			const rejected = await review(app, root_owner, staged.result.proposal.id, 'reject', 0);
			assert.ok(rejected.ok, JSON.stringify(rejected));
			assert.strictEqual(rejected.result.proposal.state, 'rejected');
			assert.notProperty(rejected.result, 'cell', 'the review authority reads nothing');
			// an admin reviewer reads it
			const again = await update(app, author, post.id, 'hidden again');
			assert.ok(again.ok && again.result.proposal);
			const by_admin = await review(app, null, again.result.proposal.id, 'reject', 0);
			assert.ok(by_admin.ok && by_admin.result.cell, JSON.stringify(by_admin));
		});
	});

	describe('the review tables', () => {
		test('a hard delete of the cell cascades its proposals and decisions', async () => {
			const { app, root_owner, author, root } = await setup();
			const post = await admitted(app, root_owner, author, root.id);
			const staged = await update(app, author, post.id, 'gone');
			assert.ok(staged.ok && staged.result.proposal);
			await review(app, root_owner, staged.result.proposal.id, 'reject', 0);
			const count = async (table: string) =>
				(
					await get_db().query<{ n: number }>(
						`SELECT COUNT(*)::int AS n FROM ${table} WHERE cell_id = $1`,
						[post.id]
					)
				)[0]!.n;
			assert.strictEqual(await count('cell_proposal'), 1);
			assert.strictEqual(await count('cell_review_decision'), 2);
			await get_db().query('DELETE FROM cell WHERE id = $1', [post.id]);
			assert.strictEqual(await count('cell_proposal'), 0);
			assert.strictEqual(await count('cell_review_decision'), 0);
		});

		test('the CHECKs hold revisions non-negative, ops an array and a reason to its bound', async () => {
			const { app, root_owner, author, root } = await setup();
			const post = await admitted(app, root_owner, author, root.id);
			const staged = await update(app, author, post.id, 'checked');
			assert.ok(staged.ok && staged.result.proposal);
			const proposal_id = staged.result.proposal.id;
			const refuses = async (sql: string, params: Array<unknown>, constraint: string) => {
				try {
					await get_db().query(sql, params);
				} catch (err) {
					assert.include(String(err), constraint);
					return;
				}
				assert.fail(`${constraint} admitted it`);
			};
			await refuses(
				'UPDATE cell SET revision = -1 WHERE id = $1',
				[post.id],
				'cell_revision_nonnegative'
			);
			await refuses(
				'UPDATE cell_proposal SET revision = -1 WHERE id = $1',
				[proposal_id],
				'cell_proposal_revision_nonnegative'
			);
			await refuses(
				'UPDATE cell_proposal SET base_revision = -1 WHERE id = $1',
				[proposal_id],
				'cell_proposal_base_revision_nonnegative'
			);
			for (const ops of ['{}', '1', '"x"', 'null']) {
				await refuses(
					'UPDATE cell_proposal SET ops = $2::jsonb WHERE id = $1',
					[proposal_id, ops],
					'cell_proposal_ops_array'
				);
			}
			const decision = (reason: string | null, decided_revision = 0) =>
				get_db().query(
					`INSERT INTO cell_review_decision (cell_id, proposal_id, decided_by, verdict, reason, decided_revision)
					 VALUES ($1, $2, $3, 'reject', $4, $5)`,
					[post.id, proposal_id, root_owner.actor.id, reason, decided_revision]
				);
			await decision('x'.repeat(CELL_REVIEW_REASON_LENGTH_MAX));
			await refuses(
				`INSERT INTO cell_review_decision (cell_id, proposal_id, decided_by, verdict, reason, decided_revision)
				 VALUES ($1, $2, $3, 'reject', $4, 0)`,
				[post.id, proposal_id, root_owner.actor.id, 'x'.repeat(CELL_REVIEW_REASON_LENGTH_MAX + 1)],
				'cell_review_decision_reason_length'
			);
			await refuses(
				`INSERT INTO cell_review_decision (cell_id, proposal_id, decided_by, verdict, reason, decided_revision)
				 VALUES ($1, $2, $3, 'reject', NULL, -1)`,
				[post.id, proposal_id, root_owner.actor.id],
				'cell_review_decision_revision_nonnegative'
			);
		});

		test("the new decision is the outcome's latest, whatever the clock gave the others", async () => {
			const { app, root_owner, author, root } = await setup();
			const post = await create(app, author, {
				kind: GATED,
				visibility: 'public',
				parent_id: root.id
			});
			// an earlier admit whose stamp sorts after any new decision's — a
			// clock tie broken the wrong way by `id`, at its worst
			await get_db().query(
				`INSERT INTO cell_review_decision (cell_id, decided_by, verdict, decided_revision, created_at)
				 VALUES ($1, $2, 'admit', 0, '2100-01-01T00:00:00Z')`,
				[post.id, root_owner.actor.id]
			);
			const rejected = await call(
				app,
				cell_review_action_spec,
				{ cell_id: post.id, verdict: 'reject', expected_revision: 0 },
				root_owner.create_session_headers()
			);
			assert.ok(rejected.ok, JSON.stringify(rejected));
			assert.strictEqual((await row(post.id)).review_state, 'rejected', 'the reject decided it');
		});

		test('both join the db-admin delete floor', () => {
			assert.include(NON_DELETABLE_TABLES, 'cell_proposal');
			assert.include(NON_DELETABLE_TABLES, 'cell_review_decision');
		});
	});
});
