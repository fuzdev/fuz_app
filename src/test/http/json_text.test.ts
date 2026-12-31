/**
 * Tests for json_text - JSON text read as the Rust spine's `serde_json` reads it.
 *
 * The boundaries are `serde_json`'s with `float_roundtrip`, measured.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';

import {
	admit_request_json_text,
	bind_inbound_json_budget,
	count_json_tokens,
	json_text_charge,
	JSON_DEPTH_LIMIT,
	parse_json_text,
	read_json_body,
	type JsonBodyRequest,
	type JsonBodyResult
} from '#lib/http/json_text.ts';
import {
	INBOUND_BYTES_BUDGET_PER_PROCESS,
	InboundBytesBudget,
	JSON_TOKEN_HEAP_BYTES,
	MAX_JSON_TOKENS
} from '#lib/http/inbound_budget.ts';

// built from a char code so no tool or formatter decodes the escapes
const BS = String.fromCharCode(92);

const refuses = (text: string): void => {
	assert.throws(() => parse_json_text(text), SyntaxError, undefined, text.slice(0, 60));
};

const nested = (depth: number): string => '['.repeat(depth) + ']'.repeat(depth);

describe('parse_json_text', () => {
	test('parses what JSON.parse parses', () => {
		assert.deepStrictEqual(parse_json_text('{"a":[1,"b",null,true]}'), { a: [1, 'b', null, true] });
		assert.strictEqual(parse_json_text('"x"'), 'x');
	});

	test('refuses what JSON.parse refuses', () => {
		refuses('not-json');
		refuses('');
	});

	describe('surrogates', () => {
		test('a lone high surrogate escape is refused', () => {
			refuses(`"${BS}ud800"`);
			refuses(`{"a":["${BS}uDBFF"]}`);
		});

		test('a lone low surrogate escape is refused', () => {
			refuses(`"${BS}udc00"`);
		});

		test('a high surrogate escape followed by a literal character is refused', () => {
			refuses(`"${BS}ud83d😀"`);
		});

		test('a lone surrogate escape in a key is refused', () => {
			refuses(`{"${BS}ud800":1}`);
			refuses(`{"a":{"${BS}udfff":1}}`);
		});

		test('an escaped pair and literal astral characters pass', () => {
			assert.strictEqual(parse_json_text(`"${BS}ud83d${BS}ude00"`), '😀');
			assert.strictEqual(parse_json_text('"😀"'), '😀');
			assert.deepStrictEqual(parse_json_text(`{"${BS}ud83d${BS}ude00":"x"}`), { '😀': 'x' });
		});

		test('an escaped backslash before u is no escape', () => {
			assert.strictEqual(parse_json_text(`"${BS}${BS}ud800"`), `${BS}ud800`);
		});
	});

	describe('numbers', () => {
		test('a number out of f64 range is refused', () => {
			refuses('1e400');
			refuses('-1e400');
			refuses('{"a":[1e309]}');
			refuses('1.7976931348623159e308');
			refuses('9'.repeat(309));
			refuses(`${'9'.repeat(210)}e99`);
		});

		test('the largest finite and an underflow pass', () => {
			assert.strictEqual(parse_json_text('1.7976931348623157e308'), Number.MAX_VALUE);
			// rounds down to MAX_VALUE in JS and in serde_json with `float_roundtrip`
			assert.strictEqual(parse_json_text('1.797693134862315807e308'), Number.MAX_VALUE);
			assert.strictEqual(parse_json_text('1e-400'), 0);
			assert.strictEqual(parse_json_text('1e100'), 1e100);
		});

		test('a long exponent inside a string is no number', () => {
			assert.strictEqual(parse_json_text('"1e400"'), '1e400');
		});
	});

	describe('depth', () => {
		test('nesting one short of the limit passes', () => {
			assert.doesNotThrow(() => parse_json_text(nested(JSON_DEPTH_LIMIT - 1)));
			assert.doesNotThrow(() =>
				parse_json_text(
					'{"a":'.repeat(JSON_DEPTH_LIMIT - 1) + '1' + '}'.repeat(JSON_DEPTH_LIMIT - 1)
				)
			);
		});

		test('nesting at the limit is refused', () => {
			refuses(nested(JSON_DEPTH_LIMIT));
			refuses(nested(JSON_DEPTH_LIMIT + 50));
			refuses('{"a":'.repeat(JSON_DEPTH_LIMIT) + '1' + '}'.repeat(JSON_DEPTH_LIMIT));
		});

		test('many brackets side by side are no depth', () => {
			const wide = `[${Array.from({ length: 500 }, () => '[]').join(',')}]`;
			assert.strictEqual((parse_json_text(wide) as Array<unknown>).length, 500);
		});

		test('brackets inside strings are no depth', () => {
			const text = JSON.stringify({ a: '['.repeat(500) });
			assert.doesNotThrow(() => parse_json_text(text));
		});
	});

	// `JSON.parse` keeps the last of two keys; serde refuses as it reads
	test('a refused value under a duplicated key is refused', () => {
		refuses(`{"a":"${BS}ud800","a":1}`);
		refuses('{"a":1e400,"a":1}');
		refuses(`{"a":${nested(JSON_DEPTH_LIMIT - 1)},"a":1}`);
		refuses(`{"a":{"${BS}ud800":1},"a":2}`);
	});

	test('the scan is linear: long digit runs cost no more than their length', () => {
		// 199 digits sit under the `Number` check, 200 take it: both near 1 MiB
		for (const digits of [199, 200]) {
			const run = `[${Array.from({ length: 5000 }, () => '9'.repeat(digits)).join(',')}]`;
			const start = performance.now();
			parse_json_text(run);
			// a quadratic prefilter took hundreds of milliseconds on this; the
			// bound is loose so a loaded machine doesn't fail it
			assert.isBelow(performance.now() - start, 250, `${digits} digits`);
		}
	});

	test('an own __proto__ key is read, not its prototype', () => {
		const value = parse_json_text('{"__proto__":{"x":1}}');
		assert.ok(Object.hasOwn(value as object, '__proto__'));
		refuses(`{"__proto__":{"x":"${BS}ud800"}}`);
		refuses('{"__proto__":{"x":1e400}}');
	});
});

describe('count_json_tokens', () => {
	const array = (n: number): string => `[${Array(n).fill('0').join(',')}]`;

	test('counts each kind of token', () => {
		assert.strictEqual(count_json_tokens(''), 0);
		assert.strictEqual(count_json_tokens('  \n'), 0);
		assert.strictEqual(count_json_tokens('{}'), 1);
		assert.strictEqual(count_json_tokens('[]'), 1);
		assert.strictEqual(count_json_tokens('[[],{},[{}]]'), 5);
		assert.strictEqual(count_json_tokens('{"a":1,"b":[true,false,null]}'), 8);
		assert.strictEqual(count_json_tokens('""'), 1);
		assert.strictEqual(count_json_tokens('-'), 1);
	});

	test('a number with a fraction, a sign, and an exponent is one token', () => {
		assert.strictEqual(count_json_tokens('[-1.5e+10,0,2E-3,7]'), 5);
		assert.strictEqual(count_json_tokens('1e400'), 1);
	});

	test('structure inside a string is not counted', () => {
		assert.strictEqual(count_json_tokens('["{[1,true]}"]'), 2);
		assert.strictEqual(count_json_tokens('{"[{":"}]"}'), 3);
	});

	test('an escaped quote stays in its string, an escaped backslash does not', () => {
		assert.strictEqual(count_json_tokens(`["a${BS}"b,1,2"]`), 2);
		assert.strictEqual(count_json_tokens(`["a${BS}${BS}",1,2]`), 4);
		assert.strictEqual(count_json_tokens(`["${BS}${BS}${BS}"",1]`), 3);
		assert.strictEqual(count_json_tokens(`["${BS}u0022",1]`), 3);
	});

	test('invalid text terminates, counted as far as it goes', () => {
		// an unclosed string runs to the end
		assert.strictEqual(count_json_tokens('["abc'), 2);
		assert.strictEqual(count_json_tokens('["'), 2);
		assert.strictEqual(count_json_tokens('"'.repeat(1)), 1);
		// a trailing backslash steps past the end without reading it
		assert.strictEqual(count_json_tokens(`["${BS}`), 2);
		assert.strictEqual(count_json_tokens(`"${BS}`), 1);
		// stray and non-ASCII characters are skipped
		assert.strictEqual(count_json_tokens('xyz ] } : , �'), 0);
		assert.strictEqual(count_json_tokens('ÿ[Ã(]'), 1);
		assert.strictEqual(count_json_tokens('truex nul'), 2);
		// an unclosed string past the cap's length is one token
		assert.strictEqual(count_json_tokens('"' + '['.repeat(2 * MAX_JSON_TOKENS)), 1);
	});

	test('refuses past the cap', () => {
		// the array is one token
		assert.strictEqual(count_json_tokens(array(MAX_JSON_TOKENS - 1)), MAX_JSON_TOKENS);
		assert.strictEqual(count_json_tokens(array(MAX_JSON_TOKENS)), null);
		const objects = (n: number): string => `[${Array(n).fill('{"":0}').join(',')}]`;
		// the array, then three tokens each
		assert.strictEqual(count_json_tokens(objects(5461)), 16_384);
		assert.strictEqual(count_json_tokens(objects(5462)), null);
		assert.strictEqual(count_json_tokens('['.repeat(MAX_JSON_TOKENS)), MAX_JSON_TOKENS);
		assert.strictEqual(count_json_tokens('['.repeat(MAX_JSON_TOKENS + 1)), null);
		// past the cap inside a string is one token
		assert.strictEqual(count_json_tokens(`"${'['.repeat(2 * MAX_JSON_TOKENS)}"`), 1);
	});
});

describe('json_text_charge', () => {
	test('is the UTF-8 bytes plus the per-token estimate', () => {
		assert.strictEqual(json_text_charge('[1,2]'), 5 + 3 * JSON_TOKEN_HEAP_BYTES);
		// é is 2 bytes, 😀 4, a lone surrogate the 3 of U+FFFD
		assert.strictEqual(json_text_charge('"é😀\uD800"'), 2 + 2 + 4 + 3 + JSON_TOKEN_HEAP_BYTES);
		assert.strictEqual(json_text_charge('  '), 2);
	});

	test('is null past the token cap', () => {
		assert.strictEqual(json_text_charge('['.repeat(MAX_JSON_TOKENS + 1)), null);
	});
});

describe('read_json_body', () => {
	const request = (
		text: string,
		budget: InboundBytesBudget = new InboundBytesBudget()
	): JsonBodyRequest & { reads: number; release: () => void } => {
		const raw = new Request('http://localhost/');
		const req = {
			raw,
			reads: 0,
			release: bind_inbound_json_budget(raw, budget),
			arrayBuffer: () => {
				req.reads++;
				return Promise.resolve(new TextEncoder().encode(text).buffer);
			}
		};
		return req;
	};

	test('parses once per request', async () => {
		const req = request('{"a":1}');
		assert.deepStrictEqual(await read_json_body(req), { ok: true, value: { a: 1 } });
		assert.deepStrictEqual(await read_json_body(req), { ok: true, value: { a: 1 } });
		assert.strictEqual(req.reads, 1);
	});

	test('a refused body is invalid_json', async () => {
		const invalid: JsonBodyResult = { ok: false, refusal: 'invalid_json' };
		assert.deepStrictEqual(await read_json_body(request('{"a":1e400}')), invalid);
		assert.deepStrictEqual(await read_json_body(request('nope')), invalid);
		assert.deepStrictEqual(
			await read_json_body(request(`{"x":[${Array(MAX_JSON_TOKENS).fill('0').join(',')}]}`)),
			invalid
		);
	});

	test('a body that fails to read is invalid_json', async () => {
		const raw = new Request('http://localhost/');
		bind_inbound_json_budget(raw, new InboundBytesBudget());
		const req: JsonBodyRequest = { raw, arrayBuffer: () => Promise.reject(new Error('aborted')) };
		assert.deepStrictEqual(await read_json_body(req), { ok: false, refusal: 'invalid_json' });
	});

	test('an unbound request throws', () => {
		const req: JsonBodyRequest = {
			raw: new Request('http://localhost/'),
			arrayBuffer: () => Promise.resolve(new ArrayBuffer(0))
		};
		assert.throws(() => read_json_body(req), /bound to no in-flight budget/);
	});

	test('its bytes are charged, then the scan, then its tokens, then the parse; the charge held until the release', async () => {
		const budget = new InboundBytesBudget();
		const hog = budget.try_charge(INBOUND_BYTES_BUDGET_PER_PROCESS);
		assert.ok(hog);
		const over_cap = `[${Array(MAX_JSON_TOKENS).fill('0').join(',')}]`;
		// with the budget spent, every body is busy, one past the token cap included
		for (const text of [over_cap, 'nope', '{"a":1}']) {
			assert.deepStrictEqual(await read_json_body(request(text, budget)), {
				ok: false,
				refusal: 'server_busy'
			});
		}
		hog.release();
		// with room for its bytes and not its tokens, one past the cap is invalid
		const most = budget.try_charge(INBOUND_BYTES_BUDGET_PER_PROCESS - over_cap.length);
		assert.ok(most);
		assert.deepStrictEqual(await read_json_body(request(over_cap, budget)), {
			ok: false,
			refusal: 'invalid_json'
		});
		assert.strictEqual(budget.available, over_cap.length, 'a refusal holds nothing');
		most.release();

		const req = request('{"a":1}', budget);
		assert.deepStrictEqual(await read_json_body(req), { ok: true, value: { a: 1 } });
		assert.strictEqual(
			budget.available,
			INBOUND_BYTES_BUDGET_PER_PROCESS - (7 + 3 * JSON_TOKEN_HEAP_BYTES)
		);
		req.release();
		assert.strictEqual(budget.available, INBOUND_BYTES_BUDGET_PER_PROCESS);
	});

	test('a body is charged its raw bytes, and decoded as Body.text() decodes', async () => {
		const budget = new InboundBytesBudget();
		const raw = new Request('http://localhost/');
		const release = bind_inbound_json_budget(raw, budget);
		// a BOM, then `{"a":"` + one invalid byte + `"}`: decoded to U+FFFD (3 bytes),
		// charged as the 1 byte sent
		const bytes = new Uint8Array([
			0xef,
			0xbb,
			0xbf,
			...new TextEncoder().encode('{"a":"'),
			0xff,
			...new TextEncoder().encode('"}')
		]);
		const req: JsonBodyRequest = { raw, arrayBuffer: () => Promise.resolve(bytes.buffer) };
		assert.deepStrictEqual(await read_json_body(req), { ok: true, value: { a: '\uFFFD' } });
		assert.strictEqual(
			budget.available,
			INBOUND_BYTES_BUDGET_PER_PROCESS - (bytes.byteLength + 3 * JSON_TOKEN_HEAP_BYTES)
		);
		release();
	});

	test('admit_request_json_text charges to the same binding', () => {
		const budget = new InboundBytesBudget();
		const raw = new Request('http://localhost/');
		const release = bind_inbound_json_budget(raw, budget);
		assert.deepStrictEqual(admit_request_json_text(raw, '{}'), { ok: true });
		assert.deepStrictEqual(admit_request_json_text(raw, '['.repeat(MAX_JSON_TOKENS + 1)), {
			ok: false,
			refusal: 'invalid_json'
		});
		assert.strictEqual(
			budget.available,
			INBOUND_BYTES_BUDGET_PER_PROCESS - (2 + JSON_TOKEN_HEAP_BYTES)
		);
		release();
		assert.strictEqual(budget.available, INBOUND_BYTES_BUDGET_PER_PROCESS);
		// a charge taken after the release is credited at once
		assert.deepStrictEqual(admit_request_json_text(raw, '{}'), { ok: true });
		assert.strictEqual(budget.available, INBOUND_BYTES_BUDGET_PER_PROCESS);
	});
});
