/**
 * Allowlist patterns for tests, parsed as production parses `ALLOWED_ORIGINS`.
 *
 * @module
 */

import { parse_allowed_origins } from '#lib/http/origin.ts';

/**
 * The patterns `parse_allowed_origins` reads from `raw`.
 *
 * @throws Error when `raw` is no valid allowlist
 */
export const parse_origins = (raw: string): Array<RegExp> => {
	const result = parse_allowed_origins(raw);
	if (!result.ok) throw new Error(`invalid allowlist: ${raw}`);
	return result.origins;
};
