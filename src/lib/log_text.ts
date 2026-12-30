/**
 * Escaping for text a client chose, on its way into a log line.
 *
 * A path read from `c.req.path` is decoded, so `%0A` in a URL is a line break in it.
 *
 * @module
 */

/**
 * What doesn't print, or prints as a gap other than the plain space: the set the
 * Rust twin escapes (`fuz_sys::text::needs_escape`), so the two halfwidth sound
 * marks are out. A code point is unassigned by the runtime's own Unicode version,
 * so the twins can differ on one added lately.
 */
const UNPRINTABLE =
	/(?![ \uff9e\uff9f])[\p{C}\p{Z}\p{Grapheme_Extend}\p{Default_Ignorable_Code_Point}\u2800]/gu;

/**
 * `text` with each unprintable character as JSON's `\uXXXX`, so JSON in it stays
 * the same JSON. `JSON.stringify` alone leaves DEL, the C1 controls and the bidi
 * characters as they are.
 */
export const escape_unprintable = (text: string): string =>
	text.replace(UNPRINTABLE, (c) => {
		let escaped = '';
		for (let i = 0; i < c.length; i++) {
			escaped += '\\u' + c.charCodeAt(i).toString(16).padStart(4, '0');
		}
		return escaped;
	});
