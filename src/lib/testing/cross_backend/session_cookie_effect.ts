import '../assert_dev_env.ts';

/**
 * What a response does to the session cookie, read off its `Set-Cookie` lines.
 *
 * @module
 */

import {
	format_session_clear_cookie,
	format_session_set_cookie,
	is_cookie_value
} from '../../auth/session_cookie.ts';
import { parse_set_cookie_line, set_cookie_max_age } from '../set_cookie.ts';

/**
 * What a response does to the session cookie, by its `Set-Cookie` lines for
 * the cookie's name, in order:
 *
 * - `none` — no line for the session cookie
 * - `clear` — exactly one line, the clearing string
 * - `set` — exactly one line minting a cookie: a non-empty value, the fixed
 *   attributes, a positive `Max-Age`
 * - `clear_then_set` — the clear followed by a mint, what a login answers when
 *   the request carried a session cookie that does not verify: the session
 *   middleware prepares the clear before the handler appends the new cookie
 */
export type SessionCookieEffect = 'none' | 'clear' | 'set' | 'clear_then_set';

/**
 * The `Set-Cookie` lines that name the session cookie, in response order.
 *
 * @param set_cookies - every `Set-Cookie` line of the response, in order
 */
export const filter_session_set_cookies = (
	set_cookies: ReadonlyArray<string>,
	cookie_name: string
): Array<string> => set_cookies.filter((line) => parse_set_cookie_line(line)?.name === cookie_name);

/**
 * Whether `line` mints the session cookie byte for byte as
 * `format_session_set_cookie` writes it: a non-empty cookie-octet value and a
 * positive `Max-Age`.
 */
const is_session_mint_line = (line: string, cookie_name: string): boolean => {
	if (!line.startsWith(`${cookie_name}=`)) return false;
	const rest = line.slice(cookie_name.length + 1);
	const semi = rest.indexOf(';');
	if (semi === -1) return false;
	const value = rest.slice(0, semi);
	if (value === '' || !is_cookie_value(value)) return false;
	const cookie = parse_set_cookie_line(line);
	const max_age = cookie ? set_cookie_max_age(cookie) : null;
	if (max_age === null || !Number.isSafeInteger(max_age) || max_age <= 0) return false;
	return line === format_session_set_cookie(cookie_name, value, max_age);
};

/**
 * Classify what a response does to the session cookie, by exact match with the
 * lines the spine writes (`format_session_clear_cookie`,
 * `format_session_set_cookie`).
 *
 * @param set_cookies - every `Set-Cookie` line of the response, in order
 * @returns the effect, or `null` for any other lines for the session cookie, such
 *   as two mints, a clear after a mint, or one with an attribute moved, dropped or
 *   added
 * @throws Error when `cookie_name` is not an RFC 6265 `cookie-name`, even with no lines
 */
export const classify_session_cookie_effect = (
	set_cookies: ReadonlyArray<string>,
	cookie_name: string
): SessionCookieEffect | null => {
	const lines = filter_session_set_cookies(set_cookies, cookie_name);
	const clear = format_session_clear_cookie(cookie_name);
	if (lines.length === 0) return 'none';
	const [first, second] = lines;
	if (lines.length === 1 && first !== undefined) {
		if (first === clear) return 'clear';
		if (is_session_mint_line(first, cookie_name)) return 'set';
		return null;
	}
	if (
		lines.length === 2 &&
		first === clear &&
		second !== undefined &&
		is_session_mint_line(second, cookie_name)
	) {
		return 'clear_then_set';
	}
	return null;
};

/**
 * The `Set-Cookie` lines for the session cookie's name whose value is non-empty
 * or whose `Max-Age` (`set_cookie_max_age`) is positive: the lines a refusal must
 * not carry. Read loosely, unlike `classify_session_cookie_effect`, so a mint in a
 * shape no formatter writes still counts. So does a non-empty value beside
 * `Max-Age=0`, which a browser would drop.
 *
 * @param set_cookies - every `Set-Cookie` line of the response, in order
 */
export const find_session_cookie_mints = (
	set_cookies: ReadonlyArray<string>,
	cookie_name: string
): Array<string> =>
	filter_session_set_cookies(set_cookies, cookie_name).filter((line) => {
		const cookie = parse_set_cookie_line(line);
		if (!cookie) return false;
		if (cookie.value !== '') return true;
		const max_age = set_cookie_max_age(cookie);
		return max_age !== null && max_age > 0;
	});
