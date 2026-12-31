/**
 * Tests for a request body charged to the in-flight budget as it arrives:
 * `read_json_body` over a request's stream, and `buffer_inbound_body`.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';

import {
	bind_inbound_json_budget,
	buffer_inbound_body,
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

const BUSY: JsonBodyResult = { ok: false, refusal: 'server_busy' };
const INVALID: JsonBodyResult = { ok: false, refusal: 'invalid_json' };
const READ: JsonBodyResult = { ok: true, value: { a: 1 } };

const PAST_TOKEN_CAP = `[${Array(MAX_JSON_TOKENS).fill('0').join(',')}]`;

/** What `{"a":1}` is charged once read: its text and its three tokens. */
const SMALL = '{"a":1}';
const SMALL_CHARGE = SMALL.length + 3 * JSON_TOKEN_HEAP_BYTES;

const charged = (budget: InboundBytesBudget): number =>
	INBOUND_BYTES_BUDGET_PER_PROCESS - budget.available;

/** A budget with `free` bytes left. */
const budget_with = (free: number): InboundBytesBudget => {
	const budget = new InboundBytesBudget();
	assert.ok(budget.try_charge(INBOUND_BYTES_BUDGET_PER_PROCESS - free));
	return budget;
};

/** Let what the last chunk woke run. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve));

interface TestRequest extends JsonBodyRequest {
	/** The chunks the reader took. */
	pulls: () => number;
	release: () => void;
}

/** A request whose body gives `chunks` one at a time, then ends, or stalls. */
const request = (
	budget: InboundBytesBudget | null,
	chunks: Array<string>,
	{ headers, stalls = false }: { headers?: Record<string, string>; stalls?: boolean } = {}
): TestRequest => {
	let pulls = 0;
	const body = new ReadableStream<Uint8Array>(
		{
			pull: (controller) => {
				const chunk = chunks[pulls];
				if (chunk !== undefined) {
					pulls++;
					controller.enqueue(new TextEncoder().encode(chunk));
				} else if (!stalls) controller.close();
			}
		},
		{ highWaterMark: 0 }
	);
	const raw = new Request('http://localhost/', {
		method: 'POST',
		headers,
		body,
		duplex: 'half'
	} as RequestInit);
	return {
		raw,
		arrayBuffer: () => raw.arrayBuffer(),
		pulls: () => pulls,
		release: budget ? bind_inbound_json_budget(raw, budget) : () => {}
	};
};

const declare = (length: number): { headers: Record<string, string> } => ({
	headers: { 'content-length': String(length) }
});

describe('read_json_body', () => {
	test('charges each chunk as it arrives, the tokens on top once read, until the release', async () => {
		const budget = new InboundBytesBudget();
		const seen: Array<number> = [];
		const try_charge = budget.try_charge.bind(budget);
		budget.try_charge = (bytes) => {
			const held = try_charge(bytes);
			seen.push(charged(budget));
			return (
				held && {
					release: held.release,
					try_grow: (more) => {
						const grown = held.try_grow(more);
						seen.push(charged(budget));
						return grown;
					}
				}
			);
		};
		const req = request(budget, ['{"a', '":', '1}']);
		assert.deepStrictEqual(await read_json_body(req), READ);
		assert.deepStrictEqual(seen, [3, 5, SMALL.length, SMALL_CHARGE]);
		req.release();
		assert.strictEqual(charged(budget), 0);
	});

	test('a body that never comes holds nothing, whatever it declares', async () => {
		const budget = new InboundBytesBudget();
		const stalled = [declare(1024 * 1024), {}].flatMap((options) =>
			Array.from({ length: 200 }, () => request(budget, [], { ...options, stalls: true }))
		);
		for (const req of stalled) void read_json_body(req);
		await settle();
		assert.strictEqual(charged(budget), 0);
		assert.deepStrictEqual(await read_json_body(request(budget, [SMALL])), READ);
	});

	test('a body that stalls holds what it sent, until the release', async () => {
		const budget = new InboundBytesBudget();
		const req = request(budget, ['x'.repeat(300)], { ...declare(1000), stalls: true });
		void read_json_body(req);
		await settle();
		assert.strictEqual(charged(budget), 300);
		req.release();
		assert.strictEqual(charged(budget), 0);
	});

	test('a declared length the budget cannot hold is busy with the body unread', async () => {
		const budget = budget_with(SMALL.length - 1);
		const req = request(budget, [SMALL], declare(SMALL.length));
		assert.deepStrictEqual(await read_json_body(req), BUSY);
		assert.deepStrictEqual(await read_json_body(req), BUSY);
		assert.strictEqual(req.pulls(), 0);
		assert.strictEqual(budget.available, SMALL.length - 1);
	});

	test('is busy at the chunk the budget cannot hold, the rest unread and nothing held', async () => {
		const budget = budget_with(10);
		const req = request(budget, ['123456', '789abc', 'def']);
		assert.deepStrictEqual(await read_json_body(req), BUSY);
		assert.strictEqual(req.pulls(), 2);
		assert.strictEqual(budget.available, 10);
	});

	test('a body needs its own size free, one that just fits included', async () => {
		for (const options of [declare(SMALL.length), {}]) {
			const over = request(budget_with(SMALL_CHARGE - 1), [SMALL], options);
			assert.deepStrictEqual(await read_json_body(over), BUSY);
			const fits = request(budget_with(SMALL_CHARGE), [SMALL], options);
			assert.deepStrictEqual(await read_json_body(fits), READ);
		}
	});

	test('a body past the token cap is busy with no room for its bytes, invalid with it', async () => {
		const spent = request(budget_with(0), [PAST_TOKEN_CAP]);
		assert.deepStrictEqual(await read_json_body(spent), BUSY);
		const held = request(budget_with(PAST_TOKEN_CAP.length), [PAST_TOKEN_CAP]);
		assert.deepStrictEqual(await read_json_body(held), INVALID);
	});

	test('an empty body charges nothing, so it is invalid with the budget spent', async () => {
		assert.deepStrictEqual(await read_json_body(request(budget_with(0), [])), INVALID);
	});

	test('what arrives is charged, whatever is declared', async () => {
		for (const length of ['0', '5000', '7, 7']) {
			const budget = new InboundBytesBudget();
			const req = request(budget, [SMALL], { headers: { 'content-length': length } });
			assert.deepStrictEqual(await read_json_body(req), READ);
			assert.strictEqual(charged(budget), SMALL_CHARGE);
		}
	});

	test('a body that breaks off is invalid, what it sent given back', async () => {
		const budget = new InboundBytesBudget();
		let sent = false;
		const raw = new Request('http://localhost/', {
			method: 'POST',
			body: new ReadableStream<Uint8Array>({
				pull: (controller) => {
					if (sent) throw new Error('aborted');
					sent = true;
					controller.enqueue(new Uint8Array(300));
				}
			}),
			duplex: 'half'
		} as RequestInit);
		bind_inbound_json_budget(raw, budget);
		const req: JsonBodyRequest = { raw, arrayBuffer: () => raw.arrayBuffer() };
		assert.deepStrictEqual(await read_json_body(req), INVALID);
		assert.strictEqual(charged(budget), 0);
	});

	test('a request released during the read ends it at the next chunk, with nothing held', async () => {
		const budget = new InboundBytesBudget();
		const req = request(budget, ['{"a', '":1}', ' ', ' ']);
		const read = read_json_body(req);
		req.release();
		assert.deepStrictEqual(await read, BUSY);
		assert.strictEqual(charged(budget), 0);
		// the chunk in flight at the release, and the one that ended the read
		assert.isAtMost(req.pulls(), 2);
	});

	test('a body the limit buffered keeps its charge through a refusal', async () => {
		const budget = new InboundBytesBudget();
		const req = request(budget, [PAST_TOKEN_CAP]);
		assert.ok(req.raw.body);
		const buffered = await buffer_inbound_body(req.raw, req.raw.body, PAST_TOKEN_CAP.length);
		assert.ok(buffered);
		req.raw = buffered.request;
		assert.deepStrictEqual(await read_json_body(req), INVALID);
		// the request still carries the bytes, so they stay charged until its release
		assert.strictEqual(charged(budget), PAST_TOKEN_CAP.length);
		req.release();
		assert.strictEqual(charged(budget), 0);
	});

	test('a body read to its end is held in a buffer of its own size', async () => {
		const budget = new InboundBytesBudget();
		const chunks = Array.from({ length: 5 }, () => ' '.repeat(100));
		const req = request(budget, ['[', ...chunks, ']']);
		assert.ok(req.raw.body);
		const buffered = await buffer_inbound_body(req.raw, req.raw.body, 10_000);
		assert.ok(buffered);
		assert.ok(buffered.request.body);
		const { value: kept } = await buffered.request.body.getReader().read();
		assert.ok(kept);
		assert.strictEqual(kept.length, 502);
		// not the doubled buffer the read grew
		assert.strictEqual(kept.buffer.byteLength, 502);
	});

	test('a body read already is taken from the request, and charged', async () => {
		const budget = new InboundBytesBudget();
		const req = request(budget, [SMALL]);
		const text = await req.raw.text();
		req.arrayBuffer = () => Promise.resolve(new TextEncoder().encode(text).buffer);
		assert.deepStrictEqual(await read_json_body(req), READ);
		assert.strictEqual(charged(budget), SMALL_CHARGE);
	});
});

describe('buffer_inbound_body', () => {
	const buffer = (req: TestRequest, max_size: number): ReturnType<typeof buffer_inbound_body> => {
		assert.ok(req.raw.body);
		return buffer_inbound_body(req.raw, req.raw.body, max_size);
	};

	test('charges the body as it arrives, and the read of its replacement only the tokens', async () => {
		const budget = new InboundBytesBudget();
		const req = request(budget, ['{"a', '":1}']);
		const buffered = await buffer(req, 100);
		assert.ok(buffered);
		assert.strictEqual(charged(budget), SMALL.length);
		req.raw = buffered.request;
		assert.deepStrictEqual(await read_json_body(req), READ);
		assert.strictEqual(charged(budget), SMALL_CHARGE);
		// the first request's release covers the one that replaced it
		req.release();
		assert.strictEqual(charged(budget), 0);
	});

	test('a body that stalls holds what it sent', async () => {
		const budget = new InboundBytesBudget();
		void buffer(request(budget, [], { stalls: true }), 100);
		void buffer(request(budget, ['x'.repeat(60)], { stalls: true }), 100);
		await settle();
		assert.strictEqual(charged(budget), 60);
	});

	test('refused, the replacement is busy for JSON and whole for any other reader', async () => {
		const budget = budget_with(10);
		const req = request(budget, ['123456', '789abc', 'def']);
		const buffered = await buffer(req, 100);
		assert.ok(buffered);
		assert.strictEqual(req.pulls(), 2, 'the rest is unread');
		assert.strictEqual(budget.available, 4, 'what was kept is held until the release');
		req.raw = buffered.request;
		assert.deepStrictEqual(await read_json_body(req), BUSY);
		assert.strictEqual(await buffered.request.text(), '123456789abcdef');
		assert.isFalse(buffered.past_max_size());
		req.release();
		assert.strictEqual(budget.available, 10);
	});

	test('refused, a read of the replacement fails past the size and says so', async () => {
		const buffered = await buffer(request(budget_with(0), ['x'.repeat(60), 'x'.repeat(41)]), 100);
		assert.ok(buffered);
		assert.isFalse(buffered.past_max_size());
		const error = await buffered.request.text().then(
			() => null,
			(e: unknown) => e
		);
		assert.ok(error);
		assert.isTrue(buffered.past_max_size());
	});

	test('is null past the size, the rest unread', async () => {
		for (const budget of [new InboundBytesBudget(), null]) {
			const req = request(budget, ['x'.repeat(100), 'x', 'x']);
			assert.isNull(await buffer(req, 100));
			assert.strictEqual(req.pulls(), 2);
		}
	});

	test('a second one charges nothing more, and finds the first refused', async () => {
		const budget = new InboundBytesBudget();
		const req = request(budget, [SMALL]);
		for (const max_size of [100, 50]) {
			const buffered = await buffer(req, max_size);
			assert.ok(buffered);
			req.raw = buffered.request;
			assert.strictEqual(charged(budget), SMALL.length);
		}
		assert.isNull(await buffer(req, SMALL.length - 1), 'its own size still holds');

		const short = budget_with(20);
		const refused = request(short, ['123456', '789abcdefghijkl']);
		for (const max_size of [100, 50]) {
			const buffered = await buffer(refused, max_size);
			assert.ok(buffered);
			refused.raw = buffered.request;
			assert.strictEqual(short.available, 14);
		}
		assert.deepStrictEqual(await read_json_body(refused), BUSY);
		assert.strictEqual(await refused.raw.text(), '123456789abcdefghijkl');
	});
});
