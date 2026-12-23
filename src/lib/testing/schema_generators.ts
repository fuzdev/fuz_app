import './assert_dev_env.ts';

/**
 * Generates valid values from `@fuzdev/fuz_schema` schemas, for the route params
 * and request bodies of the adversarial and round-trip suites.
 *
 * The generators know common shapes, not every schema. `generate_valid_body` throws
 * when what it built doesn't parse. The others that can miss say what they give then.
 *
 * @module
 */

import {
	parse,
	type AnySchema,
	type SchemaNode,
	type SchemaResult
} from '@fuzdev/fuz_schema/schema.ts';
import {
	get_schema_entries,
	get_schema_fields,
	unwrap_schema
} from '@fuzdev/fuz_schema/introspect.ts';
import { to_json_schema } from '@fuzdev/fuz_schema/json_schema.ts';

import {
	is_null_schema,
	is_void_schema,
	type SchemaFieldBaseType,
	type SchemaFieldInfo
} from '../http/schema_helpers.ts';
import {
	compile_route_param_pattern,
	parse_route_param,
	split_route_template
} from '../http/route_error_check.ts';
import { assert_validation_schema, format_issues } from '../schema_issues.ts';

/**
 * The JSON Schema of what a field accepts as input, to read its format, pattern and
 * bounds from.
 *
 * - Of a `nullable` field it is the schema without the `null`, except that a union of
 *   several bare types keeps it in its `type` array (`['string', 'number', 'null']`).
 * - Constraints after a `transform` in a `pipe` are not in it.
 * - What JSON Schema can't express, such as a `check` or a `bigint`, is left out, so
 *   parse a value built from it with the field itself.
 *
 * @throws Error when `to_json_schema` refuses the field outright, such as an object
 *   with an entry named like a member of `Object.prototype`
 */
export const to_field_json_schema = (field_schema: AnySchema): Record<string, unknown> => {
	const json: Record<string, unknown> = to_json_schema(field_schema, {
		io: 'input',
		unrepresentable: 'any'
	});
	if (Array.isArray(json.anyOf)) {
		const branches = (json.anyOf as Array<Record<string, unknown>>).filter(
			(branch) => branch.type !== 'null'
		);
		if (branches.length === 1) {
			const branch = branches[0]!;
			// a default sits beside the `anyOf`
			return Object.hasOwn(json, 'default') ? { ...branch, default: json.default } : branch;
		}
	}
	if (Array.isArray(json.type)) {
		const types = (json.type as Array<unknown>).filter((t) => t !== 'null');
		if (types.length === 1) return { ...json, type: types[0] };
	}
	return json;
};

/**
 * The format of a field's JSON Schema: its `format` (`'uuid'`, `'email'`), else
 * `'pattern'` when it has a `pattern`, else `null`. A union gives that of its first
 * branch with either.
 *
 * An `allOf` isn't read, which is where several patterns go: two regexes give `null`,
 * and so does a `uuid` followed by a regex.
 *
 * @param json - as `to_field_json_schema` returns it
 */
export const detect_json_schema_format = (json: Record<string, unknown>): string | null => {
	if (typeof json.format === 'string') return json.format;
	if (typeof json.pattern === 'string') return 'pattern';
	if (Array.isArray(json.anyOf)) {
		for (const branch of json.anyOf as Array<Record<string, unknown>>) {
			if (branch.type === 'null') continue;
			if (typeof branch.format === 'string') return branch.format;
			if (typeof branch.pattern === 'string') return 'pattern';
		}
	}
	return null;
};

/** A field's format, `'pattern'`, or `null` (`detect_json_schema_format`). */
export const detect_format = (field_schema: AnySchema): string | null =>
	detect_json_schema_format(to_field_json_schema(field_schema));

/**
 * A string of zeros for a `pattern` that is a fixed-length lowercase or mixed-case hex
 * class, behind an optional `prefix:`, such as `^[0-9a-f]{64}$` or
 * `^blake3:[0-9a-f]{64}$`. `null` for any other pattern.
 *
 * `generate_prefix_slug_pattern_value` covers a `prefix_` before a base64url class.
 */
const generate_hex_pattern_value = (pattern: string): string | null => {
	const match = /^\^(?:([A-Za-z][A-Za-z0-9]*):)?\[0-9a-f(?:A-F)?\]\{(\d+)\}\$$/.exec(pattern);
	if (!match) return null;
	const n = Number(match[2]);
	if (!Number.isInteger(n) || n <= 0) return null;
	const prefix = match[1] === undefined ? '' : `${match[1]}:`;
	return prefix + '0'.repeat(n);
};

/**
 * The prefix and a run of `x` for a `pattern` that is `prefix_` before a fixed-length
 * base64url class, such as the `^tok_[A-Za-z0-9_-]{12}$` of `ApiTokenId`. `null` for
 * any other pattern.
 *
 * Among those are a digit class, a base64 class with `+/=`, and a base64url class
 * with no prefix. Widen the regex when a branded id needs one.
 */
const generate_prefix_slug_pattern_value = (pattern: string): string | null => {
	const match = /^\^([A-Za-z][A-Za-z0-9]*)_\[A-Za-z0-9_-\]\{(\d+)\}\$$/.exec(pattern);
	if (!match) return null;
	const prefix = match[1]!;
	const n = Number(match[2]);
	if (!Number.isInteger(n) || n <= 0) return null;
	return `${prefix}_${'x'.repeat(n)}`;
};

// --- reading a schema ---

/** Whether `schema` accepts `value`. */
const accepts = (schema: AnySchema, value: unknown): boolean => parse(schema, value).ok;

/**
 * Every layer of a schema, from the schema itself through
 * each `optional`, `nullable`, `with_default`, `with_default_fn`, the first
 * schema of a `pipe`, and a `lazy`'s schema, to what the value is — the
 * layers `unwrap_schema` walks.
 */
const schema_layers = (schema: AnySchema): Array<SchemaNode> => {
	const layers: Array<SchemaNode> = [];
	const seen: Set<SchemaNode> = new Set();
	let s = schema as SchemaNode;
	while (!seen.has(s)) {
		seen.add(s);
		layers.push(s);
		if (
			s.kind === 'optional' ||
			s.kind === 'nullable' ||
			s.kind === 'with_default' ||
			s.kind === 'with_default_fn'
		) {
			s = s.def.schema;
		} else if (s.kind === 'pipe') {
			s = s.def[0]!;
		} else if (s.kind === 'lazy') {
			s = s.def();
		} else {
			break;
		}
	}
	return layers;
};

/**
 * The kind the generators switch on (`SchemaFieldInfo.base_type`,
 * `SchemaFieldBaseType`): the schema's innermost layer's kind, with an object
 * schema of any strictness `'object'`, and a `literal(null)` and a
 * `literal(undefined)` (`s.void`) `'null'` and `'void'`.
 */
const to_base_type = (schema: AnySchema): SchemaFieldBaseType => {
	const base = unwrap_schema(schema);
	switch (base.kind) {
		case 'object':
		case 'loose_object':
		case 'strip_object':
		case 'object_with_rest':
			return 'object';
		case 'literal':
			return base.def === null ? 'null' : base.def === undefined ? 'void' : 'literal';
		default:
			return base.kind;
	}
};

/** An object schema's fields and the schema of each. */
export interface ObjectSchemaView {
	/** The fields, in declaration order. */
	fields: Array<SchemaFieldInfo>;
	/** The schema of the field named `name`, or `undefined` when there is none. */
	field_schema: (name: string) => AnySchema | undefined;
}

/**
 * The fields of `schema` when its innermost layer is an object schema, else `null`.
 * Throws for a value that is no schema.
 */
const to_object_view = (schema: AnySchema, label: string): ObjectSchemaView | null => {
	assert_validation_schema(schema, label);
	const entries = get_schema_entries(schema);
	if (!entries) return null;
	return {
		fields: get_schema_fields(schema).map((field) => {
			const layers = schema_layers(field.schema);
			return {
				name: field.name,
				base_type: to_base_type(field.schema),
				required: !layers.some((l) => l.kind === 'optional'),
				has_default: field.has_default,
				nullable: layers.some((l) => l.kind === 'nullable')
			};
		}),
		field_schema: (name) => (Object.hasOwn(entries, name) ? entries[name] : undefined)
	};
};

/**
 * The fields of an object schema and the schema of each, read through its wrappers.
 *
 * @param label - names the schema in the error
 * @throws Error naming `label` when `schema` is no object schema, or no schema
 */
export const to_object_schema_view = (schema: AnySchema, label: string): ObjectSchemaView => {
	const view = to_object_view(schema, label);
	if (!view) {
		throw new Error(
			`${label} is not an object schema (its innermost type is '${to_base_type(schema)}')`
		);
	}
	return view;
};

// --- generating values ---

/**
 * A string the field accepts, the first of a list of candidates shaped by its JSON
 * Schema. When the field refuses them all, the plain run of `x` comes back, so the
 * caller parses the result.
 */
const generate_valid_string = (field_schema: AnySchema): string => {
	let min_length = 0;
	let max_length = Infinity;
	let pattern: string | null = null;
	const json = to_field_json_schema(field_schema);
	if (typeof json.minLength === 'number') min_length = json.minLength;
	if (typeof json.maxLength === 'number') max_length = json.maxLength;
	if (typeof json.pattern === 'string') pattern = json.pattern;
	const target = Math.max(min_length, Math.min(10, max_length));
	const base = 'x'.repeat(target) || 'test_value';

	// Validate against the full schema (including refinements/brands).
	// If the base string fails, try common patterns before giving up.
	if (accepts(field_schema, base)) return base;

	// Fixed-length hex refinement (blake3, sha256, etc.)
	if (pattern) {
		const hex = generate_hex_pattern_value(pattern);
		if (hex !== null && accepts(field_schema, hex)) return hex;
	}

	// Prefix-lengthed slug refinement (e.g. ApiTokenId: tok_[A-Za-z0-9_-]{12})
	if (pattern) {
		const slug = generate_prefix_slug_pattern_value(pattern);
		if (slug !== null && accepts(field_schema, slug)) return slug;
	}

	// A keyset list cursor (`db/list_page.ts`): `v1.<tag>.<micros>.<id>`, the
	// tag the first the pattern names, over a UUID-keyed list or a
	// digest-keyed one.
	const tag = pattern === null ? undefined : /^\^v1\\\.\(([a-z_]+)/.exec(pattern)?.[1];
	if (tag !== undefined) {
		for (const id of ['00000000-0000-0000-0000-000000000000', '0'.repeat(64)]) {
			const cursor = `v1.${tag}.0.${id}`;
			if (accepts(field_schema, cursor)) return cursor;
		}
	}

	// Email-shaped refinement (the `Email` primitive: loose `local@domain.tld`).
	// The base `x`-fill has no `@`, so an email-pattern field needs a shaped
	// candidate — the regex form exposes a `pattern`, not the `format: 'email'`
	// that `generate_valid_value` checks for.
	const as_email = 'test@example.com';
	if (accepts(field_schema, as_email)) return as_email;

	// Absolute path refinement (e.g. DiskfilePath)
	const with_slash = '/' + base;
	if (accepts(field_schema, with_slash)) return with_slash;

	// URL refinement
	const as_url = 'https://example.com/' + base;
	if (accepts(field_schema, as_url)) return as_url;

	// Two-segment path refinement (an `owner/name` repo slug)
	const segments = `${base}/${base}`;
	if (accepts(field_schema, segments)) return segments;

	return base; // refused too, for the caller to find
};

/** The element schema of an array field. */
const to_array_element = (field_schema: AnySchema): AnySchema | undefined => {
	const base = unwrap_schema(field_schema);
	return base.kind === 'array' ? base.def : undefined;
};

/** The first option of a union field. */
const to_first_union_option = (field_schema: AnySchema): AnySchema | undefined => {
	const base = unwrap_schema(field_schema);
	if (base.kind === 'union') return base.def[0];
	if (base.kind === 'tagged_union') return base.def.options[0];
	return undefined;
};

/** The values a literal or enum field accepts, in declared order. */
const to_literal_values = (field_schema: AnySchema): ReadonlyArray<unknown> => {
	const base = unwrap_schema(field_schema);
	if (base.kind === 'literal') return [base.def];
	if (base.kind === 'literals') return base.def;
	return [];
};

/**
 * A sample value for a field, by the kind of its innermost schema. Parse the result:
 * it is one the field refuses when the generator doesn't know the shape, such as a
 * `bigint` or an unusual pattern.
 *
 * A union gives a value of its first option, and an array or record is empty unless
 * the array has a minimum length.
 *
 * @param field - the field's info, from `to_object_schema_view`
 */
export const generate_valid_value = (field: SchemaFieldInfo, field_schema: AnySchema): unknown => {
	const format = detect_format(field_schema);
	switch (field.base_type) {
		case 'string':
			if (format === 'uuid') return '00000000-0000-0000-0000-000000000000';
			if (format === 'email') return 'test@example.com';
			if (format === 'date-time') return '2020-01-01T00:00:00.000Z';
			return generate_valid_string(field_schema);
		case 'number': {
			// 1, unless the schema's bounds rule it out
			for (const candidate of [1, -1, 0]) {
				if (accepts(field_schema, candidate)) return candidate;
			}
			const json = to_field_json_schema(field_schema);
			if (typeof json.minimum === 'number') return Math.ceil(json.minimum);
			if (typeof json.maximum === 'number') return Math.floor(json.maximum);
			return 1; // refused too, for the caller to find
		}
		case 'boolean':
			return true;
		case 'array': {
			const json = to_field_json_schema(field_schema);
			const min_items = typeof json.minItems === 'number' ? json.minItems : 0;
			if (min_items === 0) return [];
			const element_schema = to_array_element(field_schema);
			if (!element_schema) return [];
			const element_field: SchemaFieldInfo = { ...field, base_type: to_base_type(element_schema) };
			const item = generate_valid_value(element_field, element_schema);
			return Array.from({ length: min_items }, () => item);
		}
		case 'object': {
			// recurse with the same optional-field fallback as the top level, so a
			// nested refine over optional fields (exactly-one-of) is satisfied;
			// a nested object that still fails is returned as built, for the
			// caller to find
			const view = to_object_view(field_schema, `generate_valid_value: field '${field.name}'`);
			if (view) return generate_valid_object_from_view(view, field_schema).value;
			return {};
		}
		case 'null':
			return null;
		case 'void':
			return undefined;
		case 'record':
		case 'keyed_record':
			return {};
		case 'union':
		case 'tagged_union': {
			const first = to_first_union_option(field_schema);
			if (first) {
				return generate_valid_value({ ...field, base_type: to_base_type(first) }, first);
			}
			return 'test_value';
		}
		case 'literal': {
			const values = to_literal_values(field_schema);
			return values.length > 0 ? values[0] : 'test_value';
		}
		case 'literals': {
			const values = to_literal_values(field_schema);
			return values.length > 0 ? values[0] : 'test';
		}
		default:
			return 'test_value';
	}
};

/** What `generate_valid_object` returns. */
export interface GeneratedObject {
	value: Record<string, unknown>;
	/** The `parse` of `value` against the schema. It can be a failure. */
	result: SchemaResult<unknown>;
}

/**
 * Generate an object for an object schema, trying in order until `schema` accepts one:
 *
 * 1. its required fields and those with a default
 * 2. those and one optional field, each alone, in declaration order
 * 3. those and the optional fields added one at a time, in declaration order
 *
 * So a check over optional fields (at least one of, exactly one of, both of) is met,
 * and where one is enough, the unrelated ones stay out.
 *
 * When none is accepted the last one tried comes back, with its failed `result`.
 *
 * @param object_schema - the schema whose fields are generated, possibly wrapped
 * @param schema - what the object must satisfy: `object_schema`, or a schema that
 *   adds checks to it
 * @throws Error when `object_schema` is no object schema, or no schema
 */
export const generate_valid_object = (
	object_schema: AnySchema,
	schema: AnySchema
): GeneratedObject =>
	generate_valid_object_from_view(
		to_object_schema_view(object_schema, 'generate_valid_object: the object schema'),
		schema
	);

const generate_valid_object_from_view = (
	view: ObjectSchemaView,
	schema: AnySchema
): GeneratedObject => {
	const base: Record<string, unknown> = {};
	const optional: Array<OptionalCandidate> = [];
	for (const field of view.fields) {
		const generate = (): unknown => generate_valid_value(field, view.field_schema(field.name)!);
		if (is_optional_field(field)) optional.push([field.name, generate]);
		else base[field.name] = generate();
	}
	return fill_optional_fields(schema, base, optional);
};

/** A field the object may omit — optional and without a default the parse fills. */
const is_optional_field = (field: SchemaFieldInfo): boolean =>
	!field.required && !field.has_default;

/**
 * An optional field's name and the generator of its value, run only after
 * the schema has refused the object without it: a recursive field
 * (`child: optional(lazy(() => Node))`) generated up front would never end.
 */
type OptionalCandidate = readonly [name: string, generate: () => unknown];

/**
 * `start` when `schema` accepts it, else the first object it accepts of `start` plus
 * each candidate alone, then of `start` plus the candidates added one at a time. When
 * it accepts none, `start` with every candidate, and the failed parse.
 */
const fill_optional_fields = (
	schema: AnySchema,
	start: Record<string, unknown>,
	candidates: ReadonlyArray<OptionalCandidate>
): GeneratedObject => {
	let result = parse(schema, start);
	if (result.ok) return { value: start, result };
	// each optional field alone, so one the refinement doesn't need stays out
	const generated: Array<readonly [string, unknown]> = [];
	for (const [name, generate] of candidates) {
		const field_value = generate();
		generated.push([name, field_value]);
		const value = { ...start, [name]: field_value };
		const single_result = parse(schema, value);
		if (single_result.ok) return { value, result: single_result };
	}
	// then cumulatively, for a refinement needing several
	const value = { ...start };
	for (const [name, field_value] of generated) {
		value[name] = field_value;
		result = parse(schema, value);
		if (result.ok) break;
	}
	return { value, result };
};

/**
 * A valid object that carries `field`, built from the valid object `base`, so that
 * breaking the field breaks nothing else. It is the first of these that `schema`
 * accepts:
 *
 * 1. `base` itself, when it carries the field
 * 2. `base` with a generated value of the field, and the optional fields it lacks
 *    filled as `generate_valid_object` does (adding `scope_kind` needs `scope_id`)
 * 3. the same with `base`'s optional fields dropped, and put back only as needed
 *    (adding `slug` means dropping `id`)
 *
 * `null` when it accepts none.
 *
 * @param object_schema - the schema whose fields are generated, possibly wrapped
 * @param schema - what the object must satisfy: `object_schema`, or a schema that
 *   adds checks to it
 * @throws Error when `object_schema` is no object schema, or no schema
 */
export const generate_valid_object_with_field = (
	object_schema: AnySchema,
	schema: AnySchema,
	base: Record<string, unknown>,
	field: SchemaFieldInfo
): Record<string, unknown> | null => {
	if (Object.hasOwn(base, field.name)) return base;
	const view = to_object_schema_view(
		object_schema,
		'generate_valid_object_with_field: the object schema'
	);
	const fields = view.fields;
	const value_of = (f: SchemaFieldInfo): unknown =>
		Object.hasOwn(base, f.name)
			? base[f.name]
			: generate_valid_value(f, view.field_schema(f.name)!);
	const field_value = value_of(field);
	// the field joins the base, which keeps its optional fields
	const absent: Array<OptionalCandidate> = fields
		.filter((f) => f.name !== field.name && is_optional_field(f) && !Object.hasOwn(base, f.name))
		.map((f) => [f.name, () => value_of(f)]);
	const joined = fill_optional_fields(schema, { ...base, [field.name]: field_value }, absent);
	if (joined.result.ok) return joined.value;
	// the field in place of the base's optional fields, which are refilled around it
	const optional_names = new Set(fields.filter(is_optional_field).map((f) => f.name));
	const core: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(base)) {
		if (!optional_names.has(k)) core[k] = v;
	}
	core[field.name] = field_value;
	const others: Array<OptionalCandidate> = fields
		.filter((f) => f.name !== field.name && is_optional_field(f))
		.map((f) => [f.name, () => value_of(f)]);
	const replaced = fill_optional_fields(schema, core, others);
	return replaced.result.ok ? replaced.value : null;
};

const NIL_UUID = '00000000-0000-0000-0000-000000000000';

/**
 * The bounds of every `min_value` and `max_value` a schema holds, in every
 * stage of every `pipe` and through its wrappers — including the stages after
 * a `transform`, which its JSON Schema can't say: a URL string parsed into a
 * number is bounded only there (`db_routes`' `query_int`).
 */
const to_numeric_bounds = (schema: AnySchema): { min: Array<number>; max: Array<number> } => {
	const bounds: { min: Array<number>; max: Array<number> } = { min: [], max: [] };
	const seen: Set<SchemaNode> = new Set();
	const pending: Array<SchemaNode> = [schema as SchemaNode];
	while (pending.length > 0) {
		const s = pending.pop()!;
		if (seen.has(s)) continue;
		seen.add(s);
		if (
			s.kind === 'optional' ||
			s.kind === 'nullable' ||
			s.kind === 'with_default' ||
			s.kind === 'with_default_fn'
		) {
			pending.push(s.def.schema);
		} else if (s.kind === 'pipe') {
			pending.push(...s.def);
		} else if (s.kind === 'lazy') {
			pending.push(s.def());
		} else if (s.kind === 'min_value' && typeof s.def === 'number') {
			bounds.min.push(s.def);
		} else if (s.kind === 'max_value' && typeof s.def === 'number') {
			bounds.max.push(s.def);
		}
	}
	return bounds;
};

/**
 * A string that a URL-sourced field accepts, a route param or a query value, whatever
 * the schema parses it into. `null` when the field refuses every candidate the
 * generator tries, which doesn't mean that it accepts no string.
 *
 * @param field - the field's info, from `to_object_schema_view`
 */
export const generate_valid_string_param = (
	field: SchemaFieldInfo,
	field_schema: AnySchema
): string | null => {
	const candidates: Array<string> = [];
	if (detect_format(field_schema) === 'uuid') {
		candidates.push(NIL_UUID);
	}
	candidates.push('test_value');
	const generated = generate_valid_value(field, field_schema);
	if (
		typeof generated === 'string' ||
		typeof generated === 'number' ||
		typeof generated === 'boolean'
	) {
		candidates.push(String(generated));
	}
	candidates.push('1', '0', 'true', 'false');
	// a number the URL string is preprocessed into: its default or its lower bound
	const json = to_field_json_schema(field_schema);
	const fallback = json.default;
	if (typeof fallback === 'number' || typeof fallback === 'string') {
		candidates.push(String(fallback));
	}
	if (typeof json.minimum === 'number') candidates.push(String(Math.ceil(json.minimum)));
	const bounds = to_numeric_bounds(field_schema);
	for (const min of bounds.min) candidates.push(String(Math.ceil(min)));
	for (const max of bounds.max) candidates.push(String(Math.floor(max)));
	candidates.push(generate_valid_string(field_schema));
	return candidates.find((c) => accepts(field_schema, c)) ?? null;
};

/**
 * The object view of the input a body is generated for (`to_object_schema_view`), or
 * `null` for an input that is exactly void or null, which takes no body.
 *
 * @param label - names the input in the error
 * @throws Error naming `label` for any other input, a void or null under a wrapper
 *   such as `optional` among them
 */
export const to_body_input = (input_schema: AnySchema, label: string): ObjectSchemaView | null => {
	if (is_null_schema(input_schema) || is_void_schema(input_schema)) return null;
	const view = to_object_view(input_schema, label);
	if (!view) {
		if (to_base_type(input_schema) === 'void') {
			throw new Error(
				`${label} is a void under wrappers, which dispatch does not read as void (\`is_void_schema\` is exact): absent params reach it as \`{}\`, which it refuses — declare the input as a bare \`s.void\``
			);
		}
		throw new Error(
			`${label} is no object, void or null schema (its innermost type is '${to_base_type(
				input_schema
			)}'), so no body can be generated for it`
		);
	}
	return view;
};

/**
 * The `Content-Type` to send to a route: `application/json`, or
 * `application/octet-stream` for a `raw_body` route. Send it on every `POST`, with a
 * body or not: a `POST` route checks it before its other gates, and answers 415 to one
 * it refuses (`is_post_content_type_refused`).
 */
export const to_route_content_type = (route: { raw_body?: boolean }): string =>
	route.raw_body ? 'application/octet-stream' : 'application/json';

/**
 * Path param values by route key (`format_route_key`, `'METHOD /path'`) and then param
 * name, which the suites use in place of generated ones (`resolve_valid_path`). A key
 * that names no route is ignored.
 *
 * A route needs an entry when a param's schema, or the pattern of a `:name{re}`,
 * refuses the value `resolve_valid_path` generates, as `{.+\.git}` refuses
 * `test_<name>`.
 *
 * Write each value unencoded, as the handler reads it. It is percent-encoded, so a `/`
 * goes out as `%2F` and can't meet a pattern that needs a literal `/`.
 */
export type RouteParamValues = Readonly<Record<string, Readonly<Record<string, string>>>>;

/**
 * Fill the params of a route path, optional ones included. Each takes the first of:
 *
 * - its value in `param_values`, percent-encoded
 * - `test_<name>`, unless the param's schema refuses it
 * - the nil UUID, for a UUID
 * - a string built from the param's schema, percent-encoded, or `test_<name>` when it
 *   holds a `/`
 *
 * The params schema can still refuse the filled params. That gives no error here, and
 * the request gets a 400: supply values it accepts in `param_values`. A param with an
 * unusual pattern, or parsed into a number, usually needs one.
 *
 * The value of a `:name{re}` param, supplied or not, must match the pattern in its
 * percent-encoded form, which is what the router matches.
 *
 * @param params_schema - the route's params schema, an object schema
 * @param param_values - the route's entry of `RouteParamValues`
 * @throws Error when `params_schema` is no object schema; when `param_values` names no
 *   param of the path, or supplies `''`, a lone surrogate, or a `.` or `..`, which the
 *   URL resolves away; and when a param's value doesn't match its pattern
 */
export const resolve_valid_path = (
	path: string,
	params_schema?: AnySchema,
	param_values?: Readonly<Record<string, string>>
): string => {
	const view = params_schema
		? to_object_schema_view(params_schema, `resolve_valid_path(${path}): the params schema`)
		: null;
	const generate = (name: string): string => {
		const fallback = encodeURIComponent(`test_${name}`);
		const field_schema = view?.field_schema(name);
		if (!field_schema) return fallback;
		if (accepts(field_schema, `test_${name}`)) return fallback;
		const format = detect_format(field_schema);
		if (format === 'uuid') return NIL_UUID;
		const generated = generate_valid_string(field_schema);
		if (generated.includes('/')) return fallback;
		return encodeURIComponent(generated);
	};
	const encode_supplied = (name: string, supplied: string): string => {
		// a bare param matches no empty segment, and the URL resolves `.` and `..` away
		if (supplied === '' || supplied === '.' || supplied === '..') {
			throw new Error(
				`resolve_valid_path: the value supplied for the param \`${name}\` of \`${path}\` is ${JSON.stringify(
					supplied
				)}, which the URL normalizes away, so the request would not reach the route`
			);
		}
		try {
			return encodeURIComponent(supplied);
		} catch (error) {
			if (!(error instanceof URIError)) throw error;
			throw new Error(
				`resolve_valid_path: the value supplied for the param \`${name}\` of \`${path}\` holds a lone surrogate, which can't be percent-encoded`
			);
		}
	};
	const names: Set<string> = new Set();
	const segments = split_route_template(path).map((segment) => {
		const param = parse_route_param(segment);
		if (!param) return segment;
		const { name, pattern } = param;
		names.add(name);
		const supplied =
			param_values && Object.hasOwn(param_values, name) ? param_values[name] : undefined;
		const value = supplied === undefined ? generate(name) : encode_supplied(name, supplied);
		if (pattern !== null && !compile_route_param_pattern(pattern).test(value)) {
			throw new Error(
				`resolve_valid_path: the param \`${name}\` of \`${path}\` resolves to ${JSON.stringify(
					value
				)}${
					supplied === undefined ? ',' : ', the value supplied for it,'
				} which its pattern \`{${pattern}}\` refuses, so the request would reach no route — supply a value the pattern accepts in the suite's \`param_values\`, under the route's key (\`'METHOD ${path}'\`) and then \`${name}\``
			);
		}
		return value;
	});
	if (param_values) {
		for (const name of Object.keys(param_values)) {
			if (!names.has(name)) {
				throw new Error(
					`resolve_valid_path: \`param_values\` names \`${name}\`, which is no param of \`${path}\``
				);
			}
		}
	}
	return (path.startsWith('/') ? '/' : '') + segments.join('/');
};

/**
 * Generate a request body that a route's or action's input schema accepts, or
 * `undefined` for a void or null input, which takes none.
 *
 * @throws Error when the input is not an object, void or null schema
 *   (`to_body_input`), or when it refuses the generated body, with the parse's issues
 */
export const generate_valid_body = (
	input_schema: AnySchema
): Record<string, unknown> | undefined => {
	const view = to_body_input(input_schema, 'generate_valid_body: the input');
	if (!view) return undefined;
	const { value, result } = generate_valid_object_from_view(view, input_schema);
	if (!result.ok) {
		throw new Error(
			`generate_valid_body: generated body fails validation — ` +
				`fix generate_valid_value for: ${format_issues(result.issues)}`
		);
	}
	return value;
};
