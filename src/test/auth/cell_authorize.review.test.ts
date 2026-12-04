/**
 * How `cell.review_state` gates `can_view_cell`'s read arms.
 *
 * A cell's effective audience is its visibility or grants **and** its
 * review admission (`cell_review_admits_audience`: unreviewed or
 * `'admitted'`, an allowlist — the pure predicate reads markers the column's
 * CHECK would refuse too). The public and viewer-grant arms require it; an
 * `editor` grant admits under `cell_review_admits_editor` (a pending
 * contribution too); the owner and global-admin arms don't. Beside it,
 * `can_steward_cell` admits a reviewer of the governing root (`root_reviewer`:
 * its manager, or a moderator holding an active scoped grant at it) to a
 * pending or rejected contribution, and nobody else. Twin of the Rust
 * `fuz_cell::cell_authz` review tables.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';
import type { Uuid } from '#lib/primitive_schemas.ts';

import {
	can_edit_cell,
	can_manage_cell,
	can_steward_cell,
	can_view_cell,
	root_reviewer
} from '#lib/auth/cell_authorize.ts';
import { builtin_role_registry, create_role_registry, ROLE_ADMIN } from '#lib/auth/role_schema.ts';
import { create_scope_kind_registry } from '#lib/auth/scope_kind_schema.ts';
import { create_cell_scope_kind } from '#lib/auth/grant_scope.ts';
import type { TestRoleGrantOverrides } from '#lib/testing/entities.ts';
import type { CellRow } from '#lib/db/cell_queries.ts';
import type { CellGrantRow } from '#lib/db/cell_grant_queries.ts';
import type { CellVisibility } from '#lib/auth/cell_action_specs.ts';
import {
	cell_review_admits_audience,
	cell_review_admits_editor,
	cell_review_is_decidable,
	cell_review_is_stewardable,
	cell_review_outcome
} from '#lib/db/cell_review.ts';
import type { RequestActorContext } from '#lib/auth/request_context.ts';
import { create_test_context } from '#lib/testing/entities.ts';

const OWNER = '11111111-1111-4111-8111-111111111111' as Uuid;
const STRANGER = '22222222-2222-4222-8222-222222222222' as Uuid;
const HOLDER = '33333333-3333-4333-8333-333333333333' as Uuid;
const ROLE_HOLDER = '44444444-4444-4444-8444-444444444444' as Uuid;
const ADMIN = '55555555-5555-4555-8555-555555555555' as Uuid;
const CELL_ID = '66666666-6666-4666-8666-666666666666' as Uuid;
const ROOT_OWNER = '88888888-8888-4888-8888-888888888888' as Uuid;
const ROOT_ID = '99999999-9999-4999-8999-999999999999' as Uuid;

/** Unreviewed, the three literals, and a marker no rule names. */
const REVIEW_STATES: Array<string | null> = [null, 'admitted', 'pending', 'rejected', 'unknown'];

const VISIBILITIES: Array<CellVisibility> = ['public', 'private'];

const MODERATOR = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' as Uuid;
const OTHER_ROOT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' as Uuid;
const MODERATOR_ROLE = 'moderator';

/** A registry with one moderator role at the cell-backed `space` kind. */
const moderated_roles = create_role_registry(
	[
		{ name: MODERATOR_ROLE, scope_authority: 'moderator', applicable_scope_kinds: ['space'] },
		{ name: 'member', applicable_scope_kinds: ['space'] }
	],
	{ scope_kinds: create_scope_kind_registry({ space: create_cell_scope_kind('space') }) }
);

/** A caller holding the given grants (each overriding the default global `admin` one). */
const ctx_with = (actor_id: Uuid, grants: Array<TestRoleGrantOverrides>): RequestActorContext => {
	const base = create_test_context(grants.map((g) => ({ actor_id, ...g })));
	return { ...base, actor: { ...base.actor, id: actor_id } };
};

const ctx = (actor_id: Uuid, roles: Array<string> = []): RequestActorContext => {
	const base = create_test_context(roles.map((role) => ({ role, actor_id })));
	return { ...base, actor: { ...base.actor, id: actor_id } };
};

const cell = (
	visibility: CellVisibility,
	review_state: string | null,
	overrides: Partial<CellRow> = {}
): CellRow => ({
	id: CELL_ID,
	data: {},
	kind: 'post',
	visibility,
	path: null,
	refs: null,
	parent_id: null,
	root_id: null,
	review_state,
	revision: 0,
	policy: null,
	created_at: '2026-01-01T00:00:00Z',
	updated_at: null,
	deleted_at: null,
	created_by: OWNER,
	updated_by: null,
	grant_count: 0,
	...overrides
});

const grant = (overrides: Partial<CellGrantRow>): CellGrantRow => ({
	id: '77777777-7777-4777-8777-777777777777' as Uuid,
	cell_id: CELL_ID,
	level: 'viewer',
	actor_id: null,
	role: null,
	scope_id: null,
	granted_by: OWNER,
	created_at: '2026-01-01T00:00:00Z',
	...overrides
});

const GRANTS: Array<CellGrantRow> = [grant({ actor_id: HOLDER }), grant({ role: 'member' })];
const EDITOR_GRANTS: Array<CellGrantRow> = [grant({ role: 'member', level: 'editor' })];

describe('cell_review_admits_audience', () => {
	test('stewardship is exactly pending or rejected', () => {
		assert.isTrue(cell_review_is_stewardable('pending'));
		assert.isTrue(cell_review_is_stewardable('rejected'));
		assert.isFalse(cell_review_is_stewardable(null));
		assert.isFalse(cell_review_is_stewardable('admitted'));
		assert.isFalse(cell_review_is_stewardable('Pending'));
	});

	test('is an allowlist over unreviewed and admitted', () => {
		assert.isTrue(cell_review_admits_audience(null));
		assert.isTrue(cell_review_admits_audience('admitted'));
		assert.isFalse(cell_review_admits_audience('pending'));
		assert.isFalse(cell_review_admits_audience('rejected'));
		assert.isFalse(cell_review_admits_audience('approved'));
		assert.isFalse(cell_review_admits_audience('Admitted'));
		assert.isFalse(cell_review_admits_audience(''));
	});

	test('editor admission adds pending, never rejected', () => {
		assert.isTrue(cell_review_admits_editor(null));
		assert.isTrue(cell_review_admits_editor('admitted'));
		assert.isTrue(cell_review_admits_editor('pending'));
		assert.isFalse(cell_review_admits_editor('rejected'));
		assert.isFalse(cell_review_admits_editor('Pending'));
		assert.isFalse(cell_review_admits_editor(''));
	});

	test('a verdict decides pending, and a reject admitted', () => {
		for (const verdict of ['admit', 'reject'] as const) {
			assert.isTrue(cell_review_is_decidable('pending', verdict), verdict);
			assert.isFalse(cell_review_is_decidable(null, verdict), verdict);
			assert.isFalse(cell_review_is_decidable('rejected', verdict), verdict);
		}
		assert.isFalse(cell_review_is_decidable('admitted', 'admit'));
		assert.isTrue(cell_review_is_decidable('admitted', 'reject'));
	});

	test('the default outcome: the latest verdict decides, none is pending', () => {
		assert.strictEqual(cell_review_outcome([]), 'pending');
		assert.strictEqual(cell_review_outcome([{ verdict: 'admit' }]), 'admitted');
		assert.strictEqual(cell_review_outcome([{ verdict: 'reject' }]), 'rejected');
		assert.strictEqual(
			cell_review_outcome([{ verdict: 'reject' }, { verdict: 'admit' }]),
			'admitted'
		);
		assert.strictEqual(
			cell_review_outcome([{ verdict: 'admit' }, { verdict: 'reject' }]),
			'rejected'
		);
	});
});

describe('can_view_cell review_state gating', () => {
	for (const review_state of REVIEW_STATES) {
		for (const visibility of VISIBILITIES) {
			const admitted = review_state === null || review_state === 'admitted';
			const editor_admitted = admitted || review_state === 'pending';
			const is_public = visibility === 'public';
			const c = cell(visibility, review_state);
			test(`${visibility} ${review_state ?? 'unreviewed'}`, () => {
				assert.strictEqual(can_view_cell(null, c, null), is_public && admitted, 'anon');
				assert.strictEqual(
					can_view_cell(ctx(STRANGER), c, GRANTS),
					is_public && admitted,
					'stranger'
				);
				assert.isTrue(can_view_cell(ctx(OWNER), c, []), 'owner');
				assert.isTrue(can_view_cell(ctx(ADMIN, [ROLE_ADMIN]), c, []), 'admin');
				assert.strictEqual(can_view_cell(ctx(HOLDER), c, GRANTS), admitted, 'actor grant');
				assert.strictEqual(
					can_view_cell(ctx(ROLE_HOLDER, ['member']), c, GRANTS),
					admitted,
					'role grant'
				);
				assert.strictEqual(
					can_edit_cell(ctx(ROLE_HOLDER, ['member']), c, EDITOR_GRANTS),
					editor_admitted,
					'role editor grant edits'
				);
				assert.strictEqual(
					can_view_cell(ctx(ROLE_HOLDER, ['member']), c, EDITOR_GRANTS),
					editor_admitted,
					'role editor grant reads what it edits'
				);
				assert.isTrue(can_edit_cell(ctx(OWNER), c, []), 'owner edits');
			});
		}
	}
});

describe('can_steward_cell', () => {
	const root = cell('public', null, { id: ROOT_ID, created_by: ROOT_OWNER });
	const contribution = (review_state: string | null, overrides: Partial<CellRow> = {}): CellRow =>
		cell('private', review_state, { parent_id: ROOT_ID, root_id: ROOT_ID, ...overrides });

	for (const review_state of REVIEW_STATES) {
		const stewardable = review_state === 'pending' || review_state === 'rejected';
		const admitted = review_state === null || review_state === 'admitted';
		test(`${review_state ?? 'unreviewed'}: the root manager alone stewards`, () => {
			const c = contribution(review_state);
			assert.isFalse(can_steward_cell(null, c, root, moderated_roles), 'anon');
			assert.strictEqual(
				can_steward_cell(ctx(ROOT_OWNER), c, root, moderated_roles),
				stewardable,
				'root owner'
			);
			assert.isFalse(can_view_cell(ctx(ROOT_OWNER), c, []), 'the root owner gains no view arm');
			assert.strictEqual(
				can_steward_cell(ctx(ADMIN, [ROLE_ADMIN]), c, root, moderated_roles),
				stewardable,
				'admin'
			);
			// the author reads through the owner arm, never the steward arm
			assert.isFalse(can_steward_cell(ctx(OWNER), c, root, moderated_roles), 'author');
			assert.isTrue(can_view_cell(ctx(OWNER), c, []), 'author views');
			assert.isFalse(can_steward_cell(ctx(STRANGER), c, root, moderated_roles), 'stranger');
			assert.isFalse(can_steward_cell(ctx(HOLDER), c, root, moderated_roles), 'grant holder');
			assert.strictEqual(can_view_cell(ctx(HOLDER), c, GRANTS), admitted, 'grant holder views');
		});
	}

	test('needs the live governing root', () => {
		const c = contribution('pending');
		const owner = ctx(ROOT_OWNER);
		assert.isTrue(can_steward_cell(owner, c, root, moderated_roles), 'control');
		assert.isFalse(
			can_steward_cell(owner, c, { ...root, deleted_at: '2026-01-02T00:00:00Z' }, moderated_roles),
			'a tombstoned root'
		);
		assert.isFalse(
			can_steward_cell(owner, c, { ...root, id: CELL_ID }, moderated_roles),
			'a root the cell does not belong to'
		);
		assert.isFalse(
			can_steward_cell(owner, { ...c, root_id: null }, root, moderated_roles),
			'a root itself'
		);
	});
});

describe('root_reviewer', () => {
	const root = cell('public', null, { id: ROOT_ID, created_by: ROOT_OWNER });
	const scoped = (overrides: TestRoleGrantOverrides = {}): TestRoleGrantOverrides => ({
		role: MODERATOR_ROLE,
		scope_kind: 'space',
		scope_id: ROOT_ID,
		...overrides
	});

	test('a manager is the root owner or a global admin', () => {
		assert.strictEqual(root_reviewer(ctx(ROOT_OWNER), root, moderated_roles), 'manager');
		assert.strictEqual(root_reviewer(ctx(ADMIN, [ROLE_ADMIN]), root, moderated_roles), 'manager');
		// a moderator who owns the root is its manager
		assert.strictEqual(
			root_reviewer(ctx_with(ROOT_OWNER, [scoped()]), root, moderated_roles),
			'manager'
		);
	});

	test('a moderator holds an active moderator-role grant scoped to the live root', () => {
		const moderator = ctx_with(MODERATOR, [scoped()]);
		assert.strictEqual(root_reviewer(moderator, root, moderated_roles), 'moderator');
		assert.isFalse(can_manage_cell(moderator, root), 'a moderator never manages');
		assert.isNull(
			root_reviewer(moderator, { ...root, deleted_at: '2026-01-02T00:00:00Z' }, moderated_roles),
			'a tombstoned root'
		);
		assert.isNull(root_reviewer(moderator, root, builtin_role_registry), 'a registry with none');
		assert.isNull(root_reviewer(null, root, moderated_roles), 'anon');
	});

	test('a NULL-owner root is moderatable', () => {
		const system_root = { ...root, created_by: null };
		assert.strictEqual(
			root_reviewer(ctx_with(MODERATOR, [scoped()]), system_root, moderated_roles),
			'moderator'
		);
		assert.isNull(root_reviewer(ctx(STRANGER), system_root, moderated_roles));
	});

	test('another root, a global grant, an expired or revoked grant, or another role confer nothing', () => {
		const refused: Array<[string, TestRoleGrantOverrides]> = [
			['another root', scoped({ scope_id: OTHER_ROOT_ID })],
			['a global grant row', scoped({ scope_kind: null, scope_id: null })],
			['an expired grant', scoped({ expires_at: '2020-01-01T00:00:00Z' })],
			['a revoked grant', scoped({ revoked_at: '2020-01-01T00:00:00Z' })],
			['a role with no scope authority', scoped({ role: 'member' })]
		];
		for (const [label, grant] of refused) {
			assert.isNull(root_reviewer(ctx_with(MODERATOR, [grant]), root, moderated_roles), label);
		}
	});

	test('can_steward_cell admits a moderator to a pending or rejected contribution alone', () => {
		const moderator = ctx_with(MODERATOR, [scoped()]);
		for (const review_state of REVIEW_STATES) {
			const c = cell('private', review_state, { parent_id: ROOT_ID, root_id: ROOT_ID });
			assert.strictEqual(
				can_steward_cell(moderator, c, root, moderated_roles),
				cell_review_is_stewardable(review_state),
				String(review_state)
			);
			assert.isFalse(
				can_steward_cell(
					ctx_with(MODERATOR, [scoped({ scope_id: OTHER_ROOT_ID })]),
					c,
					root,
					moderated_roles
				),
				`another root's moderator ${String(review_state)}`
			);
		}
	});
});
