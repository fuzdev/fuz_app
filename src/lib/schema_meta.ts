/**
 * The keys fuz_app adds to `@fuzdev/fuz_schema`'s `SchemaMeta`, by declaration
 * merging, and what reads them. `sensitivity.ts` and `id_access.ts` add the others.
 *
 * @module
 */

import type { AnySchema, SchemaIssue } from '@fuzdev/fuz_schema/schema.ts';
import {
	collect_schema_meta,
	get_schema_entries,
	resolve_schema_meta,
	unwrap_schema
} from '@fuzdev/fuz_schema/introspect.ts';
import { get_meta } from '@fuzdev/fuz_schema/meta.ts';

import { assert_validation_schema, issue_is_on_input } from './schema_issues.ts';

declare module '@fuzdev/fuz_schema/meta.ts' {
	interface SchemaMeta {
		/**
		 * The `error.data.reason` an action's input is refused with when this field is
		 * at fault: missing, of the wrong type, out of range, malformed, or with a fault
		 * anywhere inside it. An undeclared field's refusal carries none, and the message
		 * is the generic `invalid params` either way. A U+0000 or an own `__proto__` key
		 * anywhere in the params is refused before the schema runs, with a reason of its own.
		 *
		 * Declared at the field, on any of its layers, the outermost winning
		 * (`resolve_schema_meta`). A nested field's own overrides its parent's for a fault
		 * inside it. The Rust twin owes the same reason on every refusal of the field.
		 *
		 * Defined for a body with one fault. With several, the first issue decides, and a
		 * twin that checks in another order may differ. Any issue on the input itself, such
		 * as an unknown key, leaves the reason out (`resolve_issues_invalid_reason`).
		 */
		invalid_reason?: string;
		/**
		 * Set on an action's **input** schema that accepts `{}` while its handler
		 * refuses `{}` with a declared reason: an input taking one of several optional
		 * selectors, where the handler names the missing or conflicting one. A check in
		 * the schema would answer an `invalid_params` with no reason first.
		 *
		 * A call with no input is never valid for such an action, so the typed surface
		 * keeps its input required (`action_input_is_optional`). Read from the input
		 * schema itself (`get_meta`), so a wrapper around it drops it.
		 */
		empty_input_handler_guarded?: boolean;
		/** JSON Schema's `readOnly` annotation, which `to_json_schema` copies onto the node. */
		readOnly?: boolean;
	}
}

/**
 * Whether an action's input schema declares that the handler refuses the `{}` it
 * accepts: `empty_input_handler_guarded: true` in its own `meta` (`get_meta`).
 *
 * @throws Error when `schema` is no schema
 */
export const is_empty_input_handler_guarded = (schema: AnySchema): boolean => {
	assert_validation_schema(schema, 'is_empty_input_handler_guarded: the input');
	return get_meta(schema)?.empty_input_handler_guarded === true;
};

/**
 * Whether an input schema carries a `sensitivity` of any level at any depth: on
 * the schema itself, or on any wrapper, step of a pipe, option of a union, entry,
 * item, or value inside it.
 *
 * It keeps a read's input off the URL, which proxies and server logs record:
 * `FrontendHttpTransport` sends a read (`side_effects: false`) as a `GET`, its
 * params in the query string, only when this is `false`.
 *
 * @throws Error when `schema` is no schema, which would otherwise read as holding none
 */
export const schema_has_sensitive_field = (schema: AnySchema): boolean => {
	assert_validation_schema(schema, 'schema_has_sensitive_field: the input');
	return collect_schema_meta(schema, 'sensitivity', { structural: true }).length > 0;
};

/**
 * The `invalid_reason` of the deepest field along `path` that declares one, or
 * `undefined`.
 *
 * Walks object fields only, each read through its wrappers. A segment that is no
 * key of an object schema (an array index, a union member's key, an unknown key)
 * ends the walk, so a fault inside a declared field still resolves to that field's
 * reason. An empty path, and a schema that is no object, resolve to `undefined`.
 *
 * @param path - a failing issue's path
 */
export const resolve_invalid_reason = (
	input_schema: AnySchema,
	path: ReadonlyArray<PropertyKey>
): string | undefined => {
	let reason: string | undefined;
	let schema = input_schema;
	for (const segment of path) {
		if (typeof segment !== 'string') break;
		const entries = get_schema_entries(schema);
		if (!entries || !Object.hasOwn(entries, segment)) break;
		const field = entries[segment]!;
		reason = resolve_schema_meta(field, 'invalid_reason') ?? reason;
		schema = field;
	}
	return reason;
};

/**
 * The `error.data.reason` a failed input parse answers: the declared reason
 * of the first issue's field (`resolve_invalid_reason`), or `undefined` when any
 * issue sits on the input itself (`issue_is_on_input`). The Rust twin refuses an
 * unknown key before it answers any field's reason, so a stale client sending an
 * extra key gets no field's reason from either spine, whatever else its body gets
 * wrong.
 *
 * A parse reports at most a hundred issues, so faults on the fields can crowd
 * an unknown key out of them. For a strict `object`, `input` itself is checked for
 * a key the schema doesn't name, whatever the issues hold.
 *
 * @param issues - the failed parse's issues, in the parse's order
 * @param input - the value that was parsed
 */
export const resolve_issues_invalid_reason = (
	input_schema: AnySchema,
	issues: ReadonlyArray<SchemaIssue>,
	input: unknown
): string | undefined => {
	const first = issues[0];
	if (!first || issues.some(issue_is_on_input)) return undefined;
	if (has_unknown_root_key(input_schema, input)) return undefined;
	return resolve_invalid_reason(input_schema, first.path);
};

/**
 * Whether `input` has a key the strict `object` at the root of `schema` doesn't
 * name, read as that object's own check reads it (`for in`, then `Object.hasOwn`).
 */
const has_unknown_root_key = (schema: AnySchema, input: unknown): boolean => {
	const root = unwrap_schema(schema);
	if (root.kind !== 'object') return false;
	if (typeof input !== 'object' || input === null || Array.isArray(input)) return false;
	for (const key in input) {
		if (!Object.hasOwn(root.def, key)) return true;
	}
	return false;
};
