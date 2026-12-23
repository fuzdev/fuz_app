/**
 * Argon2id password hashing over `@node-rs/argon2`, with OWASP-recommended
 * parameters. `argon2_password_deps` is the `PasswordHashDeps` for `AppDeps`.
 *
 * Argon2 work runs behind one process-wide `WorkGate`. Each call allocates its
 * memory (~19 MiB) on a libuv pool thread, shared with the file system and DNS,
 * so a burst of logins would otherwise queue there without bound and starve
 * both. The gate has `argon2_permit_count` permits and a bounded wait
 * (`WorkGate`). A caller it refuses gets a `ServiceUnavailableError`, which a
 * route answers as a 503.
 *
 * A verify refuses a stored hash whose parameters aren't the production ones
 * (`has_production_params`) before it takes a permit. Otherwise a weak one would
 * verify cheaply, and a huge `m` would allocate whatever it asks. A change of the cost has to keep admitting
 * the previous parameters there, or every stored hash stops verifying.
 *
 * Twin of the Rust `fuz_auth::password_argon2`, whose permits are the cores
 * alone, since its blocking pool isn't shared that way.
 *
 * @module
 */

import { hash, verify } from '@node-rs/argon2';
import { availableParallelism } from 'node:os';

import type { PasswordHashDeps } from './password.ts';
import { ServiceUnavailableError } from '../http/service_unavailable.ts';

/** @node-rs/argon2 `Algorithm.Argon2id` — const enum, cannot import with isolatedModules. */
const ARGON2ID = 2 as const;

/**
 * Argon2id options following OWASP recommendations. `DUMMY_HASH`,
 * `PRODUCTION_PARAMS` and the Rust twin hold the same values.
 *
 * @see https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html
 */
const ARGON2_OPTIONS = {
	algorithm: ARGON2ID,
	memoryCost: 19456, // 19 MiB
	timeCost: 2,
	parallelism: 1
};

/**
 * A fixed Argon2id PHC string with the production parameters, verified against
 * on an account-lookup miss so that path does the same work as a real
 * verification. No password matches it in practice (its digest is all zero
 * bytes). Precomputed, so the first miss costs no hash either. Byte-identical
 * with the Rust `DUMMY_HASH` (`fuz_auth`).
 */
export const DUMMY_HASH =
	'$argon2id$v=19$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

/** How many callers may wait per permit of the Argon2 gate. Twin of the Rust `ARGON2_QUEUE_PER_PERMIT`. */
export const ARGON2_QUEUE_PER_PERMIT = 4;

/** The longest a caller waits for an Argon2 permit, ms. Twin of the Rust `ARGON2_WAIT_MAX`. */
export const ARGON2_WAIT_MAX_MS = 5_000;

/** The `message` of the `ServiceUnavailableError` a `WorkGate` refuses with. */
export const ARGON2_BUSY_MESSAGE = 'password work at capacity';

/**
 * A bound on concurrent work and on the wait for it: `permits` in flight, at
 * most `max_waiting` callers waiting, each at most `wait_max_ms`. A caller
 * past either is refused with a `ServiceUnavailableError` and its work never
 * runs.
 */
export class WorkGate {
	readonly #max_waiting: number;
	readonly #wait_max_ms: number;
	#available: number;
	readonly #waiters: Array<() => void> = [];

	constructor(permits: number, max_waiting: number, wait_max_ms: number) {
		this.#available = permits;
		this.#max_waiting = max_waiting;
		this.#wait_max_ms = wait_max_ms;
	}

	/** Callers waiting for a permit. */
	get waiting(): number {
		return this.#waiters.length;
	}

	/**
	 * Run `work` once a permit is free, holding it until `work` settles.
	 *
	 * @throws ServiceUnavailableError when the waiters are full or the wait ran past its bound
	 */
	async run<T>(work: () => Promise<T>): Promise<T> {
		await this.#acquire();
		try {
			return await work();
		} finally {
			this.#release();
		}
	}

	#acquire(): Promise<void> {
		if (this.#available > 0) {
			this.#available--;
			return Promise.resolve();
		}
		if (this.#waiters.length >= this.#max_waiting) {
			return Promise.reject(new ServiceUnavailableError(ARGON2_BUSY_MESSAGE));
		}
		return new Promise((resolve, reject) => {
			const grant = (): void => {
				clearTimeout(timer);
				resolve();
			};
			const timer = setTimeout(() => {
				const i = this.#waiters.indexOf(grant);
				if (i !== -1) this.#waiters.splice(i, 1);
				reject(new ServiceUnavailableError(ARGON2_BUSY_MESSAGE));
			}, this.#wait_max_ms);
			this.#waiters.push(grant);
		});
	}

	#release(): void {
		// a released permit passes straight to the first waiter
		const next = this.#waiters.shift();
		if (next) next();
		else this.#available++;
	}
}

/** libuv's default thread pool size, when `UV_THREADPOOL_SIZE` is unset. */
const UV_THREADPOOL_SIZE_DEFAULT = 4;

/** The most threads libuv's pool takes, whatever `UV_THREADPOOL_SIZE` asks. */
const UV_THREADPOOL_SIZE_MAX = 1024;

/**
 * The Argon2 gate's permits: one per available core, at most one fewer than the
 * pool size read from `uv_threadpool_size`, to leave a thread for file system and
 * DNS work, and at least one.
 *
 * @param cores - available parallelism
 * @param uv_threadpool_size - the `UV_THREADPOOL_SIZE` value, read as libuv does: 4 when unset, otherwise the leading decimal integer, with 0 or none as 1, and a negative one as the most, 1024
 */
export const argon2_permit_count = (cores: number, uv_threadpool_size?: string): number => {
	const pool =
		uv_threadpool_size === undefined
			? UV_THREADPOOL_SIZE_DEFAULT
			: // `atoi` into an unsigned int, so a negative size is a huge one
				Math.min(Number.parseInt(uv_threadpool_size, 10) >>> 0 || 1, UV_THREADPOOL_SIZE_MAX);
	return Math.max(1, Math.min(cores, pool - 1));
};

const argon2_permits = argon2_permit_count(availableParallelism(), process.env.UV_THREADPOOL_SIZE);

/** The process-wide Argon2 gate (module doc). */
const argon2_gate = new WorkGate(
	argon2_permits,
	argon2_permits * ARGON2_QUEUE_PER_PERMIT,
	ARGON2_WAIT_MAX_MS
);

/** The PHC parameters production hashes carry, as `DUMMY_HASH` spells them. */
const PRODUCTION_PARAMS: ReadonlyMap<string, string> = new Map([
	['m', '19456'],
	['t', '2'],
	['p', '1']
]);

/**
 * Whether a stored PHC string names the production parameters:
 * `$argon2id$v=19$<m, t and p in any order, each once>$<salt>$<a 32-byte digest>`,
 * with `m`, `t` and `p` as `DUMMY_HASH` has them. Twin of the Rust
 * `has_production_params`.
 */
export const has_production_params = (phc: string): boolean => {
	const parts = phc.split('$');
	if (parts.length !== 6 || parts[0] !== '' || parts[1] !== 'argon2id' || parts[2] !== 'v=19') {
		return false;
	}
	const pairs = parts[3]!.split(',');
	if (pairs.length !== PRODUCTION_PARAMS.size) return false;
	const seen: Set<string> = new Set();
	for (const pair of pairs) {
		const [key, value, ...rest] = pair.split('=');
		if (rest.length || key === undefined || seen.has(key)) return false;
		if (PRODUCTION_PARAMS.get(key) !== value) return false;
		seen.add(key);
	}
	// 32 bytes in unpadded base64 is 43 characters
	return parts[4]!.length > 0 && /^[A-Za-z0-9+/]{43}$/.test(parts[5]!);
};

/**
 * Hash a password with Argon2id and a random salt, as a PHC string.
 *
 * @throws ServiceUnavailableError when password work is at capacity
 */
export const hash_password = (password: string): Promise<string> =>
	argon2_gate.run(() => hash(password, ARGON2_OPTIONS));

/**
 * Whether a password matches a stored Argon2id hash.
 *
 * A hash that is malformed or off the production parameters
 * (`has_production_params`), or that Argon2 fails on, is `false` as a wrong
 * password is, with nothing logged.
 *
 * @throws ServiceUnavailableError when password work is at capacity
 */
export const verify_password = async (
	password: string,
	password_hash: string
): Promise<boolean> => {
	if (!has_production_params(password_hash)) return false;
	return argon2_gate.run(async () => {
		try {
			return await verify(password_hash, password);
		} catch {
			return false;
		}
	});
};

/**
 * Do the work of `verify_password` against `DUMMY_HASH` and resolve to `false`.
 * Call it when the account lookup misses, so timing doesn't tell which accounts
 * exist.
 *
 * @throws ServiceUnavailableError when password work is at capacity, as `verify_password` does
 */
export const verify_dummy = async (password: string): Promise<boolean> => {
	await verify_password(password, DUMMY_HASH);
	return false;
};

/** The Argon2id `PasswordHashDeps`, for `password` in `AppDeps` / `CreateAppBackendOptions` in production. */
export const argon2_password_deps: PasswordHashDeps = {
	hash_password,
	verify_password,
	verify_dummy
};
