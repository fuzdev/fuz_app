import './assert_dev_env.ts';

/**
 * Reads a `Set-Cookie` line for the test helpers, as RFC 6265 §5.2 has a user
 * agent read it. A browser may read a malformed line another way. Each caller
 * decides what the reading means.
 *
 * @module
 */

export interface SetCookieAttribute {
	/** Lowercased: attribute names are case-insensitive. */
	readonly name: string;
	/** Trimmed, otherwise as written; `''` for a flag such as `HttpOnly`. */
	readonly value: string;
}

/** A `Set-Cookie` line read as a user agent reads it. */
export interface SetCookieLine {
	readonly name: string;
	readonly value: string;
	/** Every attribute, in line order, duplicates kept. */
	readonly attributes: ReadonlyArray<SetCookieAttribute>;
}

/**
 * Read a `Set-Cookie` line.
 *
 * @returns the line, or `null` for one a user agent ignores — no `=` before
 *   the first `;`, or an empty name
 */
export const parse_set_cookie_line = (line: string): SetCookieLine | null => {
	const [head = '', ...rest] = line.split(';');
	const eq = head.indexOf('=');
	if (eq === -1) return null;
	const name = head.slice(0, eq).trim();
	if (name === '') return null;
	const value = head.slice(eq + 1).trim();
	const attributes: Array<SetCookieAttribute> = [];
	for (const part of rest) {
		const attribute_eq = part.indexOf('=');
		const attribute_name = (attribute_eq === -1 ? part : part.slice(0, attribute_eq)).trim();
		if (attribute_name === '') continue;
		attributes.push({
			name: attribute_name.toLowerCase(),
			value: attribute_eq === -1 ? '' : part.slice(attribute_eq + 1).trim()
		});
	}
	return { name, value, attributes };
};

/**
 * The value of the last attribute named `name` (any case), or `undefined`
 * when the line has none.
 */
export const set_cookie_attribute = (cookie: SetCookieLine, name: string): string | undefined => {
	const lowered = name.toLowerCase();
	for (let i = cookie.attributes.length - 1; i >= 0; i--) {
		const attribute = cookie.attributes[i]!;
		if (attribute.name === lowered) return attribute.value;
	}
	return undefined;
};

const MAX_AGE_VALUE_REGEX = /^-?[0-9]+$/;

/**
 * The `Max-Age` a user agent applies — the last one that is an optional `-`
 * then digits, read as an integer — or `null` with none. Zero or less
 * expires the cookie at once.
 */
export const set_cookie_max_age = (cookie: SetCookieLine): number | null => {
	for (let i = cookie.attributes.length - 1; i >= 0; i--) {
		const attribute = cookie.attributes[i]!;
		if (attribute.name === 'max-age' && MAX_AGE_VALUE_REGEX.test(attribute.value)) {
			return Number(attribute.value);
		}
	}
	return null;
};
