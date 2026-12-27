/**
 * Generic environment loading from `@fuzdev/fuz_schema` object schemas.
 *
 * @module
 */

import { get_schema_entries } from '@fuzdev/fuz_schema/introspect.ts';
import {
	format_issue,
	parse,
	type Infer,
	type Schema,
	type SchemaIssue
} from '@fuzdev/fuz_schema/schema.ts';

/**
 * Thrown by `load_env` when validation fails, with what an app needs to write
 * its own message. It holds no env value, so printing the error shows none.
 */
export class EnvValidationError extends Error {
	/** The validation issues, which name keys in their paths and hold no env value. */
	readonly issues: Array<SchemaIssue>;
	/** True if every env var was undefined (nothing loaded). */
	readonly all_undefined: boolean;

	constructor(issues: Array<SchemaIssue>, all_undefined: boolean) {
		super('Environment validation failed');
		this.issues = issues;
		this.all_undefined = all_undefined;
	}

	/** Each issue as text, like `"PORT: expected decimal digits, received string"`. */
	format_issues(): Array<string> {
		return this.issues.map(format_issue);
	}
}

/**
 * Log an env validation error to stderr, a line for each issue. When
 * `error.all_undefined`, it logs one line saying no environment is configured,
 * and no issues: an app with its own "getting started" text checks that first.
 *
 * @param label - put in brackets before each line, such as `server`
 */
export const log_env_validation_error = (error: EnvValidationError, label?: string): void => {
	const prefix = label ? `[${label}] ` : '';
	if (error.all_undefined) {
		console.error(`${prefix}No environment configured.`);
	} else {
		console.error(`${prefix}Invalid environment configuration:`);
		for (const line of error.format_issues()) {
			console.error(`${prefix}  ${line}`);
		}
	}
};

/**
 * Load and validate env vars against a `@fuzdev/fuz_schema` object schema.
 *
 * Reads every key of the schema's entries with `get_env`. An unset var is
 * left out of the object parsed, not given as `undefined`, so a `pipe` that
 * starts with an `optional` runs none of its steps for it.
 *
 * @param schema - an object schema (`object`, `strip_object`, ..., under any wrappers) of the expected env vars
 * @throws TypeError if `schema` is not an object schema
 * @throws EnvValidationError if validation fails
 */
export const load_env = <T extends Schema<Record<string, unknown>, any>>(
	schema: T,
	get_env: (key: string) => string | undefined
): Infer<T> => {
	const entries = get_schema_entries(schema);
	if (!entries) throw new TypeError(`load_env requires an object schema, got '${schema.kind}'`);
	const present: Record<string, string> = {};
	for (const key in entries) {
		const value = get_env(key);
		if (value !== undefined) present[key] = value;
	}

	const result = parse(schema, present);

	if (!result.ok) {
		throw new EnvValidationError(result.issues, Object.keys(present).length === 0);
	}

	return result.value;
};
