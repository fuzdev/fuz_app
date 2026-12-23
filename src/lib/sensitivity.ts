/**
 * Sensitivity levels for schema metadata: which values are masked in startup
 * logs, surface explorers, and test output, and which are kept out of URLs.
 *
 * A `@fuzdev/fuz_schema` schema declares one with `meta(schema, {sensitivity})`, a
 * key this module adds to fuz_schema's `SchemaMeta` by declaration merging. A
 * module that marks a field and imports nothing else that brings the key in adds
 * `import type {} from '@fuzdev/fuz_app/sensitivity.ts';`.
 *
 * @module
 */

import { collect_schema_meta } from '@fuzdev/fuz_schema/introspect.ts';
import type { AnySchema } from '@fuzdev/fuz_schema/schema.ts';

// TODO does this belong in its own module like this? and should it be a schema? what other values?

/**
 * Sensitivity level for a schema field.
 *
 * - `'secret'` — value is masked in logs and UI (e.g. passwords, API keys, signing keys)
 *   and kept out of URLs
 * - `'personal'` — personal data (email fragments, names, search terms about
 *   people): kept out of URLs — a read whose input carries it is sent as a
 *   `POST`, not a `GET` (`schema_has_sensitive_field`) — but not masked in
 *   logs or UI
 */
export type Sensitivity = 'secret' | 'personal';

declare module '@fuzdev/fuz_schema/meta.ts' {
	interface SchemaMeta {
		/**
		 * How sensitive the value is (`Sensitivity`). It counts on any wrapper of the
		 * field, step of its `pipe`, or option of its union (`find_schema_sensitivity`).
		 */
		sensitivity?: Sensitivity;
	}
}

/**
 * The strongest `sensitivity` a `@fuzdev/fuz_schema` field declares, `'secret'`
 * over `'personal'`, or `undefined` when it declares none.
 *
 * Reads every wrapper, every schema and action of a `pipe` (not only its first),
 * every option of a union, and a `lazy`'s schema, so a mark on any of them counts.
 * A wrapper given `sensitivity: undefined` clears the marks of the layers it wraps,
 * but not those of a union's options or a pipe's later steps.
 *
 * It stops at an object's entries and at the items or values of an array or a
 * record, whose own marks don't count here (`schema_has_sensitive_field` reads
 * them).
 */
export const find_schema_sensitivity = (schema: AnySchema): Sensitivity | undefined => {
	let found: Sensitivity | undefined;
	for (const sensitivity of collect_schema_meta(schema, 'sensitivity')) {
		if (sensitivity === 'secret') return 'secret';
		found = sensitivity;
	}
	return found;
};
