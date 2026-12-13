/**
 * What a fuz_schema parse gave, in the shape the schema twin tests compare.
 *
 * @module
 */

import { parse } from '@fuzdev/fuz_schema/schema.ts';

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
