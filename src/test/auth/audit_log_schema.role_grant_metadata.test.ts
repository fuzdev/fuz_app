/**
 * `role_grant_audit_metadata`: the shape every `role_grant_create` and
 * `role_grant_revoke` row carries, the same the Rust spine's
 * `role_grant_audit_metadata` builds.
 *
 * @module
 */

import { describe, assert, test } from 'vitest';
import { parse } from '@fuzdev/fuz_schema/schema.ts';

import { audit_metadata_schemas, role_grant_audit_metadata } from '#lib/auth/audit_log_schema.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e' as Uuid;
const SCOPE = '7c9e6679-7425-40de-944b-e07fc1f90ae7' as Uuid;

describe('role_grant_audit_metadata', () => {
	test('a scoped grant names its kind beside its id, then the extras, a null or undefined one left out', () => {
		const metadata = role_grant_audit_metadata(
			{ role: 'member', role_grant_id: ID, scope_kind: 'club', scope_id: SCOPE },
			{ reason: 'left', cause_id: undefined, self_service: null }
		);
		assert.deepEqual(JSON.parse(JSON.stringify(metadata)), {
			role: 'member',
			role_grant_id: ID,
			scope_kind: 'club',
			scope_id: SCOPE,
			reason: 'left'
		});
		assert.isTrue(parse(audit_metadata_schemas.role_grant_revoke, metadata).ok);
	});

	test('a global grant carries a null scope; a create failure has no role_grant_id', () => {
		const metadata = role_grant_audit_metadata({ role: 'admin', scope_kind: null, scope_id: null });
		assert.deepEqual(metadata, { role: 'admin', scope_kind: null, scope_id: null });
		assert.isTrue(parse(audit_metadata_schemas.role_grant_create, metadata).ok);
	});
});
