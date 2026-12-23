import './assert_dev_env.ts';

/**
 * Schema-walk generation of adversarial inputs — payloads that must fail
 * validation.
 *
 * Focused cases: one representative wrong-type value and one null per field, the
 * format violations of a constrained field and of an array's constrained
 * items, one missing case per required field, plus whole-body structural
 * attacks (non-object body, extra unknown keys). Hono-free, so the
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

/** One wrong-type value per base type — one representative is sufficient. */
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
 * spellings a permissive parser takes (`Uuid::parse_str`, PostgreSQL).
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
 * The near-misses of `valid`, a value `schema`'s pattern accepts: empty, one
 * character short, one long, and its first or last letter in the other case.
 * A last character with no case is an `a` first, where the pattern takes one,
 * so a run of hex digits has a letter to flip.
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
 * `value` moved by `step`, up when that stays inside the field's numeric range
 * and down otherwise — a number off the integer grid that still meets the
 * range, so the integer check is the one a refusal names.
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
 * Arrays holding one item the item schema refuses, for an array of strings with
 * a format: a string violation of the item's, a number, and a null. The bad item
 * follows the items of `valid_value` (a generated one when it is empty), or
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
	 * The one top-level field the case breaks; absent on a whole-body case (a
	 * non-object body, an undeclared key). An RPC refusal of the case owes
	 * the field's declared `invalid_reason` (`expected_invalid_reason`).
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

/** Options for `generate_input_test_cases`. */
export interface InputTestCaseOptions {
	/**
	 * A valid body to build the cases from, in place of the generated one —
	 * for an input whose valid shape the generator can't reach, or one whose
	 * generated body the handler can't run. Each case is this body with one
	 * field broken, so it must pass the input schema itself: one that doesn't
	 * throws.
	 */
	base?: Record<string, unknown>;
	/** Names the input in error messages — the RPC method or route it belongs to. */
	label?: string;
}

/**
 * Generate the whole-body cases adding one key `input_schema` doesn't declare to
 * a valid `base`, each only when the schema refuses it: an arbitrary key, and a
 * well-formed `acting`. The dispatchers read `acting` themselves, so only the
 * input's strictness refuses one it doesn't declare.
 *
 * @param input_schema - the input schema to attack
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
 * Produces focused, non-redundant cases:
 * - Whole-body: send array instead of object, an extra unknown key, and a
 *   well-formed `acting` where the input declares none
 * - Missing required fields (without defaults)
 * - One wrong-type value per field
 * - Null for every field that refuses it, optional ones included
 * - The format violations of a constrained field: junk, a UUID's permissive
 *   spellings, a pattern's near-misses (empty, one character short, one long,
 *   a letter in the other case)
 * - An array of constrained strings with one bad item: each of those
 *   violations, a number, and a null
 * - String length (empty, one under `minLength`, one over `maxLength`), numeric
 *   (out of range, non-integer) and array-length
 *   (empty, one under `minItems`, one over `maxItems`) boundaries
 *
 * Format and boundaries come from the field's input-side JSON Schema
 * (`to_field_json_schema`), so a field carrying a `transform` in a pipe and a
 * `nullable` field get them too. A bound only a `check` enforces generates
 * nothing — JSON Schema can't express it.
 *
 * Each per-field case is single-fault: valid except for the field it breaks.
 * It changes one field of a valid base body — `options.base` when given, else
 * one built by `generate_valid_object` — or, for a field that base omits, of
 * the valid body `generate_valid_object_with_field` builds around it, so a case
 * can't also break an object-level rule (adding `scope_kind` without its
 * paired `scope_id`, or `slug` beside an exactly-one-of `id`). A field no valid
 * body carries keeps its wrong-type and null cases on the base and gets no
 * format or boundary cases, which would test no bound. A per-field case is
 * emitted only when the field refuses its value, so no case is accidentally
 * valid.
 *
 * A void or null input takes no body and gets no cases; a value that is no
 * schema, or an input that is no object schema, throws rather than yielding
 * none.
 *
 * @param input_schema - the input schema to attack
 * @param options - a base body to seed the cases, and a label for errors
 * @throws Error if the input is no schema or is neither void, null,
 *   nor an object schema, or if the base body fails `input_schema` — a seeded
 *   base the schema refuses, or a generated one that surfaces broken
 *   generation logic — naming the issues rather than producing nonsense
 *   adversarial cases.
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

	// the base object every case breaks one field of — must pass validation itself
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

		// the valid body every case on this field changes only the field of: the
		// base, or for a field the base omits, one that carries it — so the case
		// can't also break an object-level rule (exactly one of, both or neither)
		const field_base = generate_valid_object_with_field(input_schema, input_schema, base, field);

		// every per-field case breaks the field, so the field itself must refuse
		// its value — a candidate it accepts (a field that coerces a wrong type,
		// a pattern that admits the violation string) is no invalid case.
		// A type case (wrong type, null) on a field no valid body carries falls
		// back to the base; a value case — a format or a bound — is built only on
		// a body that is valid but for the field, or it tests no bound at all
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
			// the valid value where there is one, so a pattern it met still holds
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
			// off the grid by half a step from the valid value, inside the range,
			// so the integer check is the one that refuses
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
 * reason — for an undeclared field or a whole-body case.
 *
 * @param input_schema - the input schema the case was generated from
 * @param test_case - a case `generate_input_test_cases` produced from it
 * @returns the owed reason, or `undefined` when the refusal carries none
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
 * @throws Error if a field with no supplied value has no string it accepts, or
 *   the record fails the schema, naming the issues and any supplied fields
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
 * Params are always strings from URL segments. Only generates cases for
 * format-constrained fields (uuid, pattern) since unconstrained string
 * params accept any string value, and only a violation the field refuses.
 * Each case breaks one field of a valid params record.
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
 * Query params are always strings from the URL. Generates cases for:
 * - Missing required fields the field refuses to go without (a preprocessed
 *   field with a default accepts its absence)
 * - Format violations on constrained fields (uuid, pattern) the field refuses
 *
 * Each case breaks one field of a valid query record.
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
