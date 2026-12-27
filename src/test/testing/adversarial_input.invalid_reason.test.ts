/**
 * The reason a generated adversarial case owes — `InputTestCase.field` and
 * `expected_invalid_reason`, which the in-process and cross-process RPC
 * params suites assert against.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';
import * as s from '@fuzdev/fuz_schema/schema.ts';
import { meta } from '@fuzdev/fuz_schema/meta.ts';
import type { AnySchema } from '@fuzdev/fuz_schema/schema.ts';

import {
	expected_invalid_reason,
	generate_input_test_cases
} from '#lib/testing/adversarial_input_cases.ts';
import { generate_rpc_params_test_cases } from '#lib/testing/rpc_envelope_cases.ts';
import {
	ERROR_TOKEN_LIFETIME_INVALID,
	ERROR_TOKEN_SCOPE_INVALID,
	AccountTokenCreateInput
} from '#lib/auth/account_action_specs.ts';
import { AuditLogFindInput } from '#lib/auth/admin_action_specs.ts';
import {
	ERROR_LIMIT_INVALID,
	ERROR_OFFSET_INVALID,
	ERROR_OUTCOME_INVALID,
	ERROR_SINCE_SEQ_INVALID
} from '#lib/http/error_schemas.ts';
import { Uuid } from '#lib/primitive_schemas.ts';

/** Each case's label → the reason it owes. */
const owed = (input: AnySchema): Map<string, string | undefined> =>
	new Map(
		generate_rpc_params_test_cases(input).map((tc) => [
			tc.label,
			expected_invalid_reason(input, tc)
		])
	);

describe('expected_invalid_reason', () => {
	test('every per-field case names its field, and whole-body cases name none', () => {
		const Input = s.object({
			a: s.pipe(s.string, s.min_length(1)),
			b: s.pipe(s.number, s.integer, s.min_value(0))
		});
		const whole_body = ['non-object body (array)', 'extra unknown key', 'undeclared acting'];
		for (const tc of generate_input_test_cases(Input)) {
			if (whole_body.includes(tc.label)) {
				assert.strictEqual(tc.field, undefined, tc.label);
			} else {
				assert.ok(tc.field === 'a' || tc.field === 'b', tc.label);
				assert.ok(tc.label.includes(tc.field), tc.label);
			}
		}
	});

	test('a declared field owes its reason on every case kind, an undeclared one none', () => {
		const Input = s.object({
			count: meta(s.pipe(s.number, s.integer, s.min_value(1), s.max_value(5)), {
				invalid_reason: 'count_invalid'
			}),
			id: s.optional(Uuid),
			mode: meta(s.optional(s.nullable(s.literals(['a', 'b']))), {
				invalid_reason: 'mode_invalid'
			})
		});
		const cases = owed(Input);
		assert.strictEqual(cases.get('extra unknown key'), undefined);
		assert.strictEqual(cases.get('missing: count'), 'count_invalid');
		assert.strictEqual(cases.get('null: count'), 'count_invalid');
		assert.strictEqual(cases.get('wrong type: count (string instead of number)'), 'count_invalid');
		assert.strictEqual(cases.get('below minimum: count (0)'), 'count_invalid');
		assert.strictEqual(cases.get('above maximum: count (6)'), 'count_invalid');
		assert.strictEqual(cases.get('wrong type: mode (number instead of enum)'), 'mode_invalid');
		assert.strictEqual(cases.get('format: id (malformed uuid)'), undefined);
		// and the owed reason is what the schema's own failure resolves to
		for (const tc of generate_rpc_params_test_cases(Input)) {
			assert.ok(!s.parse(Input, tc.body).ok, tc.label);
		}
	});

	test('audit_log_find owes the Rust spine its declared reasons', () => {
		const cases = owed(AuditLogFindInput);
		assert.strictEqual(
			cases.get('wrong type: limit (string instead of number)'),
			ERROR_LIMIT_INVALID
		);
		assert.strictEqual(
			cases.get('wrong type: offset (string instead of number)'),
			ERROR_OFFSET_INVALID
		);
		assert.strictEqual(
			cases.get('wrong type: since_seq (string instead of number)'),
			ERROR_SINCE_SEQ_INVALID
		);
		assert.strictEqual(
			cases.get('wrong type: outcome (number instead of enum)'),
			ERROR_OUTCOME_INVALID
		);
		assert.strictEqual(cases.get('format: account_id (malformed uuid)'), undefined);
		assert.strictEqual(cases.get('format: acting (malformed uuid)'), undefined);
		assert.strictEqual(cases.get('extra unknown key'), undefined);
	});

	test('account_token_create owes its scope and lifetime reasons', () => {
		const cases = owed(AccountTokenCreateInput);
		assert.strictEqual(cases.get('missing: scope'), ERROR_TOKEN_SCOPE_INVALID);
		assert.strictEqual(cases.get('null: scope'), ERROR_TOKEN_SCOPE_INVALID);
		assert.strictEqual(cases.get('missing: lifetime'), ERROR_TOKEN_LIFETIME_INVALID);
		assert.strictEqual(cases.get('null: lifetime'), ERROR_TOKEN_LIFETIME_INVALID);
		assert.strictEqual(cases.get('null: name'), undefined);
	});
});
