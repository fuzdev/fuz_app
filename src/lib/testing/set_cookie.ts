import './assert_dev_env.ts';

/**
 * One reader of a `Set-Cookie` line for the test helpers that read its
 * attributes or its `Max-Age` — the transport jar, the conformance runner's
 * session-cookie classifier, the cookie-attribute suite, and the
 * request-target conformance's clear check — so a line can't be read one way
 * by one helper and another way by the next. Each caller decides what the
 * reading means.
 *
 * The parse is the one RFC 6265 §5.2 has a user agent make: the name-value
 * pair is the text before the first `;`, split at its first `=`, both halves
 * trimmed, and a line with no `=` there or an empty name is ignored; each
 * attribute after it splits at its first `=` too, its name case-insensitive.
 * Only `Max-Age` is given a meaning here (§5.2.2): an optional `-` then
 * digits, leading zeros allowed, anything else ignored, and of several the
 * last valid one wins (§5.3). `Expires`, `Domain` and `Path` keep their raw
 * text.
 * Browsers differ on lines no spine writes — Chromium and Firefox take the
 * last `Max-Age` whether or not it parses, and read a leading number (`1e3`
 * as 1) — so a verdict on such a line is RFC 6265's.
 *
 * @module
 */

/** One attribute of a `Set-Cookie` line, its name lowercased, its value trimmed. */
export interface SetCookieAttribute {
	/** Lowercased: attribute names are case-insensitive. */
	readonly name: string;
	/** Trimmed; `''` for a flag such as `HttpOnly`. */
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

/** A `Max-Age` value a user agent reads: an optional `-`, then digits. */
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
