/**
 * The byte stream the runtime suites pass to `write_file_stream`. Not a test
 * file (no `.test.ts`), so vitest does not collect it.
 *
 * @module
 */

/** A `ReadableStream` that emits the given chunks in order, then closes. */
export const stream_of = (chunks: Array<Uint8Array>): ReadableStream<Uint8Array> =>
	new ReadableStream({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(chunk);
			controller.close();
		}
	});
