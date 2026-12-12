import '../assert_dev_env.ts';

/**
 * The test authorizers' **gate**: a key `gate:<name>:<rest>` parks the
 * authorizer that reads it until a test releases `<name>`, so a cross case
 * can land an eviction, a leave, a move, or a close while a join, watch, or
 * hold is in flight — between the registry's reserve and its admit — on both
 * spines. The twin of the Rust `fuz_testing::TestingGate`.
 *
 * The reference spines build one gate per registry and hand it to both the
 * registry's test authorizer (`create_test_room_authorize`,
 * `create_test_presence_authorize`) and its backdoor (`_testing_room_gate`,
 * `_testing_presence_gate`, `{gate, op}`): `wait` answers `{parked}` once at
 * least one request is parked on the gate, refusing past
 * `TESTING_GATE_WAIT_TIMEOUT_MS` (`timeout`, reason
 * `ERROR_TESTING_GATE_WAIT_TIMEOUT`); `release` releases every request parked
 * on it at that moment and answers `{released}`.
 *
 * A parked request holds its pooled client and no transaction. Unlike the
 * Rust gate, whose parked future is dropped with its socket and stops
 * counting, a TS request parked when its socket closes stays parked until
 * released (a TS join keeps running after its socket closes), so a case reads
 * no release count after a close.
 *
 * @module
 */

import { jsonrpc_errors } from '../../http/jsonrpc_errors.ts';

/** The key prefix that parks a test authorizer. */
export const TESTING_GATE_PREFIX = 'gate:';

/**
 * How long a gate's `wait` waits for a request to park before it refuses.
 * Twin of the Rust `fuz_testing::TESTING_GATE_WAIT_TIMEOUT`.
 */
export const TESTING_GATE_WAIT_TIMEOUT_MS = 10_000;

/**
 * The reason a gate's `wait` refuses with, as a `timeout`, when nothing
 * parked within `TESTING_GATE_WAIT_TIMEOUT_MS`. Twin of the Rust
 * `fuz_testing::ERROR_TESTING_GATE_WAIT_TIMEOUT`.
 */
export const ERROR_TESTING_GATE_WAIT_TIMEOUT = 'testing_gate_wait_timeout';

/** A gate's name: non-empty, without a `:`. */
export const is_testing_gate_name = (name: string): boolean =>
	name.length > 0 && !name.includes(':');

/**
 * Split a gated key, `gate:<name>:<rest>`, into its gate's name and the rest,
 * which the authorizer's other rules decide.
 *
 * @param key - a room id or presence set id
 * @returns the name and the rest, or `null` for a key that isn't gated (a
 *   `gate:` key with an empty name or no `:` after it is no gate, and its
 *   authorizer denies it)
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

/**
 * The gates of one registry's test authorizer (module doc): requests park on
 * a name, and a test's `wait` and `release` drive them.
 */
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

	/**
	 * Park until `name` is released.
	 *
	 * @mutates this - counts the request parked on `name` until released
	 */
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
		if (this.parked(name) > 0) return this.parked(name);
		const entry = this.#entry(name);
		let wake: () => void = () => undefined;
		const woken = new Promise<boolean>((resolve) => {
			wake = () => resolve(true);
			entry.waiters.push(wake);
		});
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timed_out = new Promise<boolean>((resolve) => {
			timer = setTimeout(() => resolve(false), TESTING_GATE_WAIT_TIMEOUT_MS);
		});
		const parked = await Promise.race([woken, timed_out]);
		clearTimeout(timer);
		if (!parked) {
			const current = this.#gates.get(name);
			if (current) current.waiters = current.waiters.filter((w) => w !== wake);
			this.#prune(name);
			throw jsonrpc_errors.timeout(`nothing parked on gate ${name}`, {
				reason: ERROR_TESTING_GATE_WAIT_TIMEOUT
			});
		}
		return this.parked(name);
	}

	/**
	 * Release every request parked on `name` now; one parking later waits for
	 * the next release.
	 *
	 * @returns how many it released
	 * @mutates this - empties `name`'s parked requests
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

	/**
	 * Release every gate, for `_testing_reset`, so no request stays parked past
	 * its test.
	 *
	 * @mutates this - empties every gate
	 */
	release_all(): void {
		for (const name of [...this.#gates.keys()]) this.release(name);
	}
}
