/**
 * The in-flight budgets on inbound JSON: per socket and per process.
 *
 * The body cap bounds one message's text, not what the server holds while
 * messages run: a WebSocket may hold `MAX_INBOUND_DISPATCHES_PER_CONNECTION`
 * requests at once, and every socket and HTTP request shares one heap. So each
 * HTTP request's JSON and each WebSocket request is charged `inbound_charge` —
 * its text bytes plus `JSON_TOKEN_HEAP_BYTES` per token (`count_json_tokens`,
 * `http/json_text.ts`), an estimate of the parsed tree — and shed when a
 * budget can't hold it. A socket's notifications and replies are not charged.
 *
 * - `inbound_bytes_budget_per_connection` holds a WebSocket's requests: a
 *   counter each socket keeps, charged when a request is admitted and credited
 *   when its dispatch ends.
 * - `INBOUND_BYTES_BUDGET_PER_PROCESS` holds those same requests and HTTP's:
 *   one `InboundBytesBudget` per server (`AppServerContext.inbound_budget`),
 *   shared by the WebSocket endpoints, `POST` and `GET /rpc`, and the REST
 *   JSON bodies. An HTTP body's bytes are charged as they arrive
 *   (`read_json_body`, `buffer_inbound_body`) and its tokens once it is read.
 *
 * It never waits: a refused charge is shed at once — `queue_overflow` on a
 * WebSocket frame, 503 over HTTP (the JSON-RPC `service_unavailable` with
 * `INBOUND_BUDGET_EXHAUSTED_MESSAGE` on `/rpc`, the flat
 * `{"error": "service_unavailable"}` on a REST body).
 *
 * The constants are fixed, not tunable, and are wire contract: the Rust
 * spine's `fuz_http` exports each under the same name and value, so both twins
 * shed at the same load.
 *
 * @module
 */

/**
 * The most tokens one JSON message may hold (`count_json_tokens`,
 * `http/json_text.ts`): a message past it is refused before it is parsed,
 * with the answer an unparseable one gets.
 */
export const MAX_JSON_TOKENS = 16_384;

/**
 * The heap a parsed message is charged per token, in bytes — an estimate of
 * one parsed node and its share of the object or array holding it.
 */
export const JSON_TOKEN_HEAP_BYTES = 256;

/**
 * The least a WebSocket's in-flight budget can be, in bytes: 16 MiB. The
 * budget applied is `inbound_bytes_budget_per_connection`, which grows with
 * the endpoint's message cap.
 */
export const INBOUND_BYTES_BUDGET_PER_CONNECTION_MIN = 16 * 1024 * 1024;

/**
 * The charge one server process may hold in flight across every socket and
 * HTTP request, in bytes: 128 MiB.
 */
export const INBOUND_BYTES_BUDGET_PER_PROCESS = 128 * 1024 * 1024;

/**
 * What a message of `text_bytes` UTF-8 bytes holding `tokens` tokens is
 * charged: its text plus `JSON_TOKEN_HEAP_BYTES` per token.
 *
 * @param tokens - its token count (`count_json_tokens`)
 */
export const inbound_charge = (text_bytes: number, tokens: number): number =>
	text_bytes + tokens * JSON_TOKEN_HEAP_BYTES;

/**
 * The most one message of at most `max_message_bytes` can be charged: every
 * token takes a byte, so it holds at most `max_message_bytes` of them, and at
 * most `MAX_JSON_TOKENS`.
 */
export const inbound_charge_max = (max_message_bytes: number): number =>
	inbound_charge(max_message_bytes, Math.min(max_message_bytes, MAX_JSON_TOKENS));

/**
 * The in-flight budget of one WebSocket whose messages are capped at
 * `max_message_bytes`: `INBOUND_BYTES_BUDGET_PER_CONNECTION_MIN`, or the worst
 * charge of one message at the cap where that is more, so a message the cap
 * admits always fits a socket with nothing else in flight. Derived, not
 * tunable.
 */
export const inbound_bytes_budget_per_connection = (max_message_bytes: number): number =>
	Math.max(INBOUND_BYTES_BUDGET_PER_CONNECTION_MIN, inbound_charge_max(max_message_bytes));

/**
 * Throw unless one message at `max_message_bytes` can fit the process's budget
 * — under a cap whose worst charge passes `INBOUND_BYTES_BUDGET_PER_PROCESS`,
 * such a message would be refused even on an idle server. The Rust spine's
 * assembly panics on the same caps.
 *
 * @param label - names the cap in the error
 * @throws Error when the cap's worst charge passes the process's budget
 */
export const assert_inbound_cap_fits_process_budget = (
	max_message_bytes: number,
	label: string
): void => {
	const worst = inbound_charge_max(max_message_bytes);
	if (worst > INBOUND_BYTES_BUDGET_PER_PROCESS) {
		throw new Error(
			`${label}: ${max_message_bytes} — one message at the cap can be charged ${worst} bytes, ` +
				`past the process's in-flight budget of ${INBOUND_BYTES_BUDGET_PER_PROCESS}, so it would ` +
				'be refused even on an idle server; lower the cap'
		);
	}
};

/** A charge held against an `InboundBytesBudget`. */
export interface InboundBytesCharge {
	/**
	 * Charge `more` bytes on top, given back with the rest.
	 *
	 * @returns `false` when the budget can't hold them now, or the charge was released, with nothing changed
	 */
	try_grow: (more: number) => boolean;
	/** Give the charge back. Idempotent: only the first call credits. */
	release: () => void;
}

/**
 * The process's in-flight budget, `INBOUND_BYTES_BUDGET_PER_PROCESS` bytes of
 * `inbound_charge` — one per server, built by `create_app_server` and passed
 * to every transport it mounts. Never waits: a charge it can't hold now is
 * refused.
 */
export class InboundBytesBudget {
	#available = INBOUND_BYTES_BUDGET_PER_PROCESS;

	/** The bytes not charged now. */
	get available(): number {
		return this.#available;
	}

	/**
	 * Charge `charge` bytes.
	 *
	 * @returns the held charge, or `null` when the budget can't hold it now
	 */
	try_charge(charge: number): InboundBytesCharge | null {
		if (!(charge >= 0) || charge > this.#available) return null;
		this.#available -= charge;
		let held = charge;
		let released = false;
		return {
			try_grow: (more) => {
				if (released || !(more >= 0) || more > this.#available) return false;
				this.#available -= more;
				held += more;
				return true;
			},
			release: () => {
				if (released) return;
				released = true;
				this.#available += held;
			}
		};
	}
}
