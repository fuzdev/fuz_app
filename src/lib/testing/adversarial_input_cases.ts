import './assert_dev_env.ts';

/**
 * Schema-walk generation of adversarial inputs — payloads that must fail
 * validation.
 *
 * `generate_input_test_cases` lists the cases of a body. Hono-free, so the
 * cross-process suites reuse the generators the in-process
 * `describe_adversarial_input` and `describe_rpc_attack_surface_tests` run.
 *
 * @module
 */

import { resolve_invalid_reason } from '../schema_meta.ts';
import { ERROR_INVALID_REQUEST_BODY, ERROR_INVALID_JSON_BODY } from '../http/error_schemas.ts';
import { parse, type AnySchema } from '@fuzdev/fuz_schema/schema.ts';
import { get_schema_entries, unwrap_schema } from '@fuzdev/fuz_schema/introspect.ts';
import type { SchemaFieldBaseType, SchemaFieldInfo } from '../http/schema_helpers.ts';

import { format_issues } from '../schema_issues.ts';
import {
	detect_format,
	generate_valid_object,
	generate_valid_object_with_field,
	generate_valid_string_param,
	generate_valid_value,
	to_body_input,
	to_field_json_schema,
	to_object_schema_view,
	type ObjectSchemaView
} from './schema_generators.ts';

/** Whether `schema` accepts `value`. */
const accepts = (schema: AnySchema, value: unknown): boolean => parse(schema, value).ok;

// --- Payload generation ---

/** A wrong-type value for a base type, or `null` for a kind with none, such as a union, a record or a single literal. */
const wrong_type_for = (
	base_type: SchemaFieldBaseType
): { label: string; value: unknown } | null => {
	switch (base_type) {
		case 'string':
			return { label: 'number instead of string', value: 42 };
		case 'number':
			return { label: 'string instead of number', value: 'not_a_number' };
		case 'boolean':
			return { label: 'number instead of boolean', value: 42 };
		case 'array':
			return { label: 'string instead of array', value: 'not_an_array' };
		case 'object':
			return { label: 'string instead of object', value: 'not_an_object' };
		case 'literals':
			return { label: 'number instead of enum', value: 42 };
		default:
			return null;
	}
};

/** A candidate a constrained string may refuse, and what names it. */
interface StringViolation {
	label: string;
	value: string;
}

/** A well-formed v4 UUID that names nothing. */
const WELL_FORMED_UUID = '3f8a1c2e-1234-4abc-9def-0123456789ab';

/**
 * Format violation payloads by constraint type. A UUID's are junk and the
 * spellings a permissive parser takes (`Uuid::parse_str`). The params and query
 * cases send only the first.
 */
const format_violations = (format: string | null): Array<StringViolation> => {
	switch (format) {
		case 'uuid':
			return [
				{ label: 'malformed uuid', value: 'not-a-uuid' },
				{ label: 'uuid without hyphens', value: WELL_FORMED_UUID.replaceAll('-', '') },
				{ label: 'braced uuid', value: `{${WELL_FORMED_UUID}}` },
				{ label: 'urn uuid', value: `urn:uuid:${WELL_FORMED_UUID}` },
				{ label: 'uuid version nibble', value: '3f8a1c2e-1234-9abc-9def-0123456789ab' },
				{ label: 'uuid variant nibble', value: '3f8a1c2e-1234-4abc-cdef-0123456789ab' }
			];
		case 'email':
			return [{ label: 'malformed email', value: 'not-an-email' }];
		case 'date-time':
			return [{ label: 'malformed datetime', value: 'not-a-date' }];
		case 'pattern':
			return [{ label: 'pattern violation', value: "'; DROP TABLE --" }];
		default:
			return [];
	}
};

/** `char` in its other case, or as is when it has none. */
const flip_case = (char: string): string =>
	char === char.toLowerCase() ? char.toUpperCase() : char.toLowerCase();

/**
 * Candidate near-misses of `valid`, a value `schema`'s pattern accepts: empty,
 * one character short, one long, its first letter in the other case, and its
 * last character in the other case. A last character with no case is an `a`
 * first, where the pattern takes one, so a run of hex digits has a letter to
 * flip. The schema may accept some, which `string_violations` drops.
 */
const pattern_near_misses = (schema: AnySchema, valid: string): Array<StringViolation> => {
	const chars = Array.from(valid);
	const last = chars.length - 1;
	if (last < 0) return [];
	const near_misses: Array<StringViolation> = [
		{ label: 'empty', value: '' },
		{ label: 'one character short', value: chars.slice(0, -1).join('') },
		{ label: 'one character long', value: valid + chars[last] }
	];
	const lettered = flip_case(chars[last]!) === chars[last] ? chars.with(last, 'a') : chars;
	const cased = accepts(schema, lettered.join('')) ? lettered : chars;
	const first = cased.findIndex((char) => flip_case(char) !== char);
	for (const [label, index] of [
		['first letter in the other case', first],
		['last letter in the other case', last]
	] as const) {
		if (index < 0) continue;
		near_misses.push({ label, value: cased.with(index, flip_case(cased[index]!)).join('') });
	}
	return near_misses;
};

/**
 * The values `schema`, a string schema, refuses for its format: the format's
 * violations and, for a pattern, the near-misses of `valid`. None when it has
 * no format.
 */
const string_violations = (schema: AnySchema, valid: unknown): Array<StringViolation> => {
	const format = detect_format(schema);
	const candidates = format_violations(format);
	if (format === 'pattern' && typeof valid === 'string') {
		candidates.push(...pattern_near_misses(schema, valid));
	}
	return candidates.filter(
		({ value }, i) =>
			!accepts(schema, value) && candidates.findIndex((c) => c.value === value) === i
	);
};

/**
 * `value` moved by `step`, up unless that passes the field's `maximum`, then
 * down, even where that falls below the minimum (from 1 in a range of 1 to 1).
 */
const off_grid_in_range = (json: Record<string, unknown>, value: number, step: number): number => {
	const up = value + step;
	return typeof json.maximum === 'number' && up > json.maximum ? value - step : up;
};

/** The field info `generate_valid_value` reads for an array's string item. */
const ITEM_FIELD: SchemaFieldInfo = {
	name: 'item',
	base_type: 'string',
	required: true,
	has_default: false,
	nullable: false
};

/**
 * Arrays each holding one item the item schema refuses, for an array of strings
 * with a format: each string violation of the item's, a number, and a null. The
 * bad item follows the items of `valid_value` (a generated one when it is empty), or
 * replaces the last where another would pass `max_items`. It is alone, with no
 * near-misses, where no valid item can be generated.
 */
const bad_item_arrays = (
	field_schema: AnySchema,
	valid_value: unknown,
	max_items: unknown
): Array<{ label: string; value: Array<unknown> }> => {
	const array_schema = unwrap_schema(field_schema);
	if (array_schema.kind !== 'array' || !Array.isArray(valid_value)) return [];
	const item_schema = array_schema.def;
	if (!detect_format(item_schema)) return [];
	const items: Array<unknown> = (
		valid_value.length > 0 ? valid_value : [generate_valid_value(ITEM_FIELD, item_schema)]
	).filter((item) => accepts(item_schema, item));
	const kept =
		typeof max_items === 'number' && items.length >= max_items ? items.slice(0, -1) : items;
	return [
		...string_violations(item_schema, items[0]),
		{ label: 'number instead of string', value: 42 },
		{ label: 'null', value: null }
	]
		.filter(({ value }) => !accepts(item_schema, value))
		.map(({ label, value }) => ({ label, value: [...kept, value] }));
};

// --- Test case types ---

/** One adversarial body for an input schema, and the error code it owes. */
export interface InputTestCase {
	label: string;
	body: unknown;
	/**
	 * The one top-level field the case breaks. Absent on a whole-body case (a
	 * non-object body, an undeclared key).
	 */
	field?: string;
	expected_error: typeof ERROR_INVALID_REQUEST_BODY | typeof ERROR_INVALID_JSON_BODY;
}

/** One adversarial params set for a route's params schema. */
export interface ParamsTestCase {
	label: string;
	params: Record<string, string>;
}

/** One adversarial query for a route's query schema. */
export interface QueryTestCase {
	label: string;
	query: Record<string, string>;
}

// --- Input test case generation ---

export interface InputTestCaseOptions {
	/**
	 * A valid body to build the cases from, in place of the generated one —
	 * for an input whose valid shape the generator can't reach, or one whose
	 * generated body the handler can't run. One the input schema refuses throws.
	 */
	base?: Record<string, unknown>;
	/** Names the input in error messages — the RPC method or route it belongs to. */
	label?: string;
}

/**
 * Generate the whole-body cases adding one key `input_schema` doesn't declare to
 * a valid `base`, each only when the schema refuses it: an arbitrary key, and a
 * well-formed `acting`. The dispatchers ignore an `acting` the input doesn't
 * declare, so only the input's strictness refuses it.
 *
 * @param base - a valid body, or `{}` for a void input
 */
export const generate_undeclared_key_cases = (
	input_schema: AnySchema,
	base: Record<string, unknown>
): Array<InputTestCase> => {
	const cases: Array<InputTestCase> = [
		{
			label: 'extra unknown key',
			body: { ...base, __adversarial_extra: 'should_be_rejected' },
			expected_error: ERROR_INVALID_REQUEST_BODY
		}
	];
	if (!get_schema_entries(input_schema)?.acting) {
		cases.push({
			label: 'undeclared acting',
			body: { ...base, acting: WELL_FORMED_UUID },
			expected_error: ERROR_INVALID_REQUEST_BODY
		});
	}
	return cases.filter(({ body }) => !accepts(input_schema, body));
};

/**
 * Generate adversarial test cases for a route's input schema.
 *
 * - An array in place of the object
 * - An undeclared key, and an undeclared `acting`
 *   (`generate_undeclared_key_cases`)
 * - Missing required fields (without defaults)
 * - A wrong-type value per field, but for the kinds that have none, such as a
 *   union, a record or a single literal
 * - Null for every field that refuses it, optional ones included
 * - The format violations of a constrained field: junk, a UUID's permissive
 *   spellings, a pattern's near-misses (empty, one character short, one long,
 *   its first letter or its last character in the other case)
 * - An array of constrained strings with one bad item: each of those
 *   violations, a number, and a null
 * - String length (empty, one under `minLength`, one over `maxLength`), numeric
 *   (out of range, non-integer) and array length (empty, one under `minItems`,
 *   one over `maxItems`) boundaries
 *
 * Format and boundaries come from the field's input-side JSON Schema
 * (`to_field_json_schema`), so a field carrying a `transform` in a pipe and a
 * `nullable` field get them too. A bound only a `check` enforces generates
 * nothing — JSON Schema can't express it.
 *
 * Each per-field case breaks one field of a valid body: `options.base`, or a
 * generated one. A field that body omits is broken in a body generated around it
 * (`generate_valid_object_with_field`), so the case doesn't also break an
 * object-level rule, such as `slug` beside an exactly-one-of `id`. A field no valid
 * body carries gets its wrong-type and null cases on the base, and no format or
 * boundary cases. A value the field accepts makes no case.
 *
 * A void or null input takes no body and gets no cases.
 *
 * @throws Error if the input is no schema or is neither void, null, nor an
 *   object schema, or if the base body, seeded or generated, fails
 *   `input_schema`, naming the issues
 */
export const generate_input_test_cases = (
	input_schema: AnySchema,
	options?: InputTestCaseOptions
): Array<InputTestCase> => {
	const for_label = options?.label === undefined ? '' : ` for '${options.label}'`;
	const view = to_body_input(input_schema, `adversarial_input: the input${for_label}`);
	if (!view) return [];

	const { fields } = view;
	const cases: Array<InputTestCase> = [];

	let base: Record<string, unknown>;
	if (options?.base) {
		base = { ...options.base };
		const base_result = parse(input_schema, base);
		if (!base_result.ok) {
			throw new Error(
				`adversarial_input: the seeded base${for_label} fails validation — ` +
					`fix the base for: ${format_issues(base_result.issues)}`
			);
		}
	} else {
		const generated = generate_valid_object(input_schema, input_schema);
		if (!generated.result.ok) {
			throw new Error(
				`adversarial_input: generated base object fails validation${for_label} — ` +
					`fix generate_valid_value for: ${format_issues(generated.result.issues)}`
			);
		}
		base = generated.value;
	}

	// whole-body structural: send array instead of object
	cases.push({
		label: 'non-object body (array)',
		body: [1, 2, 3],
		expected_error: ERROR_INVALID_JSON_BODY
	});

	cases.push(...generate_undeclared_key_cases(input_schema, base));

	for (const field of fields) {
		const field_schema = view.field_schema(field.name)!;

		// `null` when no valid body carries the field
		const field_base = generate_valid_object_with_field(input_schema, input_schema, base, field);

		// a type case (wrong type, null) falls back to the base where no valid body
		// carries the field, and a value case (a format, a bound) is dropped there
		const push_field_case = (label: string, value: unknown, kind: 'type' | 'value'): void => {
			if (accepts(field_schema, value)) return;
			const body_base = field_base ?? (kind === 'type' ? base : null);
			if (!body_base) return;
			cases.push({
				label,
				body: { ...body_base, [field.name]: value },
				field: field.name,
				expected_error: ERROR_INVALID_REQUEST_BODY
			});
		};
		// the field's valid value the value cases start from
		const valid_value = field_base?.[field.name];

		// missing required field (skip fields with defaults — the parse fills them)
		if (field.required && !field.has_default && !accepts(field_schema, undefined)) {
			const without: Record<string, unknown> = {};
			for (const [k, v] of Object.entries(base)) {
				if (k !== field.name) without[k] = v;
			}
			cases.push({
				label: `missing: ${field.name}`,
				body: without,
				field: field.name,
				expected_error: ERROR_INVALID_REQUEST_BODY
			});
		}

		// one wrong-type value
		const wrong = wrong_type_for(field.base_type);
		if (wrong) push_field_case(`wrong type: ${field.name} (${wrong.label})`, wrong.value, 'type');

		push_field_case(`null: ${field.name}`, null, 'type');

		if (!field_base) continue; // no body to break a constraint on

		// the field's input-side JSON Schema — format, pattern and bounds, read
		// through a transform or pipe and under a nullable's `anyOf`
		const json = to_field_json_schema(field_schema);

		// string length boundaries — `x`s are one UTF-16 unit and one code point
		// each, so the over-`maxLength` string is over in either count
		if (field.base_type === 'string') {
			if (typeof json.minLength === 'number' && json.minLength > 0) {
				push_field_case(`empty string: ${field.name}`, '', 'value');
			}
			// one short of the minimum, distinct from the empty string — a prefix of
			// the valid value where there is one, to keep to the field's pattern where
			// it can
			if (typeof json.minLength === 'number' && json.minLength > 1) {
				const under = json.minLength - 1;
				push_field_case(
					`under minLength: ${field.name} (${under} chars)`,
					typeof valid_value === 'string' && valid_value.length >= under
						? valid_value.slice(0, under)
						: 'x'.repeat(under),
					'value'
				);
			}
			if (typeof json.maxLength === 'number') {
				push_field_case(
					`over maxLength: ${field.name} (${json.maxLength + 1} chars)`,
					'x'.repeat(json.maxLength + 1),
					'value'
				);
			}
		}

		// format violations for constrained string fields, less the values a length
		// boundary sent
		const sent = new Set(
			cases
				.filter((c) => c.field === field.name)
				.map((c) => (c.body as Record<string, unknown>)[field.name])
		);
		for (const { label, value } of string_violations(field_schema, valid_value)) {
			if (!sent.has(value)) push_field_case(`format: ${field.name} (${label})`, value, 'value');
		}

		// numeric boundaries
		if (field.base_type === 'number') {
			if (typeof json.minimum === 'number') {
				push_field_case(
					`below minimum: ${field.name} (${json.minimum - 1})`,
					json.minimum - 1,
					'value'
				);
			}
			if (typeof json.maximum === 'number') {
				push_field_case(
					`above maximum: ${field.name} (${json.maximum + 1})`,
					json.maximum + 1,
					'value'
				);
			}
			// 0 and negative for positive-only fields
			if (typeof json.minimum === 'number' && json.minimum > 0) {
				push_field_case(`zero for positive-only: ${field.name}`, 0, 'value');
				push_field_case(`negative for positive-only: ${field.name}`, -1, 'value');
			}
			const valid_number = typeof valid_value === 'number' ? valid_value : 1;
			if (json.type === 'integer') {
				const value = off_grid_in_range(json, valid_number, 0.5);
				push_field_case(`non-integer: ${field.name} (${value})`, value, 'value');
			}
		}

		// array length boundaries
		if (field.base_type === 'array') {
			if (typeof json.minItems === 'number' && json.minItems > 0) {
				push_field_case(`empty array for minItems > 0: ${field.name}`, [], 'value');
			}
			// one short of the minimum, distinct from the empty array — the valid
			// value's own items, so only the count is wrong
			if (
				typeof json.minItems === 'number' &&
				json.minItems > 1 &&
				Array.isArray(valid_value) &&
				valid_value.length >= json.minItems - 1
			) {
				push_field_case(
					`under minItems: ${field.name} (${json.minItems - 1} items)`,
					valid_value.slice(0, json.minItems - 1),
					'value'
				);
			}
			if (typeof json.maxItems === 'number') {
				// one item over the max (items are null — schema-agnostic)
				push_field_case(
					`over maxItems: ${field.name} (${json.maxItems + 1} items)`,
					Array.from({ length: json.maxItems + 1 }, () => null),
					'value'
				);
			}
			for (const { label, value } of bad_item_arrays(field_schema, valid_value, json.maxItems)) {
				push_field_case(`item: ${field.name} (${label})`, value, 'value');
			}
		}
	}

	return cases;
};

/**
 * The `error.data.reason` an RPC refusal of `test_case` owes: the declared
 * `invalid_reason` of the field it breaks, resolved as the dispatcher resolves
 * a failure on that field (`resolve_invalid_reason`), or `undefined` — no
 * reason — for a field that declares none or a whole-body case.
 *
 * @param input_schema - the input schema the case was generated from
 */
export const expected_invalid_reason = (
	input_schema: AnySchema,
	test_case: InputTestCase
): string | undefined =>
	test_case.field === undefined
		? undefined
		: resolve_invalid_reason(input_schema, [test_case.field]);

// --- Params and query test case generation ---

/**
 * A valid string record for a route's params or query schema — each field its
 * value in `supplied`, else the string `generate_valid_string_param` finds for
 * it — checked against the whole schema, so a case changing one field breaks
 * that field only.
 *
 * @throws Error if a field with no supplied value accepts no string
 *   `generate_valid_string_param` tries, or the record fails the schema, naming
 *   the issues and any supplied fields
 */
const generate_string_record_base = (
	schema: AnySchema,
	view: ObjectSchemaView,
	kind: 'params' | 'query',
	supplied?: Readonly<Record<string, string>>
): Record<string, string> => {
	const base: Record<string, string> = {};
	const supplied_names: Array<string> = [];
	for (const field of view.fields) {
		if (supplied && Object.hasOwn(supplied, field.name)) {
			base[field.name] = supplied[field.name]!;
			supplied_names.push(field.name);
			continue;
		}
		const value = generate_valid_string_param(field, view.field_schema(field.name)!);
		if (value === null) {
			throw new Error(`adversarial_input: no generated ${kind} value passes field '${field.name}'`);
		}
		base[field.name] = value;
	}
	const result = parse(schema, base);
	if (!result.ok) {
		if (supplied_names.length > 0) {
			throw new Error(
				`adversarial_input: the ${kind} base fails validation with the values \`param_values\` supplies for ` +
					`${supplied_names.map((name) => `'${name}'`).join(', ')} — fix them for: ${format_issues(result.issues)}`
			);
		}
		throw new Error(
			`adversarial_input: generated ${kind} base fails validation — ` +
				`fix generate_valid_string_param for: ${format_issues(result.issues)}`
		);
	}
	return base;
};

/**
 * Generate adversarial test cases for a route's params schema.
 *
 * One case per field with a format (uuid, email, date-time or pattern), a valid
 * params record with one violation of that format in the field, where the field
 * refuses it. A field with no format gets none.
 *
 * @param params_schema - the params schema, an object schema
 * @param param_values - values by param name for the valid record, each used in
 *   place of a generated one; a name that is no field of the schema is ignored
 * @throws Error if no valid params record can be built, as when the schema
 *   refuses a value in `param_values`, or `params_schema` is no object schema
 *   or no schema
 */
export const generate_params_test_cases = (
	params_schema: AnySchema,
	param_values?: Readonly<Record<string, string>>
): Array<ParamsTestCase> => {
	const view = to_object_schema_view(params_schema, 'adversarial_input: the params schema');
	const cases: Array<ParamsTestCase> = [];
	const base_params = generate_string_record_base(params_schema, view, 'params', param_values);

	for (const field of view.fields) {
		const field_schema = view.field_schema(field.name)!;
		const [violation] = format_violations(detect_format(field_schema));
		if (violation && !accepts(field_schema, violation.value)) {
			cases.push({
				label: `${violation.label}: param ${field.name}`,
				params: { ...base_params, [field.name]: violation.value }
			});
		}
	}

	return cases;
};

/**
 * Generate adversarial test cases for a route's query schema.
 *
 * Each case breaks one field of a valid query record:
 * - A required field missing, where the field refuses to go without (a
 *   preprocessed field with a default accepts its absence)
 * - One violation of a field's format (uuid, email, date-time or pattern),
 *   where the field refuses it
 *
 * @param query_schema - the query schema, an object schema
 * @throws Error if no valid query record can be generated, or `query_schema`
 *   is no object schema or no schema
 */
export const generate_query_test_cases = (query_schema: AnySchema): Array<QueryTestCase> => {
	const view = to_object_schema_view(query_schema, 'adversarial_input: the query schema');
	const cases: Array<QueryTestCase> = [];
	const base_query = generate_string_record_base(query_schema, view, 'query');

	for (const field of view.fields) {
		const field_schema = view.field_schema(field.name)!;

		// missing required field
		if (field.required && !field.has_default && !accepts(field_schema, undefined)) {
			const without: Record<string, string> = {};
			for (const [k, v] of Object.entries(base_query)) {
				if (k !== field.name) without[k] = v;
			}
			cases.push({
				label: `missing query: ${field.name}`,
				query: without
			});
		}

		// format violation for constrained string fields
		const [violation] = format_violations(detect_format(field_schema));
		if (violation && !accepts(field_schema, violation.value)) {
			cases.push({
				label: `${violation.label}: query ${field.name}`,
				query: { ...base_query, [field.name]: violation.value }
			});
		}
	}

	return cases;
};
