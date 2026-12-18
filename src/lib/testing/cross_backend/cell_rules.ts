import '../assert_dev_env.ts';

/**
 * Cross-backend suite for the **verb-level cell rules**: what the access rules
 * of fuz_app's `docs/security.md` §Authorization say a caller gets back from
 * the public verbs, held over the wire on every spine. The cases are listed on
 * `describe_cell_rules_cross_tests`.
 *
 * Each case states one rule and holds no more of it than the other cell
 * suites leave unheld: `cell_crud` reads a deleted cell back only through
 * `cell_get`, `cell_relations` leaves out a cell the caller owns that grants
 * it nothing, and `cell_proposal` and `cell_moderator` list a proposal only to
 * a caller holding no role at the root or a moderator one. The steward rows
 * hold where `cell_review` stops: it pins the steward's clone and create-under
 * refusals for a root's owner, these every `view` field for a moderator.
 *
 * One rule is held in-process only: **a scoped admin reviews nothing**. An
 * `admin` grant at a scope is no global admin, so it neither manages a root
 * nor reviews under it, but `admin` is global-only and no public verb writes
 * a scoped grant of it, so no request can make the caller the rule is about.
 *
 * @module
 */

import { describe, assert, test } from 'vitest';
import { fractional_index_between } from '@fuzdev/fuz_util/fractional_index.ts';

import {
	all_cell_action_specs,
	CELL_LIST_LIMIT_MAX,
	CellCreateOutput,
	CellDeleteOutput,
	CellGetOutput,
	CellListOutput,
	CellProposalListOutput,
	CellReviewOutput,
	CellUpdateOutput,
	ERROR_CELL_NOT_FOUND,
	type CellJson
} from '../../auth/cell_action_specs.ts';
import {
	CellGrantCreateOutput,
	CellGrantRevokeOutput,
	ERROR_CELL_GRANT_NOT_FOUND
} from '../../auth/cell_grant_action_specs.ts';
import { CellFieldListOutput, CellFieldSetOutput } from '../../auth/cell_field_action_specs.ts';
import {
	CellItemInsertOutput,
	CellItemListOutput,
	CellItemMoveOutput
} from '../../auth/cell_item_action_specs.ts';
import { RoleGrantAssignOutput } from '../../auth/role_grant_offer_action_specs.ts';
import { ROLE_ADMIN } from '../../auth/role_schema.ts';
import { rpc_call_raw } from '../rpc_helpers.ts';
import { requires, test_if, type GatingCapability } from './capabilities.ts';
import { CELL_EDITOR_ROLE, CELL_ROLE_HOLDER_USERNAME } from './cell_grant_role.ts';
import { cross_rpc_call, error_reason, expect_output, type RpcResult } from './cross_rpc.ts';
import { cross_put_fact } from './fact_serving.ts';
import {
	find_masked_id_fields,
	get_id_field,
	SPINE_ID_SEEDERS,
	to_id_seeded_answer,
	to_nil_id,
	with_id_field,
	type IdMaskedField,
	type IdSeededAnswer,
	type IdSeederParams
} from './id_seeding.ts';
import { cross_account_purge } from './revocation_drivers.ts';
import type { RpcPathCapabilityGatedCrossSuiteOptions } from './setup.ts';
import {
	SPINE_MODERATOR_ROLE,
	SPINE_PARTICIPANT_ROLE,
	SPINE_RPC_PATH,
	SPINE_SCOPE_KIND
} from './spine_surface_constants.ts';
import {
	PARTICIPATION_ROLE,
	SPACE_CELL_KIND,
	TEST_SPACE_POLICY
} from './test_cell_gated_create_authorize.ts';

/**
 * The rows of the steward world a field's steward call can name: the pending
 * contribution, its governing root, its author's actor, the fact it
 * references, and an admitted private contribution under the same root
 * with its author's open proposal.
 */
type CellStewardRow =
	'contribution' | 'root' | 'author' | 'fact_ref' | 'proposal' | 'proposal_cell';

/** How a `view` field of a cell verb meets the steward: what its call names, and whether it admits. */
interface CellStewardField {
	/** The steward world's row the call names in the field; default `contribution`, for a field naming a cell by uuid. */
	readonly names?: CellStewardRow;
	/**
	 * Why the moderator is admitted here, so the call answers unlike a nil
	 * id: where `cell_steward.ts` says the steward arm applies, or a verb of
	 * the review authority. With none, the call must answer as a nil id.
	 */
	readonly admitted?: string;
}

const STEWARD_ARM_READ =
	'the steward arm: `cell_get` reads a pending or rejected contribution to a reviewer of its governing root';
const STEWARD_ARM_LIST =
	"the steward arm of `cell_list`'s general predicate: a reviewer of the governing root lists a pending or rejected contribution, whichever filter finds it";
const REVIEW_AUTHORITY =
	'the review authority: a reviewer of the governing root reaches any contribution under it, whatever its review state or visibility, and its proposals';

/**
 * The `view` fields of the cell verbs that name something other than a cell
 * by uuid, or that admit the steward — each checked both ways: a listed
 * admission that answers as a nil id fails, and so does an unlisted field
 * that answers otherwise. Every other `view` field of a cell verb names the
 * pending contribution and must answer as a nil id; the field set is derived
 * from the specs (`find_masked_id_fields`), so a new one is held without an
 * entry. The levels are read from the specs too, which `docs/security.md`'s
 * cell verb table holds both ways
 * (`src/test/auth/cell_action_specs.verb_table.test.ts`), so a field moved off
 * `view` drops out of these rows only with the table's row changed.
 */
const CELL_STEWARD_FIELDS: Readonly<Record<string, CellStewardField>> = {
	'cell_get.id': { admitted: STEWARD_ARM_READ },
	'cell_list.ids[]': { admitted: STEWARD_ARM_LIST },
	'cell_list.created_by': { names: 'author', admitted: STEWARD_ARM_LIST },
	'cell_list.root_id': { names: 'root', admitted: STEWARD_ARM_LIST },
	'cell_list.ref': { names: 'fact_ref', admitted: STEWARD_ARM_LIST },
	'cell_review.cell_id': { admitted: REVIEW_AUTHORITY },
	'cell_review_list.cell_id': { admitted: REVIEW_AUTHORITY },
	'cell_proposal_list.cell_id': { names: 'proposal_cell', admitted: REVIEW_AUTHORITY },
	'cell_proposal_list.root_id': { names: 'root', admitted: REVIEW_AUTHORITY },
	'cell_proposal_review.proposal_id': { names: 'proposal', admitted: REVIEW_AUTHORITY }
};

/** A `view` field of a cell verb, as the steward rows call it. */
interface CellStewardCase {
	readonly method: string;
	readonly field: IdMaskedField;
	/** `method.path`, the `CELL_STEWARD_FIELDS` key. */
	readonly key: string;
}

/** Every field of the declared cell verbs whose `id_access` is `view`, in spec then path order. */
const CELL_STEWARD_CASES: ReadonlyArray<CellStewardCase> = all_cell_action_specs.flatMap((spec) =>
	find_masked_id_fields(spec, {})
		.filter((field) => field.token === 'view')
		.map((field) => ({ method: spec.method, field, key: `${spec.method}.${field.path}` }))
);

/**
 * The steward table held to the derived fields: each has a spine seeder
 * (whose params the call builds on), a field naming no uuid says what it
 * names, and no entry names a field the specs don't declare `view`.
 */
const check_cell_steward_fields = (): Array<string> => {
	const problems: Array<string> = [];
	const keys = new Set(CELL_STEWARD_CASES.map((c) => c.key));
	for (const { method, field, key } of CELL_STEWARD_CASES) {
		if (!Object.hasOwn(SPINE_ID_SEEDERS, method)) {
			problems.push(`no spine seeder for ${method}: the steward call builds on its params`);
		}
		if (field.detected !== 'uuid' && !CELL_STEWARD_FIELDS[key]?.names) {
			problems.push(`${key} names no uuid (${field.detected}): say what its steward call names`);
		}
	}
	for (const key of Object.keys(CELL_STEWARD_FIELDS)) {
		if (!keys.has(key))
			problems.push(`stale steward entry: ${key} is no view field of a cell verb`);
	}
	return problems;
};

/** Options for `describe_cell_rules_cross_tests`. */
export interface CellRulesCrossTestOptions extends RpcPathCapabilityGatedCrossSuiteOptions {
	/**
	 * The role the owner-guard case grants, which the `CELL_ROLE_HOLDER_USERNAME`
	 * account the setup seeds must hold and the backend's cell role registry
	 * must know — `cell_grant_role`'s role, and its default `CELL_EDITOR_ROLE`.
	 * It must not be `ROLE_ADMIN` (an admin reaches every cell; `cell_grant_role`
	 * refuses it too, and both suites share the role): the call throws.
	 * `ROLE_KEEPER` serves a backend
	 * with only the builtin roles.
	 */
	readonly role?: string;
}

/**
 * Cross-backend parity for the verb-level cell rules:
 *
 * - **no listing form returns a deleted cell**, whatever grants it kept — to
 *   its owner, a `viewer` grantee and a global admin (granted too), a private
 *   cell deleted with its grants and its edges left in place is gone from
 *   `cell_list` (general and by `ids`), `shared_with: 'me'` (the grantee and
 *   the admin), `cell_field_list` and `cell_item_list` in both directions,
 *   and `cell_get` (404 `cell_not_found`); a live twin with the same grants
 *   and edges stays in every list, and both were listed before the delete.
 * - **`shared_with: 'me'` leaves out a cell the caller owns** — an owner can't
 *   grant itself, so the role holder grants its own role on a cell it owns;
 *   that cell stays out of its `shared_with` list while another owner's cell
 *   carrying the same grant is in it, and its general list has both.
 * - **a system cell is edited by a global admin alone** — an owner grants an
 *   `editor` grant, which edits, then the owner's account is purged
 *   (`account_purge`), leaving the cell's `created_by` null; the grantee still
 *   reads it (`can_edit: false`), its edit is refused 404 `cell_not_found` as
 *   any edit it can't make is, and a global admin's edit succeeds.
 * - **listing a root's proposals needs a moderator role there** (with
 *   `capabilities.cell_gated_create`) — a holder of `SPINE_PARTICIPANT_ROLE`
 *   scoped to a `space` root lists none of another author's open proposals
 *   under it, by root, by cell or unfiltered, while a holder of
 *   `SPINE_MODERATOR_ROLE` there lists it each way.
 * - **a deleted root has no reviewer** (with `capabilities.cell_gated_create`)
 *   — a global admin and a moderator of a `space` root list an author's open
 *   proposal under it, by root, by cell and unfiltered, until the root is
 *   deleted, and then list none, while its author still lists it.
 * - **a grantee revokes its own grant and no other's** — of an `editor` and a
 *   `viewer` grantee of one private cell, each revoking the other's grant is
 *   refused 404 `cell_grant_not_found` and both still read the cell; the
 *   editor's revoke of its own answers `still_admitted: false` and it reads
 *   the cell no more, while on a public cell a self-revoke answers `true`.
 * - **a root's owner doesn't steward a contribution no review holds** — a
 *   private contribution under a public root, by another account, answers
 *   the root's owner 404 `cell_not_found` until a grant admits it: without a
 *   contribution authorizer it is unreviewed (`review_state` null, where the
 *   steward arm's SQL is NULL rather than false), with an authorizer that
 *   admits it at once (the test authorizer, under the root's policy) it is
 *   admitted.
 * - **a steward stays where stewards read** (with `cell_gated_create`) — a
 *   moderator of a `space` root, on a pending private post under it that it
 *   can't otherwise view, is answered as a nil id (status, body, headers but
 *   the volatile ones, `Set-Cookie` lines: `to_id_seeded_answer`) at every
 *   `view` field of the cell verbs, but where `cell_steward.ts` says the
 *   steward arm applies (`cell_get`, `cell_list`) or the review authority
 *   reaches (`cell_review`, `cell_review_list`, the proposal verbs), where it
 *   must answer otherwise. One case per field, derived from the specs'
 *   `id_access` (`all_cell_action_specs`), its params the spine seeder's
 *   (`SPINE_ID_SEEDERS`) with the field naming the steward's row; the
 *   exceptions are a table checked both ways, so a verb that starts or stops
 *   admitting a steward fails. A field answered as nil is then called with a
 *   row the moderator reaches, which must answer unlike nil, so a field the
 *   call never reaches fails; an admitted listing lists the contribution
 *   alone, never the admitted private post beside it. A field naming something other than a cell
 *   names what would find the post: `cell_list`'s `created_by` its author,
 *   its `root_id` the root, its `ref` a fact the post references (also
 *   `fact_serving`); the proposal fields name an admitted private post's open
 *   proposal, which the review authority reaches and no steward reads.
 * - **the far end of an edge** (with `cell_gated_create`) — a public parent
 *   holding that post and a public sibling, as items and as fields: the post
 *   is absent from the parent's `cell_get` bundle (fields and items),
 *   `cell_field_list` and `cell_item_list` for the moderator, and present for
 *   the keeper; `cell_item_move` answers its slot, to the moderator editing
 *   the parent, as it answers an empty one; and a moderator's revoke of its
 *   own grant on a post taken down after the grant answers `still_admitted:
 *   false`, while it still reads the post as its steward. The fact route's
 *   steward read is `cell_moderator`'s.
 *
 * The owner-guard case seeds `CELL_ROLE_HOLDER_USERNAME` holding `role`, as
 * `describe_cell_grant_role_cross_tests` does; `describe_spine_cross_suites`
 * passes both suites `suite_roles.cell_grant`. Gated on
 * `capabilities.cell_relations` (the deleted-cell case also `cell_crud`, the
 * system-cell case also `account_lifecycle`), and the proposal, deleted-root,
 * steward and far-end cases on `capabilities.cell_gated_create`, which only the
 * reference spines declare.
 *
 * `cell_clone`'s child load (`query_cell_load_many_within`) is not a listing
 * form here: the item list filters its ids first, so its deleted-cell clause
 * is held in-process only.
 */
export const describe_cell_rules_cross_tests = (options: CellRulesCrossTestOptions): void => {
	const { setup_test, capabilities } = options;
	const rpc_path = options.rpc_path ?? SPINE_RPC_PATH;
	const role = options.role ?? CELL_EDITOR_ROLE;
	if (role === ROLE_ADMIN) {
		throw new Error(
			'describe_cell_rules_cross_tests: `role` must not be admin — an admin reaches every ' +
				'cell, and cell_grant_role, which shares the role, refuses it'
		);
	}

	type Fixture = Awaited<ReturnType<typeof setup_test>>;
	type Headers = Record<string, string>;

	const call = (
		fixture: Fixture,
		method: string,
		params: Record<string, unknown>,
		h: Headers
	): Promise<RpcResult> => cross_rpc_call(fixture.transport, rpc_path, method, params, h);

	const create = async (
		fixture: Fixture,
		h: Headers,
		params: Record<string, unknown>
	): Promise<CellJson> =>
		expect_output(await call(fixture, 'cell_create', { data: {}, ...params }, h), CellCreateOutput)
			.cell;

	const grant_actor = async (
		fixture: Fixture,
		h: Headers,
		cell_id: string,
		actor_id: string,
		level: 'viewer' | 'editor'
	): Promise<void> => {
		expect_output(
			await call(
				fixture,
				'cell_grant_create',
				{ cell_id, level, principal: { kind: 'actor', actor_id } },
				h
			),
			CellGrantCreateOutput
		);
	};

	const grant_role = async (fixture: Fixture, h: Headers, cell_id: string): Promise<void> => {
		expect_output(
			await call(
				fixture,
				'cell_grant_create',
				{ cell_id, level: 'viewer', principal: { kind: 'role', role } },
				h
			),
			CellGrantCreateOutput
		);
	};

	/** The ids of the cells `cell_list` answers `h` with `params`. */
	const list_ids = async (
		fixture: Fixture,
		h: Headers,
		params: Record<string, unknown>
	): Promise<Array<string>> =>
		expect_output(
			await call(fixture, 'cell_list', { limit: CELL_LIST_LIMIT_MAX, ...params }, h),
			CellListOutput
		).cells.map((c) => c.id);

	/** The far ends of the fields `cell_field_list` answers `h` with `params`. */
	const field_ends = async (
		fixture: Fixture,
		h: Headers,
		params: { source_id: string } | { target_id: string }
	): Promise<Array<string>> =>
		expect_output(
			await call(fixture, 'cell_field_list', params, h),
			CellFieldListOutput
		).fields.map((f) => ('source_id' in params ? f.target_id : f.source_id));

	/** The far ends of the items `cell_item_list` answers `h` with `params`. */
	const item_ends = async (
		fixture: Fixture,
		h: Headers,
		params: { parent_id: string } | { child_id: string }
	): Promise<Array<string>> =>
		expect_output(await call(fixture, 'cell_item_list', params, h), CellItemListOutput).items.map(
			(i) => ('parent_id' in params ? i.child_id : i.parent_id)
		);

	type Account = Awaited<ReturnType<Fixture['create_account']>>;

	/** Assign `scoped_role` at `root_id` to `account_id`, as the keeper. */
	const assign_at_root = async (
		fixture: Fixture,
		account_id: string,
		scoped_role: string,
		root_id: string
	): Promise<void> => {
		expect_output(
			await call(
				fixture,
				'role_grant_assign',
				{
					to_account_id: account_id,
					role: scoped_role,
					scope_kind: SPINE_SCOPE_KIND,
					scope_id: root_id
				},
				fixture.create_session_headers()
			),
			RoleGrantAssignOutput
		);
	};

	/** An admin-owned public `space` root under `TEST_SPACE_POLICY`, which reviews a `post`. */
	const create_space = (fixture: Fixture): Promise<CellJson> =>
		create(fixture, fixture.create_session_headers(), {
			kind: SPACE_CELL_KIND,
			policy: TEST_SPACE_POLICY,
			visibility: 'public'
		});

	/** A private pending `post` by `author` under `root_id`. */
	const pending_post = async (
		fixture: Fixture,
		author: Account,
		root_id: string,
		data: Record<string, unknown> = {}
	): Promise<CellJson> => {
		const post = await create(fixture, author.create_session_headers(), {
			kind: 'post',
			parent_id: root_id,
			data
		});
		assert.strictEqual(post.review_state, 'pending', 'the space policy reviews a post');
		return post;
	};

	/** What a steward row's calls name: the steward world. */
	interface StewardWorld {
		readonly root: CellJson;
		readonly author: Account;
		/** A private pending post by `author` under `root`, which a moderator of `root` stewards. */
		readonly contribution: CellJson;
		/** A private post by `author` under `root`, admitted, which no moderator reads. */
		readonly proposal_cell: CellJson;
		/** `author`'s open proposal on `proposal_cell`. */
		readonly proposal_id: string;
		/** A fact `contribution` references, on a backend serving facts. */
		readonly fact_ref: string | undefined;
	}

	/**
	 * A `space` root, a `participant` author's pending private post under it,
	 * and its admitted private post with a staged edit; with `with_fact`, the
	 * pending post references a fact its author holds. Names are fixed, so two
	 * backends' runs of one test send the same bytes.
	 */
	const create_steward_world = async (
		fixture: Fixture,
		with_fact: boolean
	): Promise<StewardWorld> => {
		const admin_h = fixture.create_session_headers();
		const root = await create_space(fixture);
		const author = await fixture.create_account({
			username: 'rules_steward_author',
			roles: [PARTICIPATION_ROLE]
		});
		const author_h = author.create_session_headers();
		const fact_ref =
			with_fact && capabilities.fact_serving
				? await cross_put_fact(fixture, rpc_path, {
						content: 'cell rules: a fact a pending post references',
						holder: author.actor.id
					})
				: undefined;
		const contribution = await pending_post(
			fixture,
			author,
			root.id,
			fact_ref === undefined ? {} : { cover: fact_ref }
		);
		const proposal_cell = await pending_post(fixture, author, root.id);
		expect_output(
			await call(
				fixture,
				'cell_review',
				{ cell_id: proposal_cell.id, verdict: 'admit', expected_revision: 0 },
				admin_h
			),
			CellReviewOutput
		);
		const staged = expect_output(
			await call(
				fixture,
				'cell_update',
				{ cell_id: proposal_cell.id, data: { label: 'proposed' } },
				author_h
			),
			CellUpdateOutput
		);
		assert.ok(staged.proposal, 'the edit of an admitted post is staged');
		return {
			root,
			author,
			contribution,
			proposal_cell,
			proposal_id: staged.proposal.id,
			fact_ref
		};
	};

	const steward_row_value = (world: StewardWorld, row: CellStewardRow): string => {
		switch (row) {
			case 'contribution':
				return world.contribution.id;
			case 'root':
				return world.root.id;
			case 'author':
				return world.author.actor.id;
			case 'fact_ref':
				assert.ok(world.fact_ref !== undefined, 'the steward world put no fact');
				return world.fact_ref;
			case 'proposal':
				return world.proposal_id;
			case 'proposal_cell':
				return world.proposal_cell.id;
		}
	};

	describe('cell rules (parity)', () => {
		test_if(
			requires(capabilities, ['cell_crud', 'cell_relations']),
			'no listing form returns a deleted cell, whatever grants it kept: owner, grantee, admin',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'rules_tomb_owner' });
				const grantee = await fixture.create_account({ username: 'rules_tomb_grantee' });
				const owner_h = owner.create_session_headers();
				const admin_h = fixture.create_session_headers();

				// a public parent and a public far end, so every caller lists their
				// edges; the private deleted cell and its live twin sit between them
				const parent = await create(fixture, owner_h, { kind: 'note', visibility: 'public' });
				const far = await create(fixture, owner_h, { kind: 'note', visibility: 'public' });
				const doomed = await create(fixture, owner_h, { kind: 'note' });
				const live = await create(fixture, owner_h, { kind: 'note' });

				const first = fractional_index_between(null, null, { jitter: false });
				const second = fractional_index_between(first, null, { jitter: false });
				for (const [cell, name, position] of [
					[doomed, 'doomed', first],
					[live, 'live', second]
				] as const) {
					// grants the delete leaves in place, the admin's too, so its
					// `shared_with` list has a row to keep or drop
					await grant_actor(fixture, owner_h, cell.id, grantee.actor.id, 'viewer');
					await grant_actor(fixture, owner_h, cell.id, fixture.actor.id, 'viewer');
					// edges with the cell at each end
					expect_output(
						await call(
							fixture,
							'cell_field_set',
							{ source_id: parent.id, name, target_id: cell.id },
							owner_h
						),
						CellFieldSetOutput
					);
					expect_output(
						await call(
							fixture,
							'cell_field_set',
							{ source_id: cell.id, name: 'far', target_id: far.id },
							owner_h
						),
						CellFieldSetOutput
					);
					expect_output(
						await call(
							fixture,
							'cell_item_insert',
							{ parent_id: parent.id, child_id: cell.id, position },
							owner_h
						),
						CellItemInsertOutput
					);
					expect_output(
						await call(
							fixture,
							'cell_item_insert',
							{ parent_id: cell.id, child_id: far.id, position: first },
							owner_h
						),
						CellItemInsertOutput
					);
				}

				const callers: ReadonlyArray<{ label: string; h: Headers; shared: boolean }> = [
					{ label: 'owner', h: owner_h, shared: false },
					{ label: 'grantee', h: grantee.create_session_headers(), shared: true },
					{ label: 'admin', h: admin_h, shared: true }
				];
				const ids = [doomed.id, live.id];
				/** Every listing form, each with the ids it answers `h` among `ids`. */
				const listings = async (
					h: Headers,
					shared: boolean
				): Promise<Array<[string, Array<string>]>> => {
					const forms: Array<[string, Array<string>]> = [
						['cell_list', await list_ids(fixture, h, {})],
						['cell_list ids', await list_ids(fixture, h, { ids })],
						['cell_field_list forward', await field_ends(fixture, h, { source_id: parent.id })],
						['cell_field_list reverse', await field_ends(fixture, h, { target_id: far.id })],
						['cell_item_list forward', await item_ends(fixture, h, { parent_id: parent.id })],
						['cell_item_list reverse', await item_ends(fixture, h, { child_id: far.id })]
					];
					if (shared) {
						forms.push(['shared_with', await list_ids(fixture, h, { shared_with: 'me' })]);
					}
					return forms.map(([form, got]) => [form, ids.filter((id) => got.includes(id))]);
				};

				// the control: before the delete, every form lists both
				for (const { label, h, shared } of callers) {
					for (const [form, got] of await listings(h, shared)) {
						assert.deepStrictEqual(got, ids, `${label} ${form}: before the delete`);
					}
				}

				expect_output(
					await call(fixture, 'cell_delete', { cell_id: doomed.id }, owner_h),
					CellDeleteOutput
				);

				for (const { label, h, shared } of callers) {
					for (const [form, got] of await listings(h, shared)) {
						assert.deepStrictEqual(got, [live.id], `${label} ${form}: the deleted cell listed`);
					}
					const gone = await call(fixture, 'cell_get', { id: doomed.id }, h);
					assert.strictEqual(gone.status, 404, `${label} cell_get: ${JSON.stringify(gone)}`);
					assert.strictEqual(error_reason(gone), ERROR_CELL_NOT_FOUND, `${label} cell_get`);
				}
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			"shared_with: 'me' leaves out a cell the caller owns that grants its own role",
			async () => {
				const fixture = await setup_test();
				const holder = fixture.extra_accounts[CELL_ROLE_HOLDER_USERNAME];
				assert.ok(holder, `fixture must seed the ${CELL_ROLE_HOLDER_USERNAME} extra account`);
				const holder_h = holder.create_session_headers();
				const other = await fixture.create_account({ username: 'rules_shared_other' });
				const other_h = other.create_session_headers();

				// an owner can't grant itself, so the holder grants its own role
				const own = await create(fixture, holder_h, { kind: 'note' });
				await grant_role(fixture, holder_h, own.id);
				// the control: another owner's cell carrying the same grant
				const theirs = await create(fixture, other_h, { kind: 'note' });
				await grant_role(fixture, other_h, theirs.id);

				const shared = await list_ids(fixture, holder_h, { shared_with: 'me' });
				assert.ok(shared.includes(theirs.id), "another owner's role-granted cell is shared");
				assert.ok(!shared.includes(own.id), 'a cell the caller owns is never shared with it');
				const general = await list_ids(fixture, holder_h, {});
				assert.ok(
					general.includes(own.id) && general.includes(theirs.id),
					'the general list has both'
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_relations', 'account_lifecycle']),
			'a system cell is edited by a global admin alone: a purged owner leaves its editor grant viewing',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'rules_system_owner' });
				const editor = await fixture.create_account({ username: 'rules_system_editor' });
				const owner_h = owner.create_session_headers();
				const editor_h = editor.create_session_headers();
				const admin_h = fixture.create_session_headers();

				const cell = await create(fixture, owner_h, { kind: 'note' });
				await grant_actor(fixture, owner_h, cell.id, editor.actor.id, 'editor');
				// the control: the grant edits while the cell has an owner
				const edited = expect_output(
					await call(fixture, 'cell_update', { cell_id: cell.id, data: { label: 'a' } }, editor_h),
					CellUpdateOutput
				);
				assert.strictEqual(edited.cell.updated_by, editor.actor.id);

				// `created_by` is `ON DELETE SET NULL`: the purge makes it a system cell
				await cross_account_purge(fixture, rpc_path, owner.account.id);

				const seen = expect_output(
					await call(fixture, 'cell_get', { id: cell.id }, editor_h),
					CellGetOutput
				);
				assert.strictEqual(seen.cell.created_by, null, 'the purge leaves a system cell');
				assert.strictEqual(seen.can_edit, false, 'an editor grant on a system cell gives view');

				const refused = await call(
					fixture,
					'cell_update',
					{ cell_id: cell.id, data: { label: 'b' } },
					editor_h
				);
				assert.strictEqual(refused.status, 404, `the grantee's edit: ${JSON.stringify(refused)}`);
				assert.strictEqual(error_reason(refused), ERROR_CELL_NOT_FOUND);

				const by_admin = expect_output(
					await call(fixture, 'cell_update', { cell_id: cell.id, data: { label: 'c' } }, admin_h),
					CellUpdateOutput
				);
				assert.strictEqual(by_admin.cell.updated_by, fixture.actor.id);
				assert.deepStrictEqual(by_admin.cell.data, { label: 'c' });
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			"listing a root's proposals needs a moderator role there, not any role",
			async () => {
				const fixture = await setup_test();
				const admin_h = fixture.create_session_headers();
				const root = await create_space(fixture);
				const author = await fixture.create_account({
					username: 'rules_proposal_author',
					roles: [PARTICIPATION_ROLE]
				});
				const author_h = author.create_session_headers();
				const post = await create(fixture, author_h, {
					kind: 'post',
					data: { label: 'v0' },
					parent_id: root.id,
					visibility: 'public'
				});
				assert.strictEqual(post.review_state, 'pending', 'the space policy reviews a post');
				expect_output(
					await call(
						fixture,
						'cell_review',
						{ cell_id: post.id, verdict: 'admit', expected_revision: 0 },
						admin_h
					),
					CellReviewOutput
				);
				const staged = expect_output(
					await call(fixture, 'cell_update', { cell_id: post.id, data: { label: 'v1' } }, author_h),
					CellUpdateOutput
				);
				assert.ok(staged.proposal, 'the edit is staged');
				const proposal_id = staged.proposal.id;

				/** A fresh account holding `scoped_role` at the root, assigned by the keeper. */
				const holder_at_root = async (username: string, scoped_role: string) => {
					const who = await fixture.create_account({ username });
					await assign_at_root(fixture, who.account.id, scoped_role, root.id);
					return who.create_session_headers();
				};
				const participant_h = await holder_at_root(
					'rules_root_participant',
					SPINE_PARTICIPANT_ROLE
				);
				const moderator_h = await holder_at_root('rules_root_moderator', SPINE_MODERATOR_ROLE);

				for (const params of [{ root_id: root.id }, { cell_id: post.id }, {}]) {
					const listed = async (h: Headers) =>
						expect_output(
							await call(fixture, 'cell_proposal_list', params, h),
							CellProposalListOutput
						).proposals.map((p) => p.id);
					const filter = JSON.stringify(params);
					assert.deepStrictEqual(await listed(moderator_h), [proposal_id], `moderator ${filter}`);
					assert.deepStrictEqual(await listed(participant_h), [], `participant ${filter}`);
				}
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			'a deleted root has no reviewer: an admin and its moderator list none of its proposals',
			async () => {
				const fixture = await setup_test();
				const admin_h = fixture.create_session_headers();
				const root = await create_space(fixture);
				const author = await fixture.create_account({
					username: 'rules_deleted_root_author',
					roles: [PARTICIPATION_ROLE]
				});
				const author_h = author.create_session_headers();
				const post = await create(fixture, author_h, {
					kind: 'post',
					data: { label: 'v0' },
					parent_id: root.id,
					visibility: 'public'
				});
				expect_output(
					await call(
						fixture,
						'cell_review',
						{ cell_id: post.id, verdict: 'admit', expected_revision: 0 },
						admin_h
					),
					CellReviewOutput
				);
				const staged = expect_output(
					await call(fixture, 'cell_update', { cell_id: post.id, data: { label: 'v1' } }, author_h),
					CellUpdateOutput
				);
				assert.ok(staged.proposal, 'the edit is staged');
				const proposal_id = staged.proposal.id;
				const moderator = await fixture.create_account({
					username: 'rules_deleted_root_moderator'
				});
				await assign_at_root(fixture, moderator.account.id, SPINE_MODERATOR_ROLE, root.id);
				const moderator_h = moderator.create_session_headers();

				const filters = [{ root_id: root.id }, { cell_id: post.id }, {}];
				const listed = async (params: Record<string, unknown>, h: Headers) =>
					expect_output(
						await call(fixture, 'cell_proposal_list', params, h),
						CellProposalListOutput
					).proposals.map((p) => p.id);
				for (const params of filters) {
					const filter = JSON.stringify(params);
					assert.deepStrictEqual(
						await listed(params, admin_h),
						[proposal_id],
						`live: admin ${filter}`
					);
					assert.deepStrictEqual(
						await listed(params, moderator_h),
						[proposal_id],
						`live: moderator ${filter}`
					);
				}

				expect_output(
					await call(fixture, 'cell_delete', { cell_id: root.id }, admin_h),
					CellDeleteOutput
				);
				for (const params of filters) {
					const filter = JSON.stringify(params);
					assert.deepStrictEqual(await listed(params, admin_h), [], `deleted: admin ${filter}`);
					assert.deepStrictEqual(
						await listed(params, moderator_h),
						[],
						`deleted: moderator ${filter}`
					);
					assert.deepStrictEqual(
						await listed(params, author_h),
						[proposal_id],
						`deleted: the author ${filter}`
					);
				}
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			"a grantee revokes its own grant, and no other grantee's on the same cell",
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'rules_revoke_owner' });
				const editor = await fixture.create_account({ username: 'rules_revoke_editor' });
				const viewer = await fixture.create_account({ username: 'rules_revoke_viewer' });
				const owner_h = owner.create_session_headers();
				const editor_h = editor.create_session_headers();
				const viewer_h = viewer.create_session_headers();

				const cell = await create(fixture, owner_h, { kind: 'note' });
				const grant_to = async (cell_id: string, who: Account, level: 'viewer' | 'editor') =>
					expect_output(
						await call(
							fixture,
							'cell_grant_create',
							{ cell_id, level, principal: { kind: 'actor', actor_id: who.actor.id } },
							owner_h
						),
						CellGrantCreateOutput
					).grant.id;
				const editor_grant = await grant_to(cell.id, editor, 'editor');
				const viewer_grant = await grant_to(cell.id, viewer, 'viewer');
				const revoke = (grant_id: string, h: Headers) =>
					call(fixture, 'cell_grant_revoke', { grant_id }, h);
				const reads = async (h: Headers): Promise<number> =>
					(await call(fixture, 'cell_get', { id: cell.id }, h)).status;

				// another grantee's grant answers the 404 mask, whatever the revoker's level
				for (const [label, grant_id, h] of [
					['the editor revoking the viewer', viewer_grant, editor_h],
					['the viewer revoking the editor', editor_grant, viewer_h]
				] as const) {
					const refused = await revoke(grant_id, h);
					assert.strictEqual(refused.status, 404, `${label}: ${JSON.stringify(refused)}`);
					assert.strictEqual(error_reason(refused), ERROR_CELL_GRANT_NOT_FOUND, label);
				}
				assert.strictEqual(await reads(editor_h), 200, 'the editor still reads the cell');
				assert.strictEqual(await reads(viewer_h), 200, 'the viewer still reads the cell');

				// its own grant goes, and with it the only thing that admitted it
				const own = expect_output(await revoke(editor_grant, editor_h), CellGrantRevokeOutput);
				assert.strictEqual(own.still_admitted, false, 'a private cell admits no one ungranted');
				assert.strictEqual(await reads(editor_h), 404, "the editor's own revoke took");
				assert.strictEqual(await reads(viewer_h), 200, "the viewer's grant stays");

				// the control: on a public cell the revoker is still admitted
				const open = await create(fixture, owner_h, { kind: 'note', visibility: 'public' });
				const open_grant = await grant_to(open.id, viewer, 'viewer');
				const kept = expect_output(await revoke(open_grant, viewer_h), CellGrantRevokeOutput);
				assert.strictEqual(kept.still_admitted, true, 'a public cell still admits the revoker');
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			"a root's owner reads another's private contribution under it, unreviewed or admitted, as a missing cell",
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'rules_unreviewed_owner' });
				const author = await fixture.create_account({ username: 'rules_unreviewed_author' });
				const owner_h = owner.create_session_headers();
				const author_h = author.create_session_headers();

				// without a contribution authorizer a contribution is never
				// reviewed (`review_state` null), and a root takes no policy; with
				// the test authorizer the root's policy admits it at once
				const gated = capabilities.cell_gated_create;
				const root = await create(fixture, owner_h, {
					kind: 'note',
					visibility: 'public',
					...(gated && { policy: { note: { review_required: false } } })
				});
				const contribution = await create(fixture, author_h, {
					kind: 'note',
					parent_id: root.id
				});
				assert.strictEqual(contribution.root_id, root.id, 'the contribution is under the root');
				assert.strictEqual(contribution.visibility, 'private', 'the contribution is private');
				// null where no authorizer is mounted, admitted where one admits at
				// once (a consumer's, or the test authorizer under this root's
				// policy): never pending or rejected, the states the steward arm reads
				assert.include<string | null>(
					gated ? ['admitted'] : [null, 'admitted'],
					contribution.review_state,
					'no review the steward arm reads'
				);

				// the root's owner reviews under it, but the steward arm reads only a
				// pending or rejected contribution, and nothing else admits it
				const hidden = await call(fixture, 'cell_get', { id: contribution.id }, owner_h);
				assert.strictEqual(hidden.status, 404, `the root's owner: ${JSON.stringify(hidden)}`);
				assert.strictEqual(error_reason(hidden), ERROR_CELL_NOT_FOUND, "the root's owner");

				// the control: a grant admits the owner, so the cell is there to read
				await grant_actor(fixture, author_h, contribution.id, owner.actor.id, 'viewer');
				expect_output(
					await call(fixture, 'cell_get', { id: contribution.id }, owner_h),
					CellGetOutput
				);
			}
		);

		/**
		 * A moderator of a `space` root, a pending private post under it the
		 * moderator stewards, and a public parent the keeper owns holding the
		 * post and a public sibling as items and as fields, at the first two
		 * of `positions`; the third is empty and the fourth free.
		 */
		const setup_far_end = async () => {
			const fixture = await setup_test();
			const admin_h = fixture.create_session_headers();
			const root = await create_space(fixture);
			const author = await fixture.create_account({
				username: 'rules_far_author',
				roles: [PARTICIPATION_ROLE]
			});
			const moderator = await fixture.create_account({ username: 'rules_far_moderator' });
			await assign_at_root(fixture, moderator.account.id, SPINE_MODERATOR_ROLE, root.id);
			const post = await pending_post(fixture, author, root.id);
			const parent = await create(fixture, admin_h, { kind: 'note', visibility: 'public' });
			const sibling = await create(fixture, admin_h, { kind: 'note', visibility: 'public' });
			const positions: Array<string> = [];
			for (let i = 0; i < 4; i++) {
				positions.push(fractional_index_between(positions.at(-1) ?? null, null, { jitter: false }));
			}
			for (const [name, cell, position] of [
				['sibling', sibling, positions[0]!],
				['post', post, positions[1]!]
			] as const) {
				expect_output(
					await call(
						fixture,
						'cell_field_set',
						{ source_id: parent.id, name, target_id: cell.id },
						admin_h
					),
					CellFieldSetOutput
				);
				expect_output(
					await call(
						fixture,
						'cell_item_insert',
						{ parent_id: parent.id, child_id: cell.id, position },
						admin_h
					),
					CellItemInsertOutput
				);
			}
			const moderator_h = moderator.create_session_headers();
			// the moderator stewards the post: it reads it by id
			const read = expect_output(
				await call(fixture, 'cell_get', { id: post.id }, moderator_h),
				CellGetOutput
			);
			assert.strictEqual(read.cell.id, post.id, 'the moderator stewards the post');
			return {
				fixture,
				admin_h,
				author,
				moderator,
				moderator_h,
				root,
				post,
				parent,
				sibling,
				positions
			};
		};

		test_if(
			requires(capabilities, ['cell_gated_create']),
			"the far end of an edge: a stewarded post is absent from its parent's bundle and relation lists",
			async () => {
				const { fixture, admin_h, moderator_h, post, parent, sibling } = await setup_far_end();
				/** Each form's far ends of the parent's edges, as `h` reads them. */
				const ends = async (h: Headers): Promise<Record<string, Array<string>>> => {
					const bundle = expect_output(
						await call(fixture, 'cell_get', { id: parent.id }, h),
						CellGetOutput
					);
					return {
						'cell_get fields': bundle.fields.map((f) => f.target_id).sort(),
						'cell_get items': bundle.items.map((i) => i.child_id).sort(),
						cell_field_list: (await field_ends(fixture, h, { source_id: parent.id })).sort(),
						cell_item_list: (await item_ends(fixture, h, { parent_id: parent.id })).sort()
					};
				};
				const both = [sibling.id, post.id].sort();
				for (const [form, got] of Object.entries(await ends(moderator_h))) {
					assert.deepStrictEqual(got, [sibling.id], `${form}: the moderator finds the post`);
				}
				// the control: the keeper, who views the post, finds it at each
				for (const [form, got] of Object.entries(await ends(admin_h))) {
					assert.deepStrictEqual(got, both, `${form}: the keeper's`);
				}
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			"cell_item_move answers a stewarded child's slot as an empty slot",
			async () => {
				const { fixture, admin_h, moderator, moderator_h, parent, positions } =
					await setup_far_end();
				// the moderator edits the parent, so the slot alone decides the move
				expect_output(
					await call(
						fixture,
						'cell_grant_create',
						{
							cell_id: parent.id,
							level: 'editor',
							principal: { kind: 'actor', actor_id: moderator.actor.id }
						},
						admin_h
					),
					CellGrantCreateOutput
				);
				const [, stewarded, empty, free] = positions as [string, string, string, string];
				const move = (position: string, new_position: string, h: Headers) =>
					call(fixture, 'cell_item_move', { parent_id: parent.id, position, new_position }, h);
				const as_empty = await move(empty, free, moderator_h);
				assert.strictEqual(as_empty.status, 404, `an empty slot: ${JSON.stringify(as_empty)}`);
				const as_stewarded = await move(stewarded, free, moderator_h);
				assert.strictEqual(as_stewarded.status, as_empty.status, 'the stewarded slot: status');
				assert.deepStrictEqual(as_stewarded.error, as_empty.error, 'the stewarded slot: error');
				// the control: the keeper, who views the post, moves its slot
				const moved = expect_output(await move(stewarded, free, admin_h), CellItemMoveOutput);
				assert.strictEqual(moved.item?.position, free, 'the keeper moved the slot');
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			'a grant revoke counts no stewarding as still having access',
			async () => {
				const fixture = await setup_test();
				const admin_h = fixture.create_session_headers();
				const root = await create_space(fixture);
				const author = await fixture.create_account({
					username: 'rules_still_author',
					roles: [PARTICIPATION_ROLE]
				});
				const moderator = await fixture.create_account({ username: 'rules_still_moderator' });
				const moderator_h = moderator.create_session_headers();
				await assign_at_root(fixture, moderator.account.id, SPINE_MODERATOR_ROLE, root.id);
				// a grant made while admitted, on a post then taken down: the grant
				// admits nothing on a rejected post, and the moderator stewards it
				const post = await pending_post(fixture, author, root.id);
				const decide = async (verdict: 'admit' | 'reject') =>
					expect_output(
						await call(
							fixture,
							'cell_review',
							{ cell_id: post.id, verdict, expected_revision: 0 },
							admin_h
						),
						CellReviewOutput
					);
				await decide('admit');
				const grant_id = expect_output(
					await call(
						fixture,
						'cell_grant_create',
						{
							cell_id: post.id,
							level: 'viewer',
							principal: { kind: 'actor', actor_id: moderator.actor.id }
						},
						author.create_session_headers()
					),
					CellGrantCreateOutput
				).grant.id;
				await decide('reject');
				const read = async () =>
					expect_output(
						await call(fixture, 'cell_get', { id: post.id }, moderator_h),
						CellGetOutput
					).cell.review_state;
				assert.strictEqual(await read(), 'rejected', 'the moderator stewards the rejected post');

				const revoked = expect_output(
					await call(fixture, 'cell_grant_revoke', { grant_id }, moderator_h),
					CellGrantRevokeOutput
				);
				assert.strictEqual(revoked.still_admitted, false, 'stewarding counted as access');
				// the steward arm still reads it: still_admitted is view, not the steward's read
				assert.strictEqual(await read(), 'rejected', 'the moderator still stewards it');
			}
		);

		test("the steward rows' table names only the view fields of the cell verbs, each with a seeder", () => {
			const problems = check_cell_steward_fields();
			assert.ok(problems.length === 0, `steward table:\n  ${problems.join('\n  ')}`);
		});

		for (const { method, field, key } of CELL_STEWARD_CASES) {
			const entry: CellStewardField = Object.hasOwn(CELL_STEWARD_FIELDS, key)
				? CELL_STEWARD_FIELDS[key]!
				: {};
			const names = entry.names ?? 'contribution';
			const flags: Array<GatingCapability> =
				names === 'fact_ref' ? ['cell_gated_create', 'fact_serving'] : ['cell_gated_create'];
			test_if(
				requires(capabilities, flags),
				`a moderator stewarding a pending contribution: ${key} answers it ${entry.admitted === undefined ? 'as' : 'unlike'} a nil id`,
				async () => {
					const seeder = SPINE_ID_SEEDERS[method];
					assert.ok(seeder, `no spine seeder for ${method}`);
					const fixture = await setup_test();
					const moderator = await fixture.create_account({
						username: 'rules_steward_moderator'
					});
					const moderator_h = moderator.create_session_headers();
					const world = await create_steward_world(fixture, names === 'fact_ref');
					const value = steward_row_value(world, names);

					// the seeder's params over the moderator's own cells, so the steward
					// call and the nil call differ only at the field; where the moderator
					// owns no row of a kind (a proposal, a fact) the steward world's,
					// which the field replaces
					const own_root = await create(fixture, moderator_h, { kind: 'note' });
					const own_child = await create(fixture, moderator_h, { kind: 'note' });
					const arms: Array<IdSeederParams> = [
						seeder.params({
							owner: moderator,
							rows: {
								root_id: own_root.id,
								child_id: own_child.id,
								child_root_id: own_root.id,
								cell_id: own_child.id,
								actor_id: moderator.actor.id,
								grantee_actor_id: fixture.actor.id,
								proposal_id: world.proposal_id,
								...(world.fact_ref !== undefined && { fact_ref: world.fact_ref })
							}
						})
					].flat();
					const array = field.path.endsWith('[]');
					const one = (v: unknown): unknown => (array ? (Array.isArray(v) ? v[0] : undefined) : v);
					const wrap = (v: unknown): unknown => (array ? [v] : v);
					const params = arms.find((p) => one(get_id_field(p, field.path)) !== undefined);
					assert.ok(params, `${key}: the spine seeder's params name no value at the field`);
					const nil = Object.hasOwn(seeder.nil ?? {}, field.path)
						? seeder.nil![field.path]
						: to_nil_id(field.detected, one(get_id_field(params, field.path)));
					assert.ok(nil !== undefined, `no nil for ${key}`);

					const answer = async (p: IdSeederParams): Promise<IdSeededAnswer> =>
						to_id_seeded_answer(
							await rpc_call_raw({
								app: fixture.fresh_transport(),
								path: rpc_path,
								method,
								params: p,
								headers: moderator_h
							}),
							method
						);
					const read_contribution = () =>
						call(fixture, 'cell_get', { id: world.contribution.id }, moderator_h);

					// before its grant, the moderator can't view the contribution
					const unread = await read_contribution();
					assert.strictEqual(unread.status, 404, `before the grant: ${JSON.stringify(unread)}`);
					await assign_at_root(fixture, moderator.account.id, SPINE_MODERATOR_ROLE, world.root.id);

					const nil_answer = await answer(with_id_field(params, field.path, wrap(nil)));
					const steward = await answer(with_id_field(params, field.path, wrap(value)));
					assert.ok(
						nil_answer.status < 500,
						`${key}: a nil id answered ${JSON.stringify(nil_answer)}`
					);
					assert.ok(
						steward.status < 500,
						`${key}: the steward answered ${JSON.stringify(steward)}`
					);
					if (entry.admitted === undefined) {
						assert.deepStrictEqual(
							steward,
							nil_answer,
							`steward admitted: ${key} answers a steward unlike a nil id, where stewards don't read ` +
								`(cell_steward.ts) — a widening, or an admitted entry with its reason\n` +
								`  steward: ${JSON.stringify(steward)}\n  nil:     ${JSON.stringify(nil_answer)}`
						);
					} else {
						assert.notDeepEqual(
							steward,
							nil_answer,
							`stale steward admission: ${key} answers a steward as a nil id — drop its admitted ` +
								`entry, or restore the read (${entry.admitted})\n  answer: ${JSON.stringify(steward)}`
						);
					}

					// a listing admits the pending contribution and nothing else: no
					// steward reads the admitted private post beside it
					const listed = (steward.body as { cells?: Array<{ id: string }> } | null)?.cells;
					if (entry.admitted !== undefined && listed !== undefined) {
						assert.deepStrictEqual(
							listed.map((c) => c.id),
							[world.contribution.id],
							`${key}: the steward's listing`
						);
					}

					// the control: the grant made the moderator the contribution's steward
					expect_output(await read_contribution(), CellGetOutput);

					// the field's control, last since it may write: a row the moderator
					// reaches at the field (its own cell for a field naming the
					// contribution, else the seeder's own params) answers unlike a nil id,
					// so the field is what decides
					if (entry.admitted === undefined) {
						const own = await answer(
							names === 'contribution'
								? with_id_field(params, field.path, wrap(own_child.id))
								: params
						);
						assert.notDeepEqual(
							own,
							nil_answer,
							`${key}: the moderator's own row at the field answers as a nil id — the call never reaches the field, or the field names no cell (an entry's \`names\`)\n  answer: ${JSON.stringify(own)}`
						);
					}
				}
			);
		}
	});
};
