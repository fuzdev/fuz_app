/**
 * JSON text read as the Rust spine's `serde_json` reads it.
 *
 * `JSON.parse` accepts three things `serde_json` refuses: an escaped lone
 * surrogate (`"\ud800"`, in a string or a key), a number out of `f64` range
 * (`1e400`, which `JSON.parse` reads as `Infinity`), and nesting 128 deep or
 * more. Accepted, the first two don't survive storage: a lone surrogate is
 * written to a text column as U+FFFD and refused by a `jsonb` one, and
 * `Infinity` serializes as `null`. `parse_json_text` refuses all three, so a
 * request body or frame gets the same verdict on both spines
 * (`invalid_json_body` for a REST body, `parse_error` for a JSON-RPC body or
 * frame, `invalid_params` for `GET /rpc`'s `params`).
 *
 * Before it parses a client's JSON, the server counts the text's tokens
 * (`count_json_tokens`) and refuses past `MAX_JSON_TOKENS` with the answer an
 * unparseable text gets, since a parsed tree costs many times its text. The
 * count also prices the text against the server's in-flight budget
 * (`http/inbound_budget.ts`): an HTTP request's before the parse
 * (`bind_inbound_json_budget`), a WebSocket request's by its socket, after it.
 * An HTTP body is charged its bytes sooner, as they arrive (`read_json_body`,
 * `buffer_inbound_body`).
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
 * Why a request's JSON text was refused:
 *
 * - `invalid_json` — past `MAX_JSON_TOKENS`, not JSON text `parse_json_text`
 *   accepts, or a body that couldn't be read. Each site gives its unparseable
 *   answer.
 * - `server_busy` — the server's in-flight budget can't hold it now, a 503.
 *   Decided before the parse, so malformed text can get it too, and for a
 *   body's bytes before the scan, so a body past `MAX_JSON_TOKENS` can.
 */
export type JsonTextRefusal = 'invalid_json' | 'server_busy';

export type JsonBodyResult = { ok: true; value: unknown } | { ok: false; refusal: JsonTextRefusal };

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
	/** The body's bytes as they arrive, then its tokens on top. */
	body_charge: InboundBytesCharge | null;
	/** The body whole, when `buffer_inbound_body` read it. */
	body_bytes: Uint8Array | null;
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
 * held until the returned release. `create_app_server` binds every request ahead
 * of its body limit, `apply_route_specs` every request it routes, and each
 * releases once the response is produced.
 *
 * A request already bound keeps its binding, and its owner's release: the
 * one returned here does nothing.
 *
 * @param budget - the server's budget (`AppServerContext.inbound_budget`)
 * @returns the release: credits every charge the request holds; a charge taken after it is credited at once
 */
export const bind_inbound_json_budget = (
	request: Request,
	budget: InboundBytesBudget
): (() => void) => {
	if (inbound_json_bindings.has(request)) return () => {};
	const binding: InboundJsonBinding = {
		budget,
		charges: [],
		released: false,
		body_charge: null,
		body_bytes: null,
		body: null
	};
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

/** Charge `binding`'s budget until the request's release, or `null` when it can't hold `charge` now. */
const hold = (binding: InboundJsonBinding, charge: number): InboundBytesCharge | null => {
	const held = binding.budget.try_charge(charge);
	if (held) {
		if (binding.released) held.release();
		else binding.charges.push(held);
	}
	return held;
};

/** Charge `bytes` more for `binding`'s body, or `false` when the budget can't hold them now. */
const hold_body = (binding: InboundJsonBinding, bytes: number): boolean => {
	// the response is out: nothing more is charged for it, so the read ends here
	if (binding.released) return false;
	if (binding.body_charge) return binding.body_charge.try_grow(bytes);
	binding.body_charge = hold(binding, bytes);
	return binding.body_charge !== null;
};

/**
 * Scan `text` and charge it to `request`'s in-flight budget, ahead of its
 * parse: refused `invalid_json` past `MAX_JSON_TOKENS`, `server_busy` when the
 * budget can't hold it now. The charge is held with the request's
 * (`bind_inbound_json_budget`). What `GET /rpc` runs on `?params=`.
 *
 * @param request - the raw request, bound by `apply_route_specs`
 * @returns whether to go on to the parse
 * @throws Error when `request` is bound to no budget
 */
export const admit_request_json_text = (request: Request, text: string): JsonTextAdmission => {
	const binding = get_binding(request, 'admit_request_json_text');
	const charge = json_text_charge(text);
	if (charge === null) return { ok: false, refusal: 'invalid_json' };
	return hold(binding, charge) ? { ok: true } : { ok: false, refusal: 'server_busy' };
};

type BodyReader = ReadableStreamDefaultReader<Uint8Array>;

/** How far `read_body` got: `kept` in one buffer, and `refused` with the chunk that ended it. */
interface BodyRead {
	kept: Uint8Array;
	refused: { by: 'max_size' | 'budget'; chunk: Uint8Array } | null;
}

/**
 * Reads a body to its end, or to the first chunk past `max_size` or past what
 * `try_hold` can charge, the rest left unread. Each chunk is charged before it
 * is kept, and copied into one buffer, so a body sent in tiny chunks holds no
 * object per chunk. The buffer grows by doubling: while the read goes on it can
 * be up to twice what is charged, and both sizes exist for the length of a
 * copy. A body read to its end is cut to its size.
 */
const read_body = async (
	reader: BodyReader,
	max_size: number,
	try_hold: (bytes: number) => boolean
): Promise<BodyRead> => {
	let buffer = new Uint8Array(0);
	let size = 0;
	for (;;) {
		const { done, value: chunk } = await reader.read();
		if (done) {
			// cut to size: the body is held until the response, the spare half with it
			return { kept: size === buffer.length ? buffer : buffer.slice(0, size), refused: null };
		}
		const kept = buffer.subarray(0, size);
		const total = size + chunk.length;
		if (total > max_size) return { kept, refused: { by: 'max_size', chunk } };
		if (!try_hold(chunk.length)) return { kept, refused: { by: 'budget', chunk } };
		if (total > buffer.length) {
			buffer = new Uint8Array(Math.min(max_size, Math.max(total, buffer.length * 2)));
			buffer.set(kept);
		}
		buffer.set(chunk, size);
		size = total;
	}
};

/**
 * Reads `request`'s body into memory, up to `max_size`, for a request that
 * declares no length. On a request bound to the server's in-flight budget each
 * chunk is charged as it arrives, until the request's release.
 *
 * The body is read here, so go on with the returned `request`, which carries it
 * and the binding. When the budget can't hold a chunk, `read_json_body` answers
 * `server_busy` for that request, and any other reader still gets the whole
 * body: what was read, then the rest as it arrives. That read fails past
 * `max_size`, and `past_max_size` then says so.
 *
 * @returns `null` when the body is past `max_size`, the rest of it unread
 */
export const buffer_inbound_body = async (
	request: Request,
	body: ReadableStream<Uint8Array>,
	max_size: number
): Promise<{ request: Request; past_max_size: () => boolean } | null> => {
	const binding = inbound_json_bindings.get(request);
	const reader = body.getReader();
	const read = await read_body(reader, max_size, (bytes) => {
		// nothing to charge, or a limit ahead of this one charged it
		if (!binding || binding.body_bytes) return true;
		// a limit ahead of this one was refused it
		if (binding.body) return false;
		return hold_body(binding, bytes);
	});
	if (read.refused?.by === 'max_size') return null;
	// what was read, then what the reader still has
	const chunks = read.refused ? [read.kept, read.refused.chunk] : [read.kept];
	let size = 0;
	const replayed = new ReadableStream<Uint8Array>(
		{
			pull: async (controller) => {
				const chunk = chunks.shift() ?? (await reader.read()).value;
				if (!chunk) {
					controller.close();
					return;
				}
				size += chunk.length;
				if (size > max_size) throw new Error(`request body past the cap of ${max_size} bytes`);
				controller.enqueue(chunk);
			},
			cancel: (reason) => reader.cancel(reason)
		},
		{ highWaterMark: 0 }
	);
	// a stream body needs `duplex`, which the DOM's `RequestInit` doesn't have
	const replacement = new Request(request, { body: replayed, duplex: 'half' } as RequestInit);
	if (binding) {
		inbound_json_bindings.set(replacement, binding);
		if (read.refused) binding.body = Promise.resolve({ ok: false, refusal: 'server_busy' });
		else binding.body_bytes = read.kept;
	}
	return { request: replacement, past_max_size: () => size > max_size };
};

/** The request's body, charged to `binding`, or `null` when the budget can't hold it now. */
const read_bound_body = async (
	req: JsonBodyRequest,
	binding: InboundJsonBinding
): Promise<Uint8Array | null> => {
	if (binding.body_bytes) return binding.body_bytes;
	const request = req.raw;
	// a declared length the budget can't hold now is refused before the body is
	// touched, which on Node is what starts it off the socket. It reserves
	// nothing, so what arrives is what is charged, whatever this says
	if (
		!request.bodyUsed &&
		Number(request.headers.get('content-length')) > binding.budget.available
	) {
		return null;
	}
	if (request.bodyUsed || !request.body) {
		// no stream to read: a middleware read it already, or there is no body
		const bytes = new Uint8Array(await req.arrayBuffer());
		return hold_body(binding, bytes.length) ? bytes : null;
	}
	const { kept, refused } = await read_body(request.body.getReader(), Infinity, (bytes) =>
		hold_body(binding, bytes)
	);
	return refused ? null : kept;
};

/**
 * Reads a request body as JSON text, once per request: the authorization
 * phase's `acting` read and input validation share the one read. The bytes are
 * decoded as the Fetch spec's `text()` does: UTF-8, one leading BOM dropped,
 * invalid bytes replaced.
 *
 * Each chunk is charged to the request's in-flight budget as it arrives, its
 * raw byte length as the Rust spine charges it, so a request whose body never
 * comes holds nothing. The first chunk the budget can't hold is `server_busy`
 * with the rest unread, and so is a declared `Content-Length` it can't hold,
 * its body untouched. A read still going when the request's binding is released
 * ends at its next chunk. Then the text is scanned, its tokens charged on top,
 * and parsed through `parse_json_text`.
 *
 * The body is read off the request's stream, not through Hono, so nothing
 * caches it: a later `c.req.text()` or `c.req.json()` throws on a used body, and
 * after a `server_busy` it waits on whatever the client still sends. A body
 * `buffer_inbound_body` read first is the exception, since the request carries
 * it. One a consumer middleware already read through Hono (`c.req.text()` or
 * `c.req.json()`) comes back re-encoded from Hono's cache, so it is charged and
 * read as re-encoded, not as the raw bytes, unless `buffer_inbound_body` read
 * it first.
 *
 * @param req - the request, Hono's `c.req`, bound by `create_app_server` or `apply_route_specs`
 * @returns the parsed body, or why it was refused, a failed read of the body included (`invalid_json`)
 * @throws Error when the request is bound to no budget, from the call itself and not as a rejection
 */
export const read_json_body = (req: JsonBodyRequest): Promise<JsonBodyResult> => {
	const binding = get_binding(req.raw, 'read_json_body');
	const refuse = (refusal: JsonTextRefusal): JsonBodyResult => {
		// the bytes go with the refusal, but for a body the limit buffered, which
		// the request carries to its end
		if (!binding.body_bytes) binding.body_charge?.release();
		return { ok: false, refusal };
	};
	binding.body ??= read_bound_body(req, binding).then(
		(bytes) => {
			if (!bytes) return refuse('server_busy');
			const text = body_decoder.decode(bytes);
			const tokens = count_json_tokens(text);
			if (tokens === null) return refuse('invalid_json');
			if (!hold_body(binding, inbound_charge(0, tokens))) return refuse('server_busy');
			try {
				return { ok: true, value: parse_json_text(text) };
			} catch {
				return refuse('invalid_json');
			}
		},
		() => refuse('invalid_json')
	);
	return binding.body;
};
