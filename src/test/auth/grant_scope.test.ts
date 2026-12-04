/**
 * `grant_scope_kind_applies` and `grant_scope_exists` — the registry reads the
 * grant verbs check a scoped grant or offer by. Twin of the Rust
 * `fuz_auth::scope_kind` unit tests.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';

import {
	create_cell_scope_kind,
	grant_scope_exists,
	grant_scope_kind_applies
} from '#lib/auth/grant_scope.ts';
import { builtin_role_registry, create_role_registry, ROLE_ADMIN } from '#lib/auth/role_schema.ts';
import { create_scope_kind_registry } from '#lib/auth/scope_kind_schema.ts';
import { create_uuid, type Uuid } from '#lib/primitive_schemas.ts';
import type { Db } from '#lib/db/db.ts';

const live = create_uuid();
const seen: Array<Uuid> = [];
const roles = create_role_registry(
	[
		{ name: 'member', applicable_scope_kinds: ['space'] },
		{ name: 'helper', applicable_scope_kinds: [] }
	],
	{
		scope_kinds: create_scope_kind_registry({
			space: {
				exists: async (_deps, scope_id) => {
					seen.push(scope_id);
					return scope_id === live;
				}
			},
			room: { exists: async () => true }
		})
	}
);

describe('grant_scope_kind_applies', () => {
	test('a global grant always applies', () => {
		assert.ok(grant_scope_kind_applies(roles, 'member', null));
		assert.ok(grant_scope_kind_applies(roles, 'helper', null));
		assert.ok(grant_scope_kind_applies(builtin_role_registry, ROLE_ADMIN, null));
	});

	test('a scoped grant applies only at a registered kind the role lists', () => {
		assert.ok(grant_scope_kind_applies(roles, 'member', 'space'));
		assert.ok(!grant_scope_kind_applies(roles, 'member', 'room'), 'registered, not listed');
		assert.ok(!grant_scope_kind_applies(roles, 'helper', 'space'), 'a global-only role');
		assert.ok(!grant_scope_kind_applies(roles, 'member', 'classroom'), 'unregistered');
		assert.ok(!grant_scope_kind_applies(roles, 'nobody', 'space'), 'unregistered role');
		assert.ok(!grant_scope_kind_applies(roles, ROLE_ADMIN, 'space'), 'a builtin role');
	});

	test('a role with a scope authority applies only at its kinds, never globally', () => {
		const moderated = create_role_registry(
			[{ name: 'moderator', scope_authority: 'moderator', applicable_scope_kinds: ['space'] }],
			{ scope_kinds: create_scope_kind_registry({ space: create_cell_scope_kind('space') }) }
		);
		assert.ok(grant_scope_kind_applies(moderated, 'moderator', 'space'));
		assert.ok(!grant_scope_kind_applies(moderated, 'moderator', null));
		assert.ok(grant_scope_kind_applies(moderated, ROLE_ADMIN, null), 'a role without one');
	});

	test('a role listing a kind the registry lost does not apply there', () => {
		const lost = { role_specs: roles.role_specs, scope_kinds: new Map() };
		assert.ok(!grant_scope_kind_applies(lost, 'member', 'space'));
	});
});

describe('grant_scope_exists', () => {
	const deps = { db: null as unknown as Db };

	test("asks the kind's resolver", async () => {
		seen.length = 0;
		const other = create_uuid();
		assert.strictEqual(await grant_scope_exists(deps, roles, 'space', live), true);
		assert.strictEqual(await grant_scope_exists(deps, roles, 'space', other), false);
		assert.deepStrictEqual(seen, [live, other]);
	});

	test('a global grant has no scope to check', async () => {
		seen.length = 0;
		assert.strictEqual(await grant_scope_exists(deps, roles, null, null), true);
		assert.deepStrictEqual(seen, []);
	});

	test('an unregistered kind fails closed', async () => {
		assert.strictEqual(await grant_scope_exists(deps, roles, 'classroom', live), false);
	});
});
