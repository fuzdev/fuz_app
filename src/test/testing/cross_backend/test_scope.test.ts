/**
 * Tests for `to_global_only_role_reason`, the cause the scoped cross suites
 * read off a backend's conferral role and registry.
 *
 * @module
 */

import { assert, test } from 'vitest';

import { create_role_registry, ROLE_ADMIN, ROLE_KEEPER } from '#lib/auth/role_schema.ts';
import { spine_roles } from '#lib/testing/cross_backend/default_spine_surface.ts';
import { SPINE_PARTICIPANT_ROLE } from '#lib/testing/cross_backend/spine_surface_constants.ts';
import { to_global_only_role_reason } from '#lib/testing/cross_backend/test_scope.ts';

test('a builtin is global-only, with or without a registry', () => {
	for (const role of [ROLE_ADMIN, ROLE_KEEPER]) {
		assert.match(to_global_only_role_reason(role) ?? '', /builtin role/);
		assert.match(to_global_only_role_reason(role, spine_roles) ?? '', /builtin role/);
	}
});

test('a role the registry holds with no scope kind is global-only', () => {
	const roles = create_role_registry([
		{ name: 'educator', applicable_scope_kinds: [] },
		{ name: 'member' }
	]);
	for (const role of ['educator', 'member']) {
		assert.match(to_global_only_role_reason(role, roles) ?? '', /by the backend's role registry/);
	}
});

test('a role with a scope kind, or one nothing says is global-only, is not', () => {
	assert.strictEqual(to_global_only_role_reason(SPINE_PARTICIPANT_ROLE, spine_roles), null);
	assert.strictEqual(to_global_only_role_reason('educator'), null, 'no registry, no builtin');
	assert.strictEqual(
		to_global_only_role_reason('unknown', spine_roles),
		null,
		'not in the registry'
	);
});
