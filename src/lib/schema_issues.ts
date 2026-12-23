/**
 * Validation issues of a `@fuzdev/fuz_schema` parse (`SchemaIssue`) as the
 * stack reads them: on the input or on a field, unknown keys, text, and the
 * one shape every error response carries them in, `WireIssue`.
 *
 * @module
 */

import {
	array,
	format_issue,
	is_schema,
	loose_object,
	number,
	SchemaError,
	string,
	union,
	type AnySchema,
	type Infer,
	type SchemaIssue
} from '@fuzdev/fuz_schema/schema.ts';

/**
 * Throw unless `value` is a `@fuzdev/fuz_schema` schema (`is_schema`), so a spec
 * that declares something else fails at registration rather than at request time.
 *
 * @param label - names the spec and slot in the error, e.g. `RPC action "foo": input`
 * @throws Error when `value` is not a fuz_schema schema
 */
export function assert_validation_schema(
	value: unknown,
	label: string
): asserts value is AnySchema {
	if (is_schema(value)) return;
	throw new Error(`${label} is not a @fuzdev/fuz_schema schema`);
}

/**
 * Whether `issue` sits on the input itself rather than on one of its fields: an
 * issue at an empty path (a non-object input, or a failed `check` of the whole
 * input), or an unknown key of the input object. An unknown key of a nested object
 * is on that field.
 */
export const issue_is_on_input = (issue: SchemaIssue): boolean =>
	issue.path.length === 0 || (issue.kind === 'unknown_key' && issue.path.length === 1);

/** An unknown key a parse refused, and the path of the object holding it. */
export interface UnknownKeyTarget {
	/** The path of the object the key is on, `[]` for the input itself. */
	path: ReadonlyArray<PropertyKey>;
	/** The unknown key, always one. */
	keys: ReadonlyArray<PropertyKey>;
}

/**
 * The unknown keys among `issues`, a target per issue in their order, or `null`
 * when any issue is something else.
 */
export const unknown_key_targets = (
	issues: ReadonlyArray<SchemaIssue>
): Array<UnknownKeyTarget> | null => {
	const targets: Array<UnknownKeyTarget> = [];
	for (const issue of issues) {
		if (issue.kind !== 'unknown_key' || issue.path.length === 0) return null;
		targets.push({ path: issue.path.slice(0, -1), keys: [issue.path.at(-1)!] });
	}
	return targets;
};

/** A failed parse's issues as text, a `format_issue` line each. */
export const format_issues = (issues: ReadonlyArray<SchemaIssue>): string =>
	issues.map(format_issue).join('\n');

/**
 * Whether `err` is a thrown validation failure (what `parse_or_throw` throws),
 * which carries the failed parse's `issues`.
 */
export const is_schema_validation_error = (err: unknown): err is SchemaError =>
	err instanceof SchemaError;

/**
 * A validation issue as an error response carries it: `SchemaIssue` as JSON, with
 * `message` always set. `to_wire_issues` builds it.
 *
 * Loose: a client reads it, and a newer server may add fields.
 */
export const WireIssue = loose_object({
	/**
	 * The fuz_schema kind of the schema or check that failed, or `unknown_key`,
	 * `missing_key`, or `invalid_key` when a key is at fault.
	 */
	kind: string,
	/** Keys from the root value to the one that failed, outermost first. */
	path: array(union([string, number])),
	/** Describes what was expected, as fuz_schema writes it. */
	expected: string,
	/** The type of the value that failed: `'null'`, `'array'`, `'NaN'`, `'Infinity'`, `'-Infinity'`, or its `typeof`. */
	received: string,
	/** The issue as text, `format_issue`'s. */
	message: string
});
export type WireIssue = Infer<typeof WireIssue>;

/**
 * A failed parse's issues as `WireIssue`s, one per issue. Each `message` is
 * `format_issue`'s text, the path included. A symbol key in a path goes as its text.
 */
export const to_wire_issues = (issues: ReadonlyArray<SchemaIssue>): Array<WireIssue> =>
	issues.map((issue) => ({
		kind: issue.kind,
		path: issue.path.map((key) => (typeof key === 'symbol' ? key.toString() : key)),
		expected: issue.expected,
		received: issue.received,
		message: format_issue(issue)
	}));
