/**
 * Formatting env values for logs and startup summaries, with secrets masked.
 *
 * @module
 */

/** Placeholder displayed in place of secret values. */
export const MASKED_VALUE = '***';

/**
 * An env value for display: a string as it is, `undefined` as `undefined`, and
 * anything else as JSON. A secret is always `MASKED_VALUE`, even when unset.
 */
export const format_env_display_value = (value: unknown, secret: boolean): string => {
	if (secret) return MASKED_VALUE;
	if (typeof value === 'string') return value;
	if (value === undefined) return 'undefined';
	return JSON.stringify(value);
};
