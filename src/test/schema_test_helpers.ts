/**
 * What a fuz_schema parse gave, in the shapes the schema tests compare.
 *
 * @module
 */

import { assert } from 'vitest';
import {
	format_issue,
	is_schema,
	parse,
	type AnySchema,
	type SchemaIssue
} from '@fuzdev/fuz_schema/schema.ts';

import { to_wire_issues, type WireIssue } from '#lib/schema_issues.ts';

/** A parse's output, or its wire issues. */
export type ParseOutcome = { ok: true; value: unknown } | { ok: false; issues: Array<WireIssue> };

/** What a parse gave: its output, or its wire issues. */
export const outcome_of = (schema: Parameters<typeof parse>[0], input: unknown): ParseOutcome => {
	const result = parse(schema, input);
	return result.ok
		? { ok: true, value: result.value }
		: { ok: false, issues: to_wire_issues(result.issues) };
};

/** The wire issues of a refusal, or `null` for an acceptance. */
export const issues_of = (schema: AnySchema, input: unknown): Array<WireIssue> | null => {
	const result = parse(schema, input);
	return result.ok ? null : to_wire_issues(result.issues);
};

/** The issues as `[kind, path, expected]`, or `null` for an acceptance. */
export const shape_of = (schema: AnySchema, input: unknown): Array<unknown> | null =>
	issues_of(schema, input)?.map((i) => [i.kind, i.path, i.expected]) ?? null;

/** The first issue of a failed parse, with its message. */
export const first_issue = (
	schema: AnySchema,
	input: unknown
): Pick<SchemaIssue, 'kind' | 'path' | 'expected' | 'received'> & { message: string } => {
	const result = parse(schema, input);
	assert.ok(!result.ok);
	const { kind, path, expected, received } = result.issues[0]!;
	return { kind, path, expected, received, message: format_issue(result.issues[0]!) };
};

/** A route or action spec's slot, typed `AnySchema`, as the fuz_schema schema it must be. */
export const fuz_slot = (schema: AnySchema | undefined): AnySchema => {
	if (!is_schema(schema)) throw new Error('a spec slot is no fuz_schema schema');
	return schema;
};
