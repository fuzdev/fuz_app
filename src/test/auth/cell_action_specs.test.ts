/**
 * Tests for the cell wire schemas — the length cap on the wire `kind`, on
 * `cell_create` and on the `cell_find` filter, and the verdicts and issues of
 * the spots with a form of their own: the grant principal's `tagged_union`, the item
 * position's pipe, and `cell_find`'s omitted input; the grant principal's
 * `RoleName`; the `nonce` grammar; and that every cell
 * input is strict and `cell_find`'s paging bounds hold.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';
import { is, parse } from '@fuzdev/fuz_schema/schema.ts';

import { FRACTIONAL_INDEX_LENGTH_MAX } from '@fuzdev/fuz_util/fractional_index.ts';

import {
	CellCloneInput,
	CellCreateInput,
	CellGetInput,
	CellFindInput,
	CellNonce,
	all_cell_action_specs
} from '#lib/auth/cell_action_specs.ts';
import { CELL_KIND_LENGTH_MAX } from '#lib/auth/cell_json_schema.ts';
import { CellGrantCreateInput } from '#lib/auth/cell_grant_action_specs.ts';
import {
	CELL_AUDIT_FIND_LIMIT_MAX,
	CellAuditFindInput,
	cell_audit_find_action_spec
} from '#lib/auth/cell_audit_action_specs.ts';
import { CellItemPosition } from '#lib/auth/cell_item_action_specs.ts';
import { NAME_LENGTH_MAX } from '#lib/auth/name_schema.ts';

const ID = '3f8a1c2e-1234-4abc-9def-0123456789ab';

const astral = '\u{1F600}';

describe('cell kind length cap', () => {
	test('CellCreateInput admits a kind at the cap and refuses one past it', () => {
		const at_cap = parse(CellCreateInput, { data: {}, kind: 'a'.repeat(CELL_KIND_LENGTH_MAX) });
		assert.ok(at_cap.ok);
		assert.strictEqual(at_cap.value.kind?.length, CELL_KIND_LENGTH_MAX);
		assert.ok(!is(CellCreateInput, { data: {}, kind: 'a'.repeat(CELL_KIND_LENGTH_MAX + 1) }));
		// typeless stays admitted
		assert.ok(is(CellCreateInput, { data: {}, kind: null }));
		assert.ok(is(CellCreateInput, { data: {} }));
	});

	test('CellCreateInput counts UTF-16 code units', () => {
		assert.ok(is(CellCreateInput, { data: {}, kind: astral.repeat(CELL_KIND_LENGTH_MAX / 2) }));
		assert.ok(
			!is(CellCreateInput, { data: {}, kind: astral.repeat(CELL_KIND_LENGTH_MAX / 2) + 'a' })
		);
	});

	test('CellFindInput admits a kind filter at the cap and refuses one past it', () => {
		assert.ok(is(CellFindInput, { kind: 'a'.repeat(CELL_KIND_LENGTH_MAX) }));
		assert.ok(!is(CellFindInput, { kind: 'a'.repeat(CELL_KIND_LENGTH_MAX + 1) }));
		// the empty filter is admitted: it matches nothing
		assert.ok(is(CellFindInput, { kind: '' }));
	});
});

describe('CellNonce', () => {
	const NONCE = '000102030405060708090a0b0c0d0e0f';

	test('takes 32 lowercase hex digits, on a create and a clone', () => {
		for (const nonce of [NONCE, '0'.repeat(32), 'f'.repeat(32)]) {
			assert.ok(is(CellNonce, nonce), nonce);
			assert.ok(is(CellCreateInput, { data: {}, nonce }), nonce);
			assert.ok(is(CellCloneInput, { original_id: ID, nonce }), nonce);
		}
	});

	test('refuses any other spelling, and null', () => {
		for (const nonce of [
			null,
			'',
			NONCE.slice(1),
			`${NONCE}0`,
			NONCE.toUpperCase(),
			`${NONCE.slice(1)}g`,
			`${NONCE}\n`,
			crypto.randomUUID()
		]) {
			assert.ok(!is(CellNonce, nonce), String(nonce));
			assert.ok(!is(CellCreateInput, { data: {}, nonce }), String(nonce));
			assert.ok(!is(CellCloneInput, { original_id: ID, nonce }), String(nonce));
		}
	});
});

describe('CellGetInput', () => {
	// the Rust spine's grammar: the max UUID in any case, lowercased
	test('takes the max UUID in any case', () => {
		for (const id of [
			'FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF',
			'ffffffff-FFFF-ffff-FFFF-ffffffffffff'
		]) {
			const result = parse(CellGetInput, { id });
			assert(result.ok, id);
			assert.strictEqual(result.value.id, 'ffffffff-ffff-ffff-ffff-ffffffffffff');
		}
	});
});

describe('CellGrantPrincipalInput', () => {
	const create = (principal: unknown) =>
		parse(CellGrantCreateInput, { cell_id: ID, level: 'viewer', principal });

	test('takes either arm', () => {
		assert.ok(create({ kind: 'actor', actor_id: ID }).ok);
		assert.ok(create({ kind: 'role', role: 'member' }).ok);
		assert.ok(create({ kind: 'role', role: 'member', scope_id: null }).ok);
		assert.ok(create({ kind: 'role', role: 'member', scope_id: ID }).ok);
	});

	test('an unknown or missing kind is one issue at the discriminator', () => {
		for (const principal of [{ kind: 'group' }, { actor_id: ID }]) {
			const result = create(principal);
			assert.ok(!result.ok);
			assert.strictEqual(result.issues.length, 1);
			assert.strictEqual(result.issues[0]!.kind, 'tagged_union');
			assert.deepStrictEqual(result.issues[0]!.path, ['principal', 'kind']);
		}
	});

	test("an arm's fields are checked by that arm alone", () => {
		const empty_role = create({ kind: 'role', role: '' });
		assert.ok(!empty_role.ok);
		assert.deepStrictEqual(
			empty_role.issues.map((i) => [i.kind, i.path]),
			[['regex', ['principal', 'role']]]
		);
		const other_arm = create({ kind: 'actor', actor_id: ID, role: 'member' });
		assert.ok(!other_arm.ok);
		assert.deepStrictEqual(
			other_arm.issues.map((i) => [i.kind, i.path]),
			[['unknown_key', ['principal', 'role']]]
		);
		const role_extra = create({ kind: 'role', role: 'member', actor_id: ID });
		assert.ok(!role_extra.ok);
		assert.deepStrictEqual(
			role_extra.issues.map((i) => [i.kind, i.path]),
			[['unknown_key', ['principal', 'actor_id']]]
		);
	});

	test('a role is a RoleName: off the name grammar or past NAME_LENGTH_MAX is refused', () => {
		for (const role of [
			'Admin',
			'a_',
			'_a',
			'a__b',
			'a1',
			'GLOBAL',
			'a b',
			'a'.repeat(NAME_LENGTH_MAX + 1)
		]) {
			assert.ok(!create({ kind: 'role', role }).ok, role);
		}
		assert.ok(create({ kind: 'role', role: 'a'.repeat(NAME_LENGTH_MAX) }).ok);
		assert.ok(create({ kind: 'role', role: 'teaching_assistant' }).ok);
		// an unregistered name on the grammar passes the schema: the handler refuses it
		assert.ok(create({ kind: 'role', role: 'nobody' }).ok);
	});
});

describe('CellItemPosition', () => {
	test('takes the base62 alphabet up to the cap', () => {
		assert.ok(is(CellItemPosition, 'a0Z'));
		assert.ok(is(CellItemPosition, 'a'.repeat(FRACTIONAL_INDEX_LENGTH_MAX)));
	});

	test('a length failure is the one issue, ahead of the alphabet', () => {
		const empty = parse(CellItemPosition, '');
		assert.ok(!empty.ok);
		assert.deepStrictEqual(
			empty.issues.map((i) => i.kind),
			['min_length']
		);
		const over = parse(CellItemPosition, '-'.repeat(FRACTIONAL_INDEX_LENGTH_MAX + 1));
		assert.ok(!over.ok);
		assert.deepStrictEqual(
			over.issues.map((i) => i.kind),
			['max_length']
		);
		const off_alphabet = parse(CellItemPosition, 'a-b');
		assert.ok(!off_alphabet.ok);
		assert.deepStrictEqual(
			off_alphabet.issues.map((i) => i.kind),
			['regex']
		);
	});
});

describe('CellFindInput omitted', () => {
	test('reads as a fresh empty object, and null is refused', () => {
		const a = parse(CellFindInput, undefined);
		const b = parse(CellFindInput, undefined);
		assert.ok(a.ok && b.ok);
		assert.deepStrictEqual(a.value, {});
		assert.notStrictEqual(a.value, b.value, 'each parse makes its own');
		assert.ok(!is(CellFindInput, null));
	});
});

describe('cell inputs', () => {
	/** A valid input per method, every spec of `all_cell_action_specs` named. */
	const valid: Record<(typeof all_cell_action_specs)[number]['method'], Record<string, unknown>> = {
		cell_create: { data: {} },
		cell_get: { id: ID },
		cell_update: { cell_id: ID },
		cell_delete: { cell_id: ID },
		cell_find: { limit: 1, cursor: `v1.cell_cd.1.${ID}` },
		cell_clone: { original_id: ID },
		cell_grant_create: { cell_id: ID, level: 'viewer', principal: { kind: 'actor', actor_id: ID } },
		cell_grant_revoke: { grant_id: ID },
		cell_grant_find: { cell_id: ID },
		cell_field_set: { source_id: ID, name: 'cover', target_id: ID },
		cell_field_remove: { source_id: ID, name: 'cover' },
		cell_field_find: { source_id: ID },
		cell_item_insert: { list_id: ID, item_id: ID, position: 'a0' },
		cell_item_move: { list_id: ID, position: 'a0', new_position: 'a1' },
		cell_item_remove: { list_id: ID, position: 'a0' },
		cell_item_find: { list_id: ID },
		cell_audit_find: { cell_id: ID, seq_before: 1, limit: 1 }
	};

	for (const spec of all_cell_action_specs) {
		test(`${spec.method} takes a valid input and refuses an unknown key`, () => {
			const input = valid[spec.method];
			assert.ok(is(spec.input, input), 'the valid input passes');
			assert.ok(!is(spec.input, { ...input, zzz: 1 }));
		});
	}

	test('CellAuditFindInput holds its paging bounds', () => {
		const ok = (extra: Record<string, unknown>) =>
			is(CellAuditFindInput, { cell_id: ID, ...extra });
		assert.ok(ok({}));
		assert.ok(ok({ limit: 1 }));
		assert.ok(ok({ limit: CELL_AUDIT_FIND_LIMIT_MAX }));
		assert.ok(ok({ seq_before: 1 }));
		assert.ok(ok({ seq_before: Number.MAX_SAFE_INTEGER }));
		assert.ok(!ok({ limit: 0 }));
		assert.ok(!ok({ limit: CELL_AUDIT_FIND_LIMIT_MAX + 1 }));
		assert.ok(!ok({ limit: 1.5 }));
		assert.ok(!ok({ limit: null }), 'optional, not nullable');
		assert.ok(!ok({ seq_before: 0 }));
		assert.ok(!ok({ seq_before: -1 }));
		assert.ok(!ok({ seq_before: 1.5 }));
		assert.ok(!ok({ seq_before: Number.MAX_SAFE_INTEGER + 1 }));
		assert.ok(!ok({ seq_before: null }), 'optional, not nullable');
		assert.ok(!ok({ before: 1 }), 'unknown key');
		assert.ok(!ok({ offset: 0 }), 'unknown key');
	});

	test('cell_audit_find is rate-classed per account', () => {
		assert.strictEqual(cell_audit_find_action_spec.rate_limit, 'account');
	});

	test('CellFindInput holds its paging bounds and the cursor grammar', () => {
		assert.ok(is(CellFindInput, { limit: 1 }));
		assert.ok(is(CellFindInput, { cursor: null }), 'a null cursor is the first page');
		for (const tag of ['cell_cd', 'cell_ca', 'cell_ud', 'cell_ua']) {
			assert.ok(is(CellFindInput, { cursor: `v1.${tag}.0.${ID}` }), tag);
		}
		assert.ok(
			is(CellFindInput, { cursor: `v1.cell_ud.253402300799999999.${ID}` }),
			'the longest cursor, at the top of the range'
		);
		assert.ok(!is(CellFindInput, { limit: 0 }));
		assert.ok(!is(CellFindInput, { limit: 1.5 }));
		assert.ok(!is(CellFindInput, { offset: 0 }), 'offset is gone');
		for (const cursor of [
			`v1.1.${ID}`,
			`v1.cd.1.${ID}`,
			`v1.invite_cd.1.${ID}`,
			`v1.cell_xx.1.${ID}`,
			`v1.cell_cd.01.${ID}`,
			`v1.cell_cd.253402300800000000.${ID}`,
			`v1.cell_cd.1.${ID.toUpperCase()}`,
			`v1.cell_cd.1.${'ab'.repeat(32)}`,
			1
		]) {
			assert.ok(!is(CellFindInput, { cursor }), String(cursor));
		}
	});
});
