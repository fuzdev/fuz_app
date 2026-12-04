/**
 * Construction-time validation of the self-service eligible-role set — the
 * twin of the Rust `validate_self_service_eligible_roles`. A builtin role in
 * the set would let any account toggle itself instance-wide authority, so the
 * factory refuses it (and any name outside the role grammar) loudly at boot.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';
import { Logger } from '@fuzdev/fuz_util/log.ts';

import {
	create_self_service_role_actions,
	validate_self_service_eligible_roles
} from '#lib/auth/self_service_role_actions.ts';
import { create_role_registry, ROLE_ADMIN, ROLE_KEEPER } from '#lib/auth/role_schema.ts';
import { create_cell_scope_kind } from '#lib/auth/grant_scope.ts';
import { create_scope_kind_registry } from '#lib/auth/scope_kind_schema.ts';
import { create_test_audit_emitter } from '#lib/testing/stubs.ts';
import { noop_connection_closer } from '#lib/actions/connection_closer.ts';

const deps = {
	log: new Logger('test', { level: 'off' }),
	audit: create_test_audit_emitter(),
	connection_closer: noop_connection_closer
};

describe('validate_self_service_eligible_roles', () => {
	test('admits app roles and the empty set', () => {
		validate_self_service_eligible_roles(['educator']);
		validate_self_service_eligible_roles([]);
	});

	test('refuses a builtin role', () => {
		for (const builtin of [ROLE_ADMIN, ROLE_KEEPER]) {
			assert.throws(
				() => validate_self_service_eligible_roles(['educator', builtin]),
				/builtin role/,
				`${builtin} must be refused`
			);
		}
	});

	test('refuses a name outside the role grammar', () => {
		assert.throws(
			() => validate_self_service_eligible_roles(['Educator']),
			/not a valid role name/
		);
		assert.throws(() => validate_self_service_eligible_roles(['_x']), /not a valid role name/);
		assert.throws(() => validate_self_service_eligible_roles(['x__y']), /not a valid role name/);
	});
});

const educator_roles = create_role_registry([{ name: 'educator', grant_paths: ['self_service'] }]);

describe('create_self_service_role_actions eligible-role guard', () => {
	test('builds over app roles', () => {
		const actions = create_self_service_role_actions(deps, {
			eligible_roles: ['educator'],
			roles: educator_roles
		});
		assert.strictEqual(actions.length, 1);
	});

	test('throws at construction on a builtin eligible role', () => {
		for (const builtin of [ROLE_ADMIN, ROLE_KEEPER]) {
			assert.throws(
				() =>
					create_self_service_role_actions(deps, {
						eligible_roles: ['educator', builtin],
						roles: educator_roles
					}),
				/builtin role/
			);
		}
	});

	test('throws at construction on an invalid eligible role name', () => {
		assert.throws(
			() =>
				create_self_service_role_actions(deps, {
					eligible_roles: ['Not Valid'],
					roles: educator_roles
				}),
			/not a valid role name/
		);
	});

	test('throws at construction on an eligible role with a scope authority', () => {
		const roles = create_role_registry(
			[
				{ name: 'educator', grant_paths: ['self_service'] },
				{ name: 'moderator', scope_authority: 'moderator', applicable_scope_kinds: ['space'] }
			],
			{ scope_kinds: create_scope_kind_registry({ space: create_cell_scope_kind('space') }) }
		);
		assert.throws(
			() =>
				create_self_service_role_actions(deps, {
					eligible_roles: ['educator', 'moderator'],
					roles
				}),
			/"moderator" declares scope_authority/
		);
	});
});
