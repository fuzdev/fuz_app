import '../assert_dev_env.ts';

/**
 * The test authorizers' gate: a key `gate:<name>:<rest>` parks the authorizer that reads it
 * until a test releases `<name>`. A case can then land an eviction, a leave, a move, or a
 * close while a join, watch, or hold is in flight, between the registry's reserve and its
 * admit. A fenced `_testing_presence_evict` parks on it too, holding a set's publish fence,
 * so a case can publish while a removal is in flight.
 *
 * A reference spine builds one gate and hands it to both test authorizers
 * (`create_test_room_authorize`, `create_test_presence_authorize`), to the presence
 * backdoors, and to `_testing_gate`, through which a test waits and releases.
 *
 * Twin of the Rust `fuz_testing::TestingGate`, with one difference in what a case sees. A
 * Rust request parked when its socket closes stops counting, and a TS one stays parked until
 * released, so a case reads no release count after a close.
 *
 * @module
 */

import { jsonrpc_errors } from '../../http/jsonrpc_errors.ts';

/** The key prefix that parks a test authorizer. */
export const TESTING_GATE_PREFIX = 'gate:';

/**
 * How long `TestingGate.wait` waits for a request to park before it refuses. Twin of
 * `TESTING_GATE_WAIT_TIMEOUT` in the Rust `fuz_testing`.
 */
export const TESTING_GATE_WAIT_TIMEOUT_MS = 10_000;

/**
 * The reason of the `timeout` that `TestingGate.wait` refuses with. Twin of the constant of
 * the same name in the Rust `fuz_testing`.
 */
export const ERROR_TESTING_GATE_WAIT_TIMEOUT = 'testing_gate_wait_timeout';

/**
 * Split a gated key, `gate:<name>:<rest>`, into its gate's name and the rest, which the
 * authorizer's other rules decide.
 *
 * @param key - a room id or presence set id
 * @returns `null` for a key that isn't gated, such as one with an empty name or no second `:`
 */
export const split_testing_gate_key = (
	key: string
): { readonly name: string; readonly rest: string } | null => {
	if (!key.startsWith(TESTING_GATE_PREFIX)) return null;
	const tail = key.slice(TESTING_GATE_PREFIX.length);
	const colon = tail.indexOf(':');
	if (colon <= 0) return null;
	return { name: tail.slice(0, colon), rest: tail.slice(colon + 1) };
};

/** One gate's parked requests and the `wait`s watching for one. */
interface GateEntry {
	parked: Array<() => void>;
	waiters: Array<() => void>;
}

/** Named gates that requests park on, and that a test waits on and releases through `_testing_gate`. */
export class TestingGate {
	readonly #gates: Map<string, GateEntry> = new Map();

	#entry(name: string): GateEntry {
		let entry = this.#gates.get(name);
		if (!entry) {
			entry = { parked: [], waiters: [] };
			this.#gates.set(name, entry);
		}
		return entry;
	}

	#prune(name: string): void {
		const entry = this.#gates.get(name);
		if (entry && entry.parked.length === 0 && entry.waiters.length === 0) {
			this.#gates.delete(name);
		}
	}

	/** Park until `name` is released. */
	park(name: string): Promise<void> {
		const entry = this.#entry(name);
		const parked = new Promise<void>((resolve) => entry.parked.push(resolve));
		const waiters = entry.waiters;
		entry.waiters = [];
		for (const wake of waiters) wake();
		return parked;
	}

	/** How many requests are parked on `name` now. */
	parked(name: string): number {
		return this.#gates.get(name)?.parked.length ?? 0;
	}

	/**
	 * Resolve once at least one request is parked on `name`.
	 *
	 * @returns how many are parked then
	 * @throws ThrownJsonrpcError `timeout` with `ERROR_TESTING_GATE_WAIT_TIMEOUT`
	 *   when none parks within `TESTING_GATE_WAIT_TIMEOUT_MS`
	 */
	async wait(name: string): Promise<number> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timed_out = new Promise<boolean>((resolve) => {
			timer = setTimeout(() => resolve(false), TESTING_GATE_WAIT_TIMEOUT_MS);
		});
		try {
			for (;;) {
				const parked = this.parked(name);
				if (parked > 0) return parked;
				let wake: () => void = () => undefined;
				const woken = new Promise<boolean>((resolve) => {
					wake = () => resolve(true);
					this.#entry(name).waiters.push(wake);
				});
				// woken by a park; loop, since that request may be released already
				if (await Promise.race([woken, timed_out])) continue;
				const entry = this.#gates.get(name);
				if (entry) entry.waiters = entry.waiters.filter((w) => w !== wake);
				this.#prune(name);
				throw jsonrpc_errors.timeout(`nothing parked on gate ${name}`, {
					reason: ERROR_TESTING_GATE_WAIT_TIMEOUT
				});
			}
		} finally {
			clearTimeout(timer);
		}
	}

	/**
	 * Release every request parked on `name` now. One parking later waits for the next release.
	 *
	 * @returns how many it released, `0` when none was parked
	 */
	release(name: string): number {
		const entry = this.#gates.get(name);
		if (!entry) return 0;
		const parked = entry.parked;
		entry.parked = [];
		this.#prune(name);
		for (const resolve of parked) resolve();
		return parked.length;
	}

	/** Release every gate, as a reset does, so no request stays parked past its test. */
	release_all(): void {
		for (const name of [...this.#gates.keys()]) this.release(name);
	}
}
