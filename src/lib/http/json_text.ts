/**
 * JSON text read as the Rust spine's `serde_json` reads it.
 *
 * `JSON.parse` accepts three things `serde_json` refuses: an escaped lone
 * surrogate (`"\ud800"`, in a string or a key), a number out of `f64` range
 * (`1e400`, which `JSON.parse` reads as `Infinity`), and nesting 128 deep or
 * more. Accepted, they don't survive storage: a lone surrogate is written to a
 * text column as U+FFFD and refused by a `jsonb` one, and `Infinity`
 * serializes as `null`. `parse_json_text` refuses all three, so a request body
 * or frame gets the same verdict on both spines (`invalid_json_body` for a
 * REST body, `parse_error` for a JSON-RPC body or frame, `invalid_params` for
 * `GET /rpc`'s `params`).
 *
 * The check is one linear pass over the text after `JSON.parse` accepts it
 * (`is_serde_json_text`): a few milliseconds a MiB, whatever the text holds.
 *
 * Before any parse, every site counts the text's tokens (`count_json_tokens`)
 * and refuses past `MAX_JSON_TOKENS` with the answer an unparseable text gets,
 * since a parsed tree costs many times its text; the count also prices the
 * text against the server's in-flight budget (`http/inbound_budget.ts`). A
 * request's body and `GET /rpc` `?params=` are charged through the request's
 * binding (`bind_inbound_json_budget`, which `apply_route_specs` makes), held
 * until the response; a WebSocket frame by its socket.
 *
 * `"\u0000"` is not refused here: both parsers accept it. Postgres refuses it,
 * so the input steps do, as an invalid value rather than invalid JSON
 * (`scan_json_value` in `http/schema_helpers.ts`).
 *
 * @module
 */

import {
	inbound_charge,
	MAX_JSON_TOKENS,
	type InboundBytesBudget,
	type InboundBytesCharge
} from './inbound_budget.ts';

/** The nesting depth `serde_json` refuses: a value nested this deep or deeper fails. */
export const JSON_DEPTH_LIMIT = 128;

/**
 * The digits a number's mantissa (or exponent, `NUMBER_EXPONENT_DIGITS_CHECKED`)
 * reaches before it can be out of `f64` range: with an exponent of two digits
 * at most, a mantissa needs more than 200 digits to pass `f64::MAX`. A number
 * this long is read with `Number` to see.
 */
const NUMBER_MANTISSA_DIGITS_CHECKED = 200;
const NUMBER_EXPONENT_DIGITS_CHECKED = 3;

const hex4 = (text: string, at: number): number => parseInt(text.slice(at, at + 4), 16);

const is_high_surrogate = (u: number): boolean => u >= 0xd800 && u <= 0xdbff;
const is_low_surrogate = (u: number): boolean => u >= 0xdc00 && u <= 0xdfff;

/**
 * Whether `text`, which `JSON.parse` accepted, holds nothing `serde_json`
 * refuses — one pass over the text, so its cost is linear whatever it holds:
 *
 * - every `\u` escape of a surrogate is a high one followed at once by a low
 *   one's escape, in a string or a key
 * - nesting stays under `JSON_DEPTH_LIMIT`, counted outside strings
 * - a number long enough to leave `f64` range is finite as `Number` reads it
 *
 * The text, not the parsed value, is what is read: `JSON.parse` keeps the last
 * of two duplicate keys, so a refused value under the first would never be seen,
 * where `serde_json` refuses it as it reads.
 */
const is_serde_json_text = (text: string): boolean => {
	let depth = 0;
	const length = text.length;
	for (let i = 0; i < length; i++) {
		const c = text.charCodeAt(i);
		if (c === 0x22) {
			// a string: the text is valid JSON, so every escape is well formed
			// bounded by `length` too, so text that never closes its string ends
			// the loop rather than reading past the end
			for (i++; i < length; i++) {
				const d = text.charCodeAt(i);
				if (d === 0x22) break;
				if (d !== 0x5c) continue;
				i++;
				if (text.charCodeAt(i) !== 0x75) continue;
				const unit = hex4(text, i + 1);
				i += 4;
				if (is_low_surrogate(unit)) return false;
				if (!is_high_surrogate(unit)) continue;
				if (
					text.charCodeAt(i + 1) !== 0x5c ||
					text.charCodeAt(i + 2) !== 0x75 ||
					!is_low_surrogate(hex4(text, i + 3))
				) {
					return false;
				}
				i += 6;
			}
		} else if (c === 0x5b || c === 0x7b) {
			if (++depth >= JSON_DEPTH_LIMIT) return false;
		} else if (c === 0x5d || c === 0x7d) {
			depth--;
		} else if (c === 0x2d || (c >= 0x30 && c <= 0x39)) {
			const start = i;
			let mantissa_digits = 0;
			let exponent_digits = 0;
			let in_exponent = false;
			for (; i < length; i++) {
				const d = text.charCodeAt(i);
				if (d >= 0x30 && d <= 0x39) {
					if (in_exponent) exponent_digits++;
					else mantissa_digits++;
				} else if (d === 0x65 || d === 0x45) {
					in_exponent = true;
				} else if (d !== 0x2d && d !== 0x2b && d !== 0x2e) {
					break;
				}
			}
			if (
				(mantissa_digits >= NUMBER_MANTISSA_DIGITS_CHECKED ||
					exponent_digits >= NUMBER_EXPONENT_DIGITS_CHECKED) &&
				!Number.isFinite(Number(text.slice(start, i)))
			) {
				return false;
			}
			i--;
		}
	}
	return true;
};

/**
 * Count the JSON tokens in `text`, or `null` past `MAX_JSON_TOKENS` — what a
 * parse would build, without building it. Twin of the Rust spine's
 * `fuz_http::count_json_tokens`, counting the same tokens to the same cap.
 *
 * A token is each `{`, each `[`, each string (keys included), each number, and
 * each literal (`true`, `false`, `null`). The scan is linear, allocates
 * nothing, and ends on any input: it reads characters, not JSON, so invalid
 * text (an unclosed string, stray characters) is counted as far as it goes and
 * left for the parse to refuse. Every token starts with an ASCII character, so
 * the count over the decoded text is the count over its bytes.
 *
 * @param text - the JSON text, unparsed
 * @returns the token count, or `null` past `MAX_JSON_TOKENS`
 */
export const count_json_tokens = (text: string): number | null => {
	let tokens = 0;
	const length = text.length;
	let i = 0;
	while (i < length) {
		const c = text.charCodeAt(i++);
		if (c === 0x22) {
			// to the closing quote, an escape skipping the character it escapes
			while (i < length) {
				const d = text.charCodeAt(i++);
				if (d === 0x5c) i++;
				else if (d === 0x22) break;
			}
		} else if (c === 0x7b || c === 0x5b) {
			// an object or array
		} else if (c === 0x2d || (c >= 0x30 && c <= 0x39)) {
			while (i < length) {
				const d = text.charCodeAt(i);
				if (
					(d >= 0x30 && d <= 0x39) ||
					d === 0x2e ||
					d === 0x65 ||
					d === 0x45 ||
					d === 0x2b ||
					d === 0x2d
				) {
					i++;
				} else {
					break;
				}
			}
		} else if (c === 0x74 || c === 0x66 || c === 0x6e) {
			while (i < length) {
				const d = text.charCodeAt(i) | 0x20;
				if (d >= 0x61 && d <= 0x7a) i++;
				else break;
			}
		} else {
			continue;
		}
		if (++tokens > MAX_JSON_TOKENS) return null;
	}
	return tokens;
};

/**
 * The size of `text` in UTF-8 bytes, without encoding it — what a message is
 * charged for its text (`inbound_charge`). A lone surrogate counts the 3 bytes
 * of the U+FFFD it encodes as.
 */
const utf8_byte_length = (text: string): number => {
	let bytes = 0;
	const length = text.length;
	for (let i = 0; i < length; i++) {
		const u = text.charCodeAt(i);
		if (u < 0x80) bytes += 1;
		else if (u < 0x800) bytes += 2;
		else if (is_high_surrogate(u) && is_low_surrogate(text.charCodeAt(i + 1))) {
			bytes += 4;
			i++;
		} else bytes += 3;
	}
	return bytes;
};

/**
 * The charge of JSON `text` against an in-flight budget (`inbound_charge`): its
 * UTF-8 bytes plus the per-token estimate, or `null` past `MAX_JSON_TOKENS`.
 *
 * @param text - the JSON text, unparsed
 * @returns the charge in bytes, or `null` when the text is past the token cap
 */
export const json_text_charge = (text: string): number | null => {
	const tokens = count_json_tokens(text);
	return tokens === null ? null : inbound_charge(utf8_byte_length(text), tokens);
};

/**
 * Parses JSON text as `JSON.parse` does, refusing what `serde_json` refuses:
 * an escaped lone surrogate, a number out of `f64` range, and nesting
 * `JSON_DEPTH_LIMIT` deep or more.
 *
 * @param text - the JSON text
 * @returns the parsed value
 * @throws SyntaxError when `JSON.parse` throws or the text has one of the three
 */
export const parse_json_text = (text: string): unknown => {
	const value: unknown = JSON.parse(text);
	if (!is_serde_json_text(text)) {
		throw new SyntaxError('JSON text has a value the Rust spine refuses');
	}
	return value;
};

/**
 * Why a request's JSON text was refused: `invalid_json` — past
 * `MAX_JSON_TOKENS`, or not JSON text `parse_json_text` accepts (each site's
 * unparseable answer); `server_busy` — the server's in-flight budget can't hold
 * it now (a 503).
 */
export type JsonTextRefusal = 'invalid_json' | 'server_busy';

/** A request body read as JSON by `read_json_body`: the value, or a refusal. */
export type JsonBodyResult = { ok: true; value: unknown } | { ok: false; refusal: JsonTextRefusal };

/** Whether a request's JSON text was admitted (`admit_request_json_text`). */
export type JsonTextAdmission = { ok: true } | { ok: false; refusal: JsonTextRefusal };

/** The request a body is read from: Hono's `c.req`, structurally, so this module stays hono-free. */
export interface JsonBodyRequest {
	raw: Request;
	arrayBuffer: () => Promise<ArrayBuffer>;
}

/** One request's binding to the server's in-flight budget. */
interface InboundJsonBinding {
	budget: InboundBytesBudget;
	charges: Array<InboundBytesCharge>;
	released: boolean;
	body: Promise<JsonBodyResult> | null;
}

// what `Body.text()` decodes with: UTF-8, one leading BOM dropped, invalid
// bytes replaced
const body_decoder = new TextDecoder();

const inbound_json_bindings: WeakMap<Request, InboundJsonBinding> = new WeakMap();

/**
 * Bind `request` to the server's in-flight budget, so the JSON it carries — its
 * body (`read_json_body`), `GET /rpc`'s `?params=` (`admit_request_json_text`)
 * — is scanned and charged against `budget` before it is parsed, the charges
 * held until the returned release. `apply_route_specs` binds every request it
 * routes and releases once the response is produced.
 *
 * A request already bound keeps its binding, and its owner's release: the
 * one returned here does nothing.
 *
 * @param request - the raw request
 * @param budget - the server's budget (`AppServerContext.inbound_budget`)
 * @returns the release: credits every charge the request holds; a charge taken after it is credited at once
 */
export const bind_inbound_json_budget = (
	request: Request,
	budget: InboundBytesBudget
): (() => void) => {
	if (inbound_json_bindings.has(request)) return () => {};
	const binding: InboundJsonBinding = { budget, charges: [], released: false, body: null };
	inbound_json_bindings.set(request, binding);
	return () => {
		binding.released = true;
		for (const charge of binding.charges.splice(0)) charge.release();
	};
};

const get_binding = (request: Request, caller: string): InboundJsonBinding => {
	const binding = inbound_json_bindings.get(request);
	if (!binding) {
		// fail loud: an unbound read would parse with no bound on what it builds
		throw new Error(
			`${caller}: the request is bound to no in-flight budget — \`apply_route_specs\` binds ` +
				'every request it routes (`bind_inbound_json_budget`)'
		);
	}
	return binding;
};

// `byte_length` is the text's size as it arrived: a body's raw bytes, as the
// Rust spine charges `body.len()`, so invalid UTF-8 a decode widens to U+FFFD
// is charged as sent
const admit = (
	binding: InboundJsonBinding,
	text: string,
	byte_length: number = utf8_byte_length(text)
): JsonTextAdmission => {
	const tokens = count_json_tokens(text);
	if (tokens === null) return { ok: false, refusal: 'invalid_json' };
	const charge = inbound_charge(byte_length, tokens);
	const held = binding.budget.try_charge(charge);
	if (!held) return { ok: false, refusal: 'server_busy' };
	if (binding.released) held.release();
	else binding.charges.push(held);
	return { ok: true };
};

/**
 * Scan `text` and charge it to `request`'s in-flight budget, ahead of its
 * parse: refused `invalid_json` past `MAX_JSON_TOKENS`, `server_busy` when the
 * budget can't hold it now. The charge is held with the request's
 * (`bind_inbound_json_budget`). What `GET /rpc` runs on `?params=`.
 *
 * @param request - the raw request, bound by `apply_route_specs`
 * @param text - the JSON text the request carries
 * @returns whether to go on to the parse
 * @throws Error when `request` is bound to no budget
 */
export const admit_request_json_text = (request: Request, text: string): JsonTextAdmission =>
	admit(get_binding(request, 'admit_request_json_text'), text);

/**
 * Reads a request body as JSON text, once per request: the authorization
 * phase's `acting` read and input validation share the one read. The text is
 * scanned and charged to the request's in-flight budget
 * (`admit_request_json_text`) — its raw byte length, as the Rust spine charges
 * it — then parsed through `parse_json_text`. Reads the body's bytes
 * (`c.req.arrayBuffer()`) and decodes them as the Fetch spec's `text()` does (UTF-8, one
 * leading BOM dropped, invalid bytes replaced), as both read the text and not
 * a parsed value. A body a consumer middleware already read through Hono
 * (`c.req.text()` or `c.req.json()`) comes back re-encoded from Hono's cache,
 * so it is charged and read as re-encoded, not as the raw bytes.
 *
 * @param req - the request, Hono's `c.req`, bound by `apply_route_specs`
 * @returns the parsed body, or why it was refused
 * @throws Error when the request is bound to no budget
 */
export const read_json_body = (req: JsonBodyRequest): Promise<JsonBodyResult> => {
	const binding = get_binding(req.raw, 'read_json_body');
	binding.body ??= req.arrayBuffer().then(
		(bytes): JsonBodyResult => {
			const text = body_decoder.decode(bytes);
			const admitted = admit(binding, text, bytes.byteLength);
			if (!admitted.ok) return admitted;
			try {
				return { ok: true, value: parse_json_text(text) };
			} catch {
				return { ok: false, refusal: 'invalid_json' };
			}
		},
		(): JsonBodyResult => ({ ok: false, refusal: 'invalid_json' })
	);
	return binding.body;
};
