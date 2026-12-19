/**
 * `test_cell_gated_create_authorize` — the directory-model creation policy
 * both reference spines mount: its edges, and that it reads the **global**
 * grant for its admin bypass and its `participant` role, so a scoped grant
 * satisfies neither.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';
import type { Uuid } from '#lib/primitive_schemas.ts';

import type { CellCreateAuthorizeInput } from '#lib/auth/cell_create_authorize.ts';
import type { RequestActorContext } from '#lib/auth/request_context.ts';
import { ROLE_ADMIN } from '#lib/auth/role_schema.ts';
import { create_test_context } from '#lib/testing/entities.ts';
import { test_cell_gated_create_authorize } from '#lib/testing/cross_backend/test_cell_gated_create_authorize.ts';

import { create_test_action_context } from '../../auth/rpc_test_helpers.ts';

const CELL_ID = '33333333-3333-4333-8333-333333333333' as Uuid;

const allows = async (
	auth: RequestActorContext,
	input: Partial<CellCreateAuthorizeInput>
): Promise<boolean> => {
	const verdict = await test_cell_gated_create_authorize.authorize(
		auth,
		{ kind: null, data: {}, parent_id: null, parent_kind: null, root_id: null, ...input },
		create_test_action_context(auth)
	);
	return verdict.allow;
};

/** A create under a parent of `parent_kind`, itself a root. */
const under = (parent_kind: string | null, kind: string): Partial<CellCreateAuthorizeInput> => ({
	kind,
	parent_id: CELL_ID,
	parent_kind,
	root_id: CELL_ID
});

describe('test_cell_gated_create_authorize', () => {
	const space_root: Partial<CellCreateAuthorizeInput> = { kind: 'space' };

	test('a space root is a global admin’s alone; other roots are open', async () => {
		const scoped_admin = create_test_context([
			{ role: ROLE_ADMIN, scope_kind: 'space', scope_id: CELL_ID }
		]);
		assert.isFalse(await allows(scoped_admin, space_root), 'a scoped admin');
		assert.isTrue(await allows(create_test_context([{ role: ROLE_ADMIN }]), space_root));
		assert.isFalse(await allows(create_test_context([]), space_root), 'no role');
		assert.isTrue(await allows(create_test_context([]), { kind: 'note' }), 'another root');
		assert.isTrue(await allows(create_test_context([]), {}), 'a kindless root');
	});

	test('the gated edges, to the global participant role', async () => {
		const global = create_test_context([{ role: 'participant' }]);
		const scoped = create_test_context([
			{ role: 'participant', scope_kind: 'space', scope_id: CELL_ID }
		]);
		const none = create_test_context([]);
		for (const [parent_kind, kind, listed] of [
			['space', 'post', true],
			['space', 'react', true],
			['space', 'comment', false],
			['post', 'comment', true],
			['post', 'post', false]
		] as const) {
			const input = under(parent_kind, kind);
			const label = `${kind} under ${parent_kind}`;
			assert.strictEqual(await allows(global, input), listed, `${label}: global participant`);
			assert.isFalse(await allows(scoped, input), `${label}: scoped participant`);
			assert.isFalse(await allows(none, input), `${label}: no role`);
		}
	});

	test('every other parent is open', async () => {
		const none = create_test_context([]);
		assert.isTrue(await allows(none, under('note', 'comment')));
		assert.isTrue(await allows(none, under(null, 'post')));
		// an inherited property of the edge table is no edge
		assert.isTrue(await allows(none, under('toString', 'post')));
	});
});
