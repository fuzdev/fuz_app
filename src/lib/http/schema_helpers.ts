/**
 * Pure helpers over schemas and middleware paths: what kind a schema is, the
 * JSON value a request or a reply is parsed from, the JSON Schema the surface
 * carries, and which middleware applies to a path.
 *
 * @module
 */

import { to_error_message } from '@fuzdev/fuz_util/error.ts';
import {
	parse,
	type AnySchema,
	type Infer,
	type SchemaKind,
	type SchemaResult
} from '@fuzdev/fuz_schema/schema.ts';
import { unwrap_schema } from '@fuzdev/fuz_schema/introspect.ts';
import { to_json_schema } from '@fuzdev/fuz_schema/json_schema.ts';

import { assert_validation_schema, unknown_key_targets } from '../schema_issues.ts';

/**
 * The kind the testing generators switch on: the innermost layer's
 * `@fuzdev/fuz_schema` kind, with an object schema of any strictness as
 * `'object'`, and a `literal(null)` and a `literal(undefined)` (`s.void`) as
 * `'null'` and `'void'`.
 */
export type SchemaFieldBaseType =
	Exclude<SchemaKind, 'loose_object' | 'strip_object' | 'object_with_rest'> | 'null' | 'void';

/**
 * What the testing generators read of one field of an object schema
 * (`to_object_schema_view`, `testing/schema_generators.ts`).
 */
export interface SchemaFieldInfo {
	name: string;
	/** The innermost layer's kind, `SchemaFieldBaseType`. */
	base_type: SchemaFieldBaseType;
	/** Whether the field has no `optional` layer. That includes a field with a default, whose key can be missing. */
	required: boolean;
	/** Whether the parse fills the key in when it is missing. */
	has_default: boolean;
	/** Whether a wrapping layer accepts `null`. */
	nullable: boolean;
}

/**
 * Whether a schema is exactly `literal(null)`. A `nullable(string)`, which accepts
 * `null` among other values, is not.
 */
export const is_null_schema = (schema: AnySchema): boolean =>
	schema.kind === 'literal' && schema.def === null;

/**
 * Whether a schema is exactly `literal(undefined)`, which is what `s.void` is. An
 * `optional` schema is not.
 *
 * It is the input of an action that takes no params. A null schema doesn't fit there,
 * as JSON-RPC 2.0 forbids `params: null`.
 */
export const is_void_schema = (schema: AnySchema): boolean =>
	schema.kind === 'literal' && schema.def === undefined;

/**
 * Normalize the raw `params` of a void input (`is_void_schema`): an absent
 * `params`, an empty object, and the `null` a GET `?params=null` parses to
 * are all the no-arg call (`undefined`); anything else passes through for the
 * void schema to refuse.
 *
 * JSON-RPC 2.0 lets a parameterless call omit `params`, and an empty by-name
 * structure carries no parameters, so refusing `{}` would only break clients
 * that send it for a parameterless call. Arrays — `[]` included — are not
 * normalized: RPC params are by-name only. The Rust spine's
 * `require_void_params` accepts the same shapes. Receiving ends reach it
 * through `to_input_params`.
 */
export const to_void_params = (raw_params: unknown): unknown => {
	if (raw_params === undefined || raw_params === null) return undefined;
	if (
		typeof raw_params === 'object' &&
		!Array.isArray(raw_params) &&
		Object.keys(raw_params).length === 0
	) {
		return undefined;
	}
	return raw_params;
};

/**
 * Normalize the raw `params` of an RPC call for `input` to validate: for a void
 * input (`is_void_schema`), `to_void_params`; for any other, an absent or `null`
 * `params` reads as `{}`, so an all-optional object input accepts a call that
 * omits them.
 *
 * The server's dispatch and a peer's both read params through this, so neither is
 * stricter than the other about absent ones.
 */
export const to_input_params = (input: AnySchema, raw_params: unknown): unknown =>
	is_void_schema(input) ? to_void_params(raw_params) : (raw_params ?? {});

/** What one walk of a parsed JSON value finds (`scan_json_value`). */
export interface JsonValueScan {
	/** An object holds an own `__proto__` key, at any depth (`ERROR_PARAMS_PROTO_KEY`). */
	proto_key: boolean;
	/** A string or an object key holds U+0000 (`ERROR_PARAMS_NUL`). */
	nul: boolean;
}

/**
 * Walks a parsed JSON value once for an own `__proto__` key, and for U+0000 in a
 * string or a key, at any depth.
 *
 * `JSON.parse` defines `"__proto__"` as an ordinary own key, but the first
 * plain assignment that copies it (`target[key] = value`, as a merge loop or
 * `Object.assign` does) hits the prototype setter instead, so stored JSON
 * carrying one is a prototype-pollution sink for whoever reads it back. An
 * own `constructor` or `prototype` key is not checked.
 *
 * U+0000 is valid JSON (`"\u0000"`), but Postgres refuses it in `text` and in
 * `jsonb`, so a value holding one fails its write with a 500.
 *
 * It reads the parsed value, not the text, so of two duplicate keys only the kept
 * one is walked. The twin is `fuz_http::scan_json_value`.
 */
export const scan_json_value = (value: unknown): JsonValueScan => {
	let proto_key = false;
	let nul = false;
	// an explicit stack: `JSON.parse` accepts nesting deep enough to overflow the call stack
	const stack: Array<unknown> = [value];
	while (stack.length > 0 && !(proto_key && nul)) {
		const current = stack.pop();
		if (typeof current === 'string') {
			if (!nul && current.includes('\0')) nul = true;
			continue;
		}
		if (typeof current !== 'object' || current === null) continue;
		if (Array.isArray(current)) {
			for (const item of current) stack.push(item);
			continue;
		}
		const record = current as Record<string, unknown>;
		for (const key of Object.keys(record)) {
			if (key === '__proto__') proto_key = true;
			if (!nul && key.includes('\0')) nul = true;
			stack.push(record[key]);
		}
	}
	return { proto_key, nul };
};

/**
 * `parse(schema, value)`, except that keys the schema doesn't declare are
 * dropped rather than refused: the forward-compatible read of a payload a
 * remote authored. `value` itself is never mutated.
 *
 * Output schemas are strict, so that the server's DEV output validation catches a
 * handler leaking fields. The receiving side is often older than the remote it
 * talks to, since a deploy lands before open tabs reload, and a remote that adds
 * a field is making a compatible change. This matches serde's default on the Rust
 * spine, which ignores unknown fields.
 *
 * It still fails on:
 *
 * - any other issue, such as a wrong type or a missing field
 * - an unknown key inside a `union`, which fails as one issue of the union's own.
 *   A `tagged_union`'s unknown keys are dropped, by the option its discriminator
 *   picks
 *
 * An unknown key that only a later stage of a `pipe` refuses can fail too, such as one
 * a `transform` moved, or one of too many (`UNKNOWN_KEY_PASSES_MAX`).
 */
export const safe_parse_dropping_unknown_keys = <T extends AnySchema>(
	schema: T,
	value: unknown
): SchemaResult<Infer<T>> => {
	let parsed = parse(schema, value);
	let stripped: unknown;
	for (let pass = 0; !parsed.ok && pass < UNKNOWN_KEY_PASSES_MAX; pass++) {
		const targets = unknown_key_targets(parsed.issues);
		if (!targets) return parsed;
		let removed = false;
		if (stripped === undefined) {
			stripped = structuredClone(value);
			// once: every key a strict `object` the schema reaches doesn't name
			removed = strip_unknown_keys_by_schema(schema, stripped);
		}
		for (const { path, keys } of targets) {
			const target = get_at_path(stripped, path);
			if (typeof target !== 'object' || target === null) continue;
			for (const key of keys) {
				if (Object.hasOwn(target, key)) {
					Reflect.deleteProperty(target, key);
					removed = true;
				}
			}
		}
		if (!removed) return parsed;
		parsed = parse(schema, stripped);
	}
	return parsed;
};

/**
 * The most parses after the first that `safe_parse_dropping_unknown_keys`
 * runs, each after stripping the keys the one before refused. The bound keeps the
 * work linear in the payload.
 */
export const UNKNOWN_KEY_PASSES_MAX = 4;

/**
 * Deletes from `value`, in place, every own key that a strict `object` validating
 * it doesn't name, and returns whether any was deleted. A parse reports at most a
 * hundred issues, so stripping only the reported keys would take a parse per
 * hundred.
 *
 * Walks the schema with the value: object entries, every item of an `array`, every
 * value of a `record` or `keyed_record` and the `rest` of an `object_with_rest`, a
 * `tagged_union`'s option by its discriminator as the `tagged_union` picks it,
 * and through `optional`, `nullable`, the defaults, a `pipe`'s first schema,
 * and `lazy` (`unwrap_schema`). A `union` is left alone: which option will
 * match isn't known, and one option's strip could delete a key another names.
 *
 * Each object is walked once, by the first schema that reaches it, so an aliased or
 * cyclic value ends. An explicit stack, as a value can nest deeper than the call
 * stack.
 */
const strip_unknown_keys_by_schema = (schema: AnySchema, value: unknown): boolean => {
	let removed = false;
	const seen: Set<object> = new Set();
	// each schema unwrapped once, so a `lazy`'s function is called once per walk
	// for each schema node that reaches it (beside the one call its own `run`
	// makes), not once per value it reaches; a function returning a different
	// schema per call can strip a key the parse's schema names
	const unwrapped: Map<AnySchema, AnySchema> = new Map();
	const unwrap = (node: AnySchema): AnySchema => {
		let s = unwrapped.get(node);
		if (!s) unwrapped.set(node, (s = unwrap_schema(node)));
		return s;
	};
	// each `tagged_union`'s options by discriminator, built as the `tagged_union` builds
	// its own: the last option of a value wins, and a `Map` compares keys by
	// SameValueZero
	const variant_options: Map<AnySchema, Map<unknown, AnySchema>> = new Map();
	const stack: Array<[AnySchema, unknown]> = [[schema, value]];
	while (stack.length > 0) {
		const [node, current] = stack.pop()!;
		if (typeof current !== 'object' || current === null || seen.has(current)) continue;
		seen.add(current);
		let s = unwrap(node);
		if (Array.isArray(current)) {
			if (s.kind === 'array') for (const item of current) stack.push([s.def, item]);
			continue;
		}
		const object = current as Record<string, unknown>;
		if (s.kind === 'tagged_union') {
			let by_value = variant_options.get(s);
			if (!by_value) {
				by_value = new Map();
				for (const option of s.def.options) by_value.set(option.def[s.def.key].def, option);
				variant_options.set(s, by_value);
			}
			// read as the `tagged_union` reads it, through the prototype
			const option = by_value.get(object[s.def.key]);
			if (!option) continue;
			// an option is an object schema, its discriminator an entry of it
			s = unwrap(option);
		}
		switch (s.kind) {
			case 'object':
			case 'loose_object':
			case 'strip_object':
				for (const key of Object.keys(object)) {
					if (Object.hasOwn(s.def, key)) stack.push([s.def[key]!, object[key]]);
					else if (s.kind === 'object') {
						Reflect.deleteProperty(object, key);
						removed = true;
					}
				}
				break;
			case 'object_with_rest':
				for (const key of Object.keys(object)) {
					// the parse drops a `__proto__` key unread, so its value is no rest's
					if (key === '__proto__' && !Object.hasOwn(s.def.entries, key)) continue;
					const entry = Object.hasOwn(s.def.entries, key) ? s.def.entries[key]! : s.def.rest;
					stack.push([entry, object[key]]);
				}
				break;
			case 'record':
				for (const key of Object.keys(object)) stack.push([s.def, object[key]]);
				break;
			case 'keyed_record':
				for (const key of Object.keys(object)) stack.push([s.def.value, object[key]]);
				break;
			default:
			// a `union` and every other kind: nothing to strip
		}
	}
	return removed;
};

const get_at_path = (value: unknown, path: ReadonlyArray<PropertyKey>): unknown => {
	let current = value;
	for (const segment of path) {
		if (typeof current !== 'object' || current === null) return undefined;
		current = (current as Record<PropertyKey, unknown>)[segment];
	}
	return current;
};

/**
 * Whether a schema is a strict `object`, which refuses unknown keys, where
 * `strip_object` drops them and `loose_object` keeps them.
 *
 * A `pipe` reads as its first schema, or as not strict when one of its stages is a
 * `transform`. `meta`, `message`, `brand` and `flavor` keep the kind of what they
 * are given. An `optional` or a `lazy` of a strict object reads not strict, though it
 * refuses unknown keys too.
 */
export const is_strict_object_schema = (schema: AnySchema): boolean =>
	untransformed_head(schema)?.kind === 'object';

/**
 * The schema a value reaches first through every `pipe` it starts with, or
 * `null` when any of those pipes has a `transform` stage.
 */
const untransformed_head = (schema: AnySchema): AnySchema | null => {
	let s = schema;
	while (s.kind === 'pipe') {
		const stages = s.def as ReadonlyArray<AnySchema>;
		if (stages.some((stage) => stage.kind === 'transform')) return null;
		s = stages[0]!;
	}
	return s;
};

export interface SchemaToSurfaceOptions {
	/**
	 * Which side of a parse to describe: `'input'`, what it accepts (a
	 * request body, params, query), or `'output'`, what it returns (a
	 * response, an error body, a pushed event).
	 *
	 * @default 'output'
	 */
	io?: 'input' | 'output';
	/** Names the schema in a thrown error, e.g. `POST /api/thing input`. */
	source?: string;
	/**
	 * Called when part of the schema has no JSON Schema form and is left out or
	 * written as `{}`: once, with the emitter's message for the first such part.
	 */
	on_unrepresentable?: (message: string) => void;
}

/**
 * Convert a `@fuzdev/fuz_schema` schema to its JSON Schema for the surface
 * (`to_json_schema`), with `$schema`, `default` and `id_access` stripped from
 * every node. `null` for a null schema (`is_null_schema`) and a void schema
 * (`is_void_schema`): no body, no params.
 *
 * A part JSON Schema can't say (a transform on the output side, a `check`) is
 * left out or written as `{}`, and `options.on_unrepresentable` hears of it.
 * `unknown` is `{}` too, with no such call.
 *
 * A schema it can't write throws rather than answer `null`, which would read as
 * "takes no input" and drop the schema out of every suite reading the surface. An
 * output whose root is a transform (`pipe(object(…), transform(…))`) throws too,
 * unless that root has a `description` or other metadata the surface keeps.
 * `generate_app_surface` runs at server assembly, so either fails the server at boot.
 *
 * @throws Error naming `options.source` when the value is no schema, when the emitter refuses it (such as an entry named like a member of `Object.prototype`), or when it has no JSON Schema form at all
 */
export const schema_to_surface = (schema: AnySchema, options?: SchemaToSurfaceOptions): unknown => {
	assert_validation_schema(schema, options?.source ?? 'schema');
	if (is_null_schema(schema) || is_void_schema(schema)) return null;
	const io = options?.io ?? 'output';
	const write = (unrepresentable: 'throw' | 'any'): unknown =>
		strip_json_schema_noise(to_json_schema(schema, { io, unrepresentable }));
	const fail = (message: string, cause: unknown): Error =>
		new Error(`${options?.source ?? 'schema'}: ${message}`, { cause });
	let gap: unknown;
	try {
		return write('throw');
	} catch (error) {
		gap = error;
	}
	// part of the schema has no JSON Schema form: write the rest
	let json: unknown;
	try {
		json = write('any');
	} catch (error) {
		throw fail(`cannot be written as JSON Schema: ${to_error_message(error)}`, error);
	}
	const message = to_error_message(gap);
	if (typeof json === 'object' && json !== null && Object.keys(json).length === 0) {
		throw fail(`has no JSON Schema form: ${message}`, gap);
	}
	options?.on_unrepresentable?.(message);
	return json;
};

/** The keys stripped from every JSON Schema node the surface writes. */
const SURFACE_STRIPPED_KEYWORDS: ReadonlySet<string> = new Set(['$schema', 'default', 'id_access']);

/** Keywords whose value is one subschema. */
const SUBSCHEMA_KEYWORDS: ReadonlySet<string> = new Set([
	'not',
	'items',
	'additionalProperties',
	'propertyNames',
	'contains',
	'if',
	'then',
	'else'
]);

/** Keywords whose value is an array of subschemas. */
const SUBSCHEMA_ARRAY_KEYWORDS: ReadonlySet<string> = new Set([
	'anyOf',
	'oneOf',
	'allOf',
	'prefixItems'
]);

/** Keywords whose value maps names to subschemas — the names are data, never stripped. */
const SUBSCHEMA_MAP_KEYWORDS: ReadonlySet<string> = new Set([
	'properties',
	'patternProperties',
	'$defs',
	'definitions',
	'dependentSchemas'
]);

/**
 * Strip `$schema`, `default` and `id_access` from every node of a JSON Schema
 * value — the schema nodes only, walked by keyword, so a property named
 * `default` or `id_access` survives in `properties`, and a `const`, `enum` or
 * metadata value is copied as written.
 *
 * `$schema` is noise for snapshots. `default` is runtime behavior, not attack
 * surface structure. `id_access` (`id_access.ts`) is the census's declaration,
 * carried by the action manifest, not the surface.
 */
const strip_json_schema_noise = (node: unknown): unknown => {
	if (typeof node !== 'object' || node === null || Array.isArray(node)) return node;
	const result: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
		if (SURFACE_STRIPPED_KEYWORDS.has(k)) continue;
		if (SUBSCHEMA_KEYWORDS.has(k)) {
			result[k] = strip_json_schema_noise(v);
		} else if (SUBSCHEMA_ARRAY_KEYWORDS.has(k) && Array.isArray(v)) {
			result[k] = v.map(strip_json_schema_noise);
		} else if (SUBSCHEMA_MAP_KEYWORDS.has(k) && typeof v === 'object' && v !== null) {
			const map: Record<string, unknown> = {};
			for (const [name, sub] of Object.entries(v as Record<string, unknown>)) {
				map[name] = strip_json_schema_noise(sub);
			}
			result[k] = map;
		} else {
			result[k] = v;
		}
	}
	return result;
};

/**
 * Whether a middleware path pattern applies to a route path. `*` matches every
 * path, and `/api/*` matches `/api` and every path under it. Any other pattern
 * matches only the identical path: the `:id` of `/api/:id` is literal text.
 */
export const middleware_applies = (mw_path: string, route_path: string): boolean => {
	if (mw_path === '*') return true;
	if (mw_path === route_path) return true;
	if (mw_path.endsWith('/*')) {
		const prefix = mw_path.slice(0, -1); // '/api/*' → '/api/'
		return route_path.startsWith(prefix) || route_path === prefix.slice(0, -1);
	}
	return false;
};

/**
 * Whether two middleware path patterns can match a common route path, each read
 * as `middleware_applies` reads it.
 */
export const middleware_paths_overlap = (a: string, b: string): boolean => {
	if (a === '*' || b === '*') return true;
	// a `/prefix/*` pattern's shortest match is the bare `/prefix` (`/*` → ``)
	const base = (pattern: string): string =>
		pattern.endsWith('/*') ? pattern.slice(0, -2) : pattern;
	return middleware_applies(a, base(b)) || middleware_applies(b, base(a));
};

/**
 * Check if a middleware layer carves a route path out: one of its
 * `carve_outs` applies to it (`middleware_applies`), whether or not its own
 * `path` does.
 */
export const middleware_carves_out = (
	spec: { readonly carve_outs?: ReadonlyArray<{ readonly path: string }> | null },
	route_path: string
): boolean =>
	(spec.carve_outs ?? []).some((carve_out) => middleware_applies(carve_out.path, route_path));

/**
 * Check if a middleware layer runs on a route path: its `path` pattern
 * applies (`middleware_applies`) and none of its `carve_outs` does
 * (`middleware_carves_out`).
 */
export const middleware_spec_applies = (
	spec: {
		readonly path: string;
		readonly carve_outs?: ReadonlyArray<{ readonly path: string }> | null;
	},
	route_path: string
): boolean => middleware_applies(spec.path, route_path) && !middleware_carves_out(spec, route_path);
