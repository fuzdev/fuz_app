/**
 * Backend liveness probe — whether the app's backend is serving, read from
 * its `/health` route.
 *
 * `AuthState.check_session` can't tell a backend that's down from a
 * logged-out caller, so a login gate probes `/health` to say the backend is
 * needed instead of showing a login form that can't work. Only the health
 * reply counts: a static server or an SPA fallback answering every path with
 * a `200` HTML page is not a backend.
 *
 * @module
 */

import { to_error_message } from '@fuzdev/fuz_util/error.ts';
import { is, loose_object } from '@fuzdev/fuz_schema/schema.ts';
import type { Result } from '@fuzdev/fuz_util/result.ts';
import type { OmitStrict } from '@fuzdev/fuz_util/types.ts';

import { PERIODIC_INTERVAL_MS_MAX } from '../periodic.ts';
import { HEALTH_PATH, HealthResponse } from '../http/health_schema.ts';

/** `probe_backend`'s answer: live, or why not. */
export type BackendProbeResult = Result<object, { error: string }>;

/** The refusal for a `2xx` whose body isn't the health reply. */
export const BACKEND_PROBE_NOT_HEALTH = 'not a health response';

/** The refusal for a probe its caller's `signal` aborted — a cancel, not a timeout. */
export const BACKEND_PROBE_ABORTED = 'aborted';

/** How long the default fetch waits for the health reply before the probe reads as down. */
export const BACKEND_PROBE_TIMEOUT_MS = 10_000;

/**
 * The client's read of the health reply — loose, so a field added to the
 * route's output never reads as a dead backend. The route spec stays strict.
 */
const HealthReply = loose_object(HealthResponse.def);

export interface BackendProbeOptions {
	/**
	 * Fetches the health route — defaults to `fetch(HEALTH_PATH)`, bounded by
	 * `timeout_ms` and `signal`. An injected fetch owns its own signal.
	 */
	fetch_health?: () => Promise<Response>;
	/**
	 * How long the default fetch waits for the reply and its body, capped at
	 * `PERIODIC_INTERVAL_MS_MAX`. Unused when `fetch_health` is injected.
	 *
	 * @default BACKEND_PROBE_TIMEOUT_MS
	 */
	timeout_ms?: number;
	/**
	 * Cancels the default fetch, alongside its timeout; unused when
	 * `fetch_health` is injected. A probe it cancels reports
	 * `BACKEND_PROBE_ABORTED`, whatever the signal's reason, so a deadline
	 * belongs in `timeout_ms`.
	 */
	signal?: AbortSignal;
}

const is_timeout_error = (err: unknown): boolean =>
	(err as { name?: unknown } | null)?.name === 'TimeoutError';

/**
 * Probe whether the backend is serving: its health route must answer `2xx`
 * with a `HealthResponse` body, unknown fields allowed. It never rejects.
 *
 * The `error` of a failed probe is `BACKEND_PROBE_NOT_HEALTH` for a `2xx` with
 * another body, `BACKEND_PROBE_ABORTED` when `options.signal` cancelled it, and
 * otherwise the status, the timeout, or the fetch's own message.
 */
export const probe_backend = async (options?: BackendProbeOptions): Promise<BackendProbeResult> => {
	const timeout_ms = Math.min(
		options?.timeout_ms ?? BACKEND_PROBE_TIMEOUT_MS,
		PERIODIC_INTERVAL_MS_MAX
	);
	// an injected fetch owns its own signal, so ours cancels and classifies only the default
	const signal = options?.fetch_health ? undefined : options?.signal;
	const fetch_health =
		options?.fetch_health ??
		(() => {
			const timeout = AbortSignal.timeout(timeout_ms);
			return fetch(HEALTH_PATH, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
		});
	const timed_out: BackendProbeResult = {
		ok: false,
		error: options?.fetch_health ? 'timed out' : `no reply within ${timeout_ms}ms`
	};
	let response: Response;
	try {
		response = await fetch_health();
	} catch (err) {
		if (signal?.aborted) return { ok: false, error: BACKEND_PROBE_ABORTED };
		if (is_timeout_error(err)) return timed_out;
		return { ok: false, error: to_error_message(err, 'network error') };
	}
	if (!response.ok) return { ok: false, error: `HTTP ${response.status}` };
	let body: unknown;
	try {
		body = await response.json();
	} catch (err) {
		// the fetch's signal governs the body stream too
		if (signal?.aborted) return { ok: false, error: BACKEND_PROBE_ABORTED };
		if (is_timeout_error(err)) return timed_out;
		if ((err as { name?: unknown } | null)?.name === 'SyntaxError') {
			return { ok: false, error: BACKEND_PROBE_NOT_HEALTH };
		}
		// a dropped connection mid-body, not a wrong body
		return { ok: false, error: to_error_message(err, 'network error') };
	}
	if (!is(HealthReply, body)) {
		return { ok: false, error: BACKEND_PROBE_NOT_HEALTH };
	}
	return { ok: true };
};

/**
 * Reactive `probe_backend` state for a login gate. `reachable` stays `null`
 * until a probe's answer is recorded, through SSR and prerender too, so a gate
 * that waits on it renders its pending notice there.
 *
 * @example
 * ```ts
 * const backend = new BackendProbe();
 * if (BROWSER) void backend.probe();
 * // in markup: `backend.reachable === null` → checking; `!backend.reachable` → down
 * ```
 */
export class BackendProbe {
	/** Whether the latest probe is in flight. */
	probing: boolean = $state.raw(false);

	/** Whether the last recorded probe found the backend serving. `null` before one is recorded. */
	reachable: boolean | null = $state.raw(null);

	/** Why the last recorded probe failed. `null` when it succeeded or none is recorded. */
	error: string | null = $state.raw(null);

	readonly #options: OmitStrict<BackendProbeOptions, 'signal'> | undefined;
	#latest = 0;

	/**
	 * @param options - the health fetch and the default fetch's timeout; no `signal`, since one
	 *   that aborted would fail every later probe as `BACKEND_PROBE_ABORTED`
	 */
	constructor(options?: OmitStrict<BackendProbeOptions, 'signal'>) {
		// copy the fields, so a wider options object never forwards a `signal`;
		// `satisfies` makes an option added later a compile error until it's copied
		this.#options =
			options &&
			({
				fetch_health: options.fetch_health,
				timeout_ms: options.timeout_ms
			} satisfies Record<keyof OmitStrict<BackendProbeOptions, 'signal'>, unknown>);
	}

	/**
	 * Probe the backend and record the answer. A probe started while another
	 * is in flight supersedes it: only the latest one's answer is recorded.
	 *
	 * @returns whether this probe found the backend serving, recorded or not
	 */
	async probe(): Promise<boolean> {
		const id = ++this.#latest;
		this.probing = true;
		const result = await probe_backend(this.#options);
		if (id === this.#latest) {
			this.reachable = result.ok;
			this.error = result.ok ? null : result.error;
			this.probing = false;
		}
		return result.ok;
	}
}
