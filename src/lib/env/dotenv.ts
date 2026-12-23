/**
 * Dotenv file parsing and loading.
 *
 * @module
 */

import type { FsReadDeps } from '../runtime/deps.ts';

/**
 * Parse a dotenv-format string into a record. The last assignment of a key wins.
 *
 * How a value reads depends on its quotes:
 *
 * - **`"..."`**: `\\`, `\"`, `\n`, and `\r` are decoded, the escapes
 *   `update_env_content` writes. Any other backslash is kept.
 * - **`'...'`**: literal, with no escapes.
 * - **Unquoted**: trimmed, and cut at a `#` that starts it or follows whitespace.
 *   `KEY=v # c` reads as `v`, and `KEY=https://x.com#frag` keeps its fragment.
 *
 * A `#` comment may follow a closing quote (`KEY="v" # c` reads as `v`). When any
 * other text follows it, or the quote never closes, the value is the raw text,
 * quotes included. A value ends at its line, even inside quotes.
 *
 * A leading `export ` on a line is ignored, and a line without `=` is skipped.
 */
// Line tokenization (trim, skip empties/comments, strip a leading `export `,
// split on first `=`) is mirrored in `update_env_variable.ts`'s
// `find_last_key_line_index`.
export const parse_dotenv = (content: string): Record<string, string> => {
	const result: Record<string, string> = {};
	for (const line of content.split('\n')) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith('#')) continue;
		const assignment = trimmed.startsWith('export ') ? trimmed.slice(7) : trimmed;
		const eq_index = assignment.indexOf('=');
		if (eq_index === -1) continue;
		const key = assignment.slice(0, eq_index).trim();
		let value = assignment.slice(eq_index + 1).trim();

		if (value.startsWith('"')) {
			const close = find_closing_double_quote(value);
			if (close !== -1 && is_comment_or_empty_after(value, close)) {
				value = unescape_double_quoted(value.slice(1, close));
			}
		} else if (value.startsWith("'")) {
			const close = value.indexOf("'", 1);
			if (close !== -1 && is_comment_or_empty_after(value, close)) {
				value = value.slice(1, close);
			}
		} else if (value.startsWith('#')) {
			value = '';
		} else {
			const comment_idx = value.search(/\s+#/);
			if (comment_idx !== -1) value = value.slice(0, comment_idx).trimEnd();
		}

		result[key] = value;
	}
	return result;
};

/**
 * The index of the unescaped closing `"` in a value that starts with one, or -1
 * when it never closes.
 */
const find_closing_double_quote = (value: string): number => {
	let i = 1;
	while (i < value.length) {
		const ch = value[i];
		if (ch === '\\' && i + 1 < value.length) {
			i += 2;
			continue;
		}
		if (ch === '"') return i;
		i++;
	}
	return -1;
};

/**
 * Whether everything after `pos` (the closing quote) is whitespace or a
 * `# ...` comment. When it isn't, the value is left raw.
 */
const is_comment_or_empty_after = (value: string, pos: number): boolean =>
	/^\s*(#.*)?$/s.test(value.slice(pos + 1));

/**
 * Decode the inside of a `"..."` value: `\\`, `\"`, `\n`, and `\r`, with any
 * other backslash kept.
 *
 * One pass, since chained `replace` calls would decode an escaped backslash and
 * then read it as the start of another escape: `\\n` would become a newline.
 */
const unescape_double_quoted = (s: string): string => {
	let result = '';
	let i = 0;
	while (i < s.length) {
		const ch = s[i];
		if (ch === '\\' && i + 1 < s.length) {
			const next = s[i + 1];
			if (next === '\\' || next === '"') {
				result += next;
				i += 2;
				continue;
			}
			if (next === 'n') {
				result += '\n';
				i += 2;
				continue;
			}
			if (next === 'r') {
				result += '\r';
				i += 2;
				continue;
			}
		}
		result += ch;
		i++;
	}
	return result;
};

/**
 * Load and parse an env file (`parse_dotenv`), `null` when it doesn't exist.
 *
 * @throws Error if reading fails for any reason other than `ENOENT`
 */
export const load_env_file = async (
	runtime: Pick<FsReadDeps, 'read_text_file'>,
	path: string
): Promise<Record<string, string> | null> => {
	try {
		const content = await runtime.read_text_file(path);
		return parse_dotenv(content);
	} catch (error) {
		if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
			return null;
		}
		throw error;
	}
};
