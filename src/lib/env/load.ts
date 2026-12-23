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
 * its own message.
 */
export class EnvValidationError extends Error {
	/** The raw env values that were read, secrets included: every key of the schema, unset ones as `undefined`. */
	readonly raw: Record<string, string | undefined>;
	/** The validation issues, which hold no env value, only the keys in their paths. */
	readonly issues: Array<SchemaIssue>;
	/** True if every env var was undefined (nothing loaded). */
	readonly all_undefined: boolean;

	constructor(raw: Record<string, string | undefined>, issues: Array<SchemaIssue>) {
		super('Environment validation failed');
		this.raw = raw;
		this.issues = issues;
		this.all_undefined = Object.values(raw).every((v) => v === undefined);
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
	const raw: Record<string, string | undefined> = {};
	const present: Record<string, string> = {};
	for (const key in entries) {
		const value = get_env(key);
		raw[key] = value;
		if (value !== undefined) present[key] = value;
	}

	const result = parse(schema, present);

	if (!result.ok) {
		throw new EnvValidationError(raw, result.issues);
	}

	return result.value;
};
