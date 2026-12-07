/**
 * Tests for `http/role_snapshot_refusal.ts` — the brand the dispatchers read
 * a role snapshot refusal by, never by its `reason`.
 *
 * @module
 */

import { test, assert } from 'vitest';

import {
	mark_role_snapshot_refusal,
	read_role_snapshot_refusal,
	type RoleSnapshotRefusal
} from '#lib/http/role_snapshot_refusal.ts';
import { JSONRPC_ERROR_CODES, ThrownJsonrpcError } from '#lib/http/jsonrpc_errors.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';

const REFUSAL: RoleSnapshotRefusal = {
	actor_id: '00000000-0000-4000-8000-000000000001' as Uuid,
	account_id: '00000000-0000-4000-8000-000000000002' as Uuid,
	revoked_grant_ids: ['00000000-0000-4000-8000-000000000003' as Uuid]
};

test('anything unbranded reads as no refusal, a role_revoked reason included', () => {
	for (const value of [
		undefined,
		null,
		0,
		'role_revoked',
		{},
		new Error('role_revoked'),
		new ThrownJsonrpcError(JSONRPC_ERROR_CODES.forbidden, 'forbidden', { reason: 'role_revoked' })
	]) {
		assert.isNull(read_role_snapshot_refusal(value));
	}
});

test('a branded error reads back its refusal', () => {
	const err = mark_role_snapshot_refusal(new Error('refused'), REFUSAL);
	assert.strictEqual(read_role_snapshot_refusal(err), REFUSAL);
});

test('the brand is realm-global, so another copy of the module reads it', () => {
	const err: Record<symbol, unknown> = {};
	Object.defineProperty(err, Symbol.for('fuz_app.role_snapshot_refusal'), { value: REFUSAL });
	assert.strictEqual(read_role_snapshot_refusal(err), REFUSAL);
});
