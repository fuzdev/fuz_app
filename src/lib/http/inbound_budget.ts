/**
 * The in-flight budgets on inbound JSON: per socket and per process.
 *
 * The body cap bounds one message's text, not what the server holds while
 * messages run: a WebSocket may hold `MAX_INBOUND_DISPATCHES_PER_CONNECTION`
 * requests at once, and every socket and HTTP request shares one heap. So each
 * message admitted is charged `inbound_charge` — its text bytes plus
 * `JSON_TOKEN_HEAP_BYTES` per token (`count_json_tokens`,
 * `http/json_text.ts`), an estimate of the parsed tree — against two budgets,
 * and shed past either:
 *
 * - `inbound_bytes_budget_per_connection`, a counter each socket keeps,
 *   charged when a request is admitted and credited when it finishes, is
 *   cancelled, or the socket ends;
 * - `INBOUND_BYTES_BUDGET_PER_PROCESS`, one `InboundBytesBudget` per server
 *   (`create_app_server` builds it, `AppServerContext.inbound_budget`), shared
 *   by the WebSocket endpoints, `POST` and `GET /rpc`, and the REST JSON bodies.
 *
 * It never waits: a refused charge is shed at once — `queue_overflow` on a
 * WebSocket frame, 503 over HTTP (the JSON-RPC `service_unavailable` with
 * `INBOUND_BUDGET_EXHAUSTED_MESSAGE` on `/rpc`, the flat
 * `{"error": "service_unavailable"}` on a REST body).
 *
 * The constants are fixed, not tunable, and are wire contract: the Rust
 * spine's `fuz_http::inbound_budget` holds the same values, so both twins shed
 * at the same load.
 *
 * @module
 */

/**
 * The most tokens one JSON message may hold (`count_json_tokens`,
 * `http/json_text.ts`): a message past it is refused before it is parsed,
 * with the answer an unparseable one gets. Fixed, not tunable; the Rust
 * spine's `fuz_http::MAX_JSON_TOKENS`.
 */
export const MAX_JSON_TOKENS = 16_384;

/**
 * The heap a parsed message is charged per token, in bytes — an estimate of
 * one parsed node and its share of the object or array holding it. The Rust
 * spine's `fuz_http::JSON_TOKEN_HEAP_BYTES`.
 */
export const JSON_TOKEN_HEAP_BYTES = 256;

/**
 * The floor of the charge one WebSocket may hold in flight, in bytes: 16 MiB.
 * The applied budget is `inbound_bytes_budget_per_connection` of the
 * endpoint's message cap — this, or one message's worst charge where that is
 * more. The Rust spine's `fuz_http::INBOUND_BYTES_BUDGET_PER_CONNECTION_MIN`.
 */
export const INBOUND_BYTES_BUDGET_PER_CONNECTION_MIN = 16 * 1024 * 1024;

/**
 * The charge one server process may hold in flight across every socket and
 * HTTP request, in bytes: 128 MiB. The Rust spine's
 * `fuz_http::INBOUND_BYTES_BUDGET_PER_PROCESS`.
 */
export const INBOUND_BYTES_BUDGET_PER_PROCESS = 128 * 1024 * 1024;

/**
 * What a message of `text_bytes` UTF-8 bytes holding `tokens` tokens is
 * charged: its text plus `JSON_TOKEN_HEAP_BYTES` per token.
 *
 * @param text_bytes - the message's size in UTF-8 bytes
 * @param tokens - its token count (`count_json_tokens`)
 * @returns the charge, in bytes
 */
export const inbound_charge = (text_bytes: number, tokens: number): number =>
	text_bytes + tokens * JSON_TOKEN_HEAP_BYTES;

/**
 * The most one message of at most `max_message_bytes` can be charged: every
 * token takes a byte, so it holds at most `max_message_bytes` of them, and at
 * most `MAX_JSON_TOKENS`.
 *
 * @param max_message_bytes - the message cap, in bytes
 * @returns the worst charge of one message at the cap
 */
export const inbound_charge_max = (max_message_bytes: number): number =>
	inbound_charge(max_message_bytes, Math.min(max_message_bytes, MAX_JSON_TOKENS));

/**
 * The in-flight budget of one WebSocket whose messages are capped at
 * `max_message_bytes`: `INBOUND_BYTES_BUDGET_PER_CONNECTION_MIN`, or the worst
 * charge of one message at the cap where that is more, so a message the cap
 * admits always fits a socket with nothing else in flight. Derived, not
 * tunable.
 *
 * @param max_message_bytes - the endpoint's message cap, in bytes
 * @returns the socket's budget, in bytes
 */
export const inbound_bytes_budget_per_connection = (max_message_bytes: number): number =>
	Math.max(INBOUND_BYTES_BUDGET_PER_CONNECTION_MIN, inbound_charge_max(max_message_bytes));

/**
 * Throw unless one message at `max_message_bytes` can fit the process's budget
 * — a cap whose worst charge passes `INBOUND_BYTES_BUDGET_PER_PROCESS` would
 * refuse such a message even on an idle server, every time. Assembly calls it
 * for every configured cap (a WebSocket endpoint's message cap, the HTTP body
 * cap), as the Rust spine panics at assembly.
 *
 * @param max_message_bytes - the cap, in bytes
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
	 * @param charge - the bytes to charge (`inbound_charge`)
	 * @returns the held charge, or `null` when the budget can't hold it now
	 */
	try_charge(charge: number): InboundBytesCharge | null {
		if (!(charge >= 0) || charge > this.#available) return null;
		this.#available -= charge;
		let held = true;
		return {
			release: () => {
				if (!held) return;
				held = false;
				this.#available += charge;
			}
		};
	}
}
