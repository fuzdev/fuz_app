/**
 * The audit log's events and role grant history, over an injected RPC adapter, with live
 * events from an SSE stream.
 *
 * Events the stream missed while it was down come from a gap fill, an RPC fetch of what is
 * newer than the last event seen.
 *
 * No fetch throws: a failure is the `error` of its slot.
 *
 * @module
 */

import { DEV } from 'esm-env';
import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';

import { AsyncSlot } from './async_slot.svelte.ts';
import type {
	AuditLogEventJson,
	AuditLogEventWithUsernamesJson,
	RoleGrantHistoryEventJson
} from '../auth/audit_log_schema.ts';
import {
	AUDIT_LOG_FIND_LIMIT_MAX,
	type AuditLogFindInput,
	type AuditLogFindOutput,
	type AuditLogRoleGrantHistoryInput,
	type AuditLogRoleGrantHistoryOutput
} from '../auth/admin_action_specs.ts';
import type { SseNotification } from '../realtime/sse.ts';

/**
 * The RPC methods `AuditLogState` calls. `create_admin_rpc_adapters` builds one from a typed
 * client.
 */
export interface AuditLogRpc {
	find: (params?: AuditLogFindInput) => Promise<AuditLogFindOutput>;
	role_grant_history: (
		params?: AuditLogRoleGrantHistoryInput
	) => Promise<AuditLogRoleGrantHistoryOutput>;
}

/**
 * The accessor of the `AuditLogRpc`. `provide_admin_rpc_contexts` sets it, and `get()` throws
 * when no component above has.
 */
export const audit_log_rpc_context = create_context<() => AuditLogRpc>();

/**
 * The filter fields of `AuditLogFindInput` — what `AuditLogState.subscribe`
 * applies to live events and to its gap fill, matching what a `fetch` with the
 * same fields returns. `account_id` matches either side of an event
 * (`account_id` or `target_account_id`), as the find query does.
 */
export type AuditLogFilter = Pick<AuditLogFindInput, 'event_type' | 'outcome' | 'account_id'>;

/**
 * Whether an event passes an `AuditLogFilter` — the client-side twin of the
 * find query's filter conditions, applied to live stream events.
 *
 * An absent filter, and an absent or empty field, match everything.
 */
export const audit_log_filter_matches = (
	event: AuditLogEventJson,
	filter: AuditLogFilter | undefined
): boolean => {
	if (!filter) return true;
	if (filter.event_type && event.event_type !== filter.event_type) return false;
	if (filter.outcome && event.outcome !== filter.outcome) return false;
	if (
		filter.account_id &&
		event.account_id !== filter.account_id &&
		event.target_account_id !== filter.account_id
	) {
		return false;
	}
	return true;
};

/**
 * Lifecycle of the audit SSE stream.
 *
 * - `'off'` — not subscribed (initial, or after `disconnect`)
 * - `'connecting'` — opening, or `EventSource` is retrying after a transient error
 * - `'open'` — connected and receiving events
 * - `'closed'` — `EventSource` stopped retrying, such as when a connection got a 401 or 403
 *   for a credential that lacks access, or a proxy's 502. Call `subscribe` again to retry
 */
export type AuditLogStreamStatus = 'off' | 'connecting' | 'open' | 'closed';

export interface AuditLogStateOptions {
	/** The current RPC adapter, read again on each request. The SSE stream doesn't use it. */
	get_rpc: () => AuditLogRpc;
	/**
	 * The SSE stream's URL.
	 *
	 * @default '/api/admin/audit/stream'
	 */
	stream_url?: string;
}

export class AuditLogState {
	readonly #get_rpc: () => AuditLogRpc;

	readonly load = new AsyncSlot<void>();
	readonly load_role_grant_history = new AsyncSlot<void>();
	/** The fetch of the events the stream missed. `subscribe` says when it runs. */
	readonly gap_fill = new AsyncSlot<void>();

	/**
	 * Highest `seq` first. An event from the stream has `null` usernames until a fetch or a gap
	 * fill returns it.
	 */
	events: Array<AuditLogEventWithUsernamesJson> = $state.raw([]);
	role_grant_history_events: Array<RoleGrantHistoryEventJson> = $state.raw([]);

	readonly count: number = $derived(this.events.length);

	stream_status: AuditLogStreamStatus = $state.raw('off');

	/**
	 * Whether a gap fill hit its row limit, so older events of the gap may be missing. The
	 * next `fetch` that succeeds clears it, along with a failed `gap_fill`.
	 */
	gap_truncated = $state.raw(false);

	/**
	 * The highest `seq` the list covers — the gap-fill anchor. `fetch` sets it
	 * from its result (`0` for an empty first page, which covers everything up
	 * to then, and `null` for an empty later page). Gap-filled events advance it,
	 * and so do live events while the stream's filter is the list's.
	 */
	#last_seq: number | null = null;

	/**
	 * The oldest `seq` a gap fill owes from — set when a fill starts, or when an
	 * open defers the fill of a list anchored under the stream's filter to an
	 * in-flight newest-page fetch, and cleared when a fill commits or a fetch
	 * replaces the list. An aborted or failed fill, or a deferring fetch that
	 * failed, leaves it, so the next fill starts from there instead of past the
	 * live rows that arrived meanwhile. Never above `#last_seq`, which only rises
	 * while it is set.
	 */
	#fill_since: number | null = null;

	/**
	 * Whether the latest `fetch` is for the newest page — with `list.loading`,
	 * whether a newest-page fetch is in flight.
	 */
	#fetching_newest = false;

	/**
	 * Whether the stream's last open skipped its gap fill (the list had no
	 * anchor or another filter, or a newest-page fetch was in flight), which
	 * leaves it to a newest-page `fetch` under the stream's filter.
	 */
	#fill_deferred = false;

	/** The filter of the `fetch` that loaded `events`. */
	#list_filter: AuditLogFilter | undefined;

	/** The filter the stream applies, set by `subscribe`. */
	#stream_filter: AuditLogFilter | undefined;

	#event_source: EventSource | null = null;

	/** Counts `subscribe` calls, so a cleanup can tell whether its own is the latest. */
	#subscribe_count = 0;

	readonly #stream_url: string;

	constructor(options: AuditLogStateOptions) {
		this.#get_rpc = options.get_rpc;
		this.#stream_url = options.stream_url ?? '/api/admin/audit/stream';
	}

	/**
	 * Load a page of events, replacing `events`.
	 *
	 * While the stream is open or connecting, a newest-page fetch (no `offset`)
	 * keeps the listed events that are newer than the page and match its filter,
	 * so it doesn't drop live events that arrived while it ran. A later page
	 * replaces them all, though live events and gap fills can still merge into it.
	 *
	 * A newest-page fetch also aborts an in-flight gap fill. While the stream is
	 * open under the same filter, it then runs the fill that an open left to it
	 * (`subscribe`).
	 *
	 * @param options - the list input; its filter fields become the list's filter
	 */
	async fetch(options?: AuditLogFindInput): Promise<void> {
		// a later page (`offset > 0`) doesn't cover the newest events
		const newest_page = !options?.offset;
		// the fill covers up to the stream's open, which this newer query covers too
		if (newest_page) this.gap_fill.abort();
		this.#fetching_newest = newest_page;
		await this.load.run(async (signal) => {
			const { events } = await this.#get_rpc().find(options);
			// a superseded fetch must not overwrite a newer one's list
			if (signal.aborted) return;
			const filter = to_audit_log_filter(options);
			const fetched_seq = events.length > 0 ? max_seq(events) : 0;
			const live =
				newest_page && this.#event_source
					? this.events.filter((e) => e.seq > fetched_seq && audit_log_filter_matches(e, filter))
					: [];
			this.events = live.length > 0 ? [...live, ...events] : events;
			this.#list_filter = filter;
			// a fresh list supersedes what an earlier gap fill missed
			this.gap_truncated = false;
			if (this.gap_fill.failed) this.gap_fill.reset();
			this.#fill_since = null;
			const stream_matches =
				this.#event_source !== null && filters_equal(filter, this.#stream_filter);
			// the stream's open skipped its fill, so events newer than this page may
			// be missing: fill from it
			const fill_deferred = newest_page && stream_matches && this.#fill_deferred;
			// live rows anchor the list only when the stream covers its filter since
			// before the query
			this.#last_seq = newest_page
				? stream_matches && !fill_deferred
					? Math.max(fetched_seq, live.length > 0 ? max_seq(live) : 0)
					: fetched_seq
				: events.length > 0
					? fetched_seq
					: null;
			if (fill_deferred) {
				this.#fill_deferred = false;
				// while reconnecting, the next open fills from the anchor
				if (this.stream_status === 'open') void this.#fill_gap(fetched_seq);
			}
		});
	}

	async fetch_role_grant_history(limit?: number, offset?: number): Promise<void> {
		await this.load_role_grant_history.run(async (signal) => {
			const { events } = await this.#get_rpc().role_grant_history({ limit, offset });
			// a superseded fetch must not overwrite a newer one's history
			if (signal.aborted) return;
			this.role_grant_history_events = events;
		});
	}

	/**
	 * Connect to the SSE stream, in place of any open one, and merge its events
	 * into `events`. `stream_status` tells when the connection is lost or refused.
	 *
	 * Call `fetch` with the same filter. Each open of the stream, a reconnect
	 * included, then runs a gap fill from the last `seq` seen. An open that can't
	 * fill yet, such as when `events` isn't loaded, was loaded under another
	 * filter, or has a newest-page fetch in flight, leaves its fill to a
	 * newest-page `fetch` with the stream's filter. While the filters differ, a
	 * live event is kept only when it matches both.
	 *
	 * @param filter - which events to keep; omit for all
	 * @returns a function that calls `disconnect`, or does nothing after a later `subscribe`
	 */
	subscribe(filter?: AuditLogFilter): () => void {
		this.disconnect();

		const subscription = ++this.#subscribe_count;
		this.#stream_filter = filter;
		const source = new EventSource(this.#stream_url);
		this.#event_source = source;
		this.stream_status = 'connecting';

		source.onopen = () => {
			if (DEV) console.log('[audit_log_sse] connected');
			this.stream_status = 'open';
			// fill any gap from before this open, or leave it to a newest-page fetch
			// under the stream's filter. One in flight defers it too, since its page
			// may predate live rows already merged
			const anchored =
				this.#last_seq !== null && filters_equal(this.#list_filter, this.#stream_filter);
			const fill = anchored && !(this.#fetching_newest && this.load.loading);
			this.#fill_deferred = !fill;
			if (fill) {
				void this.#fill_gap(this.#last_seq!);
			} else if (anchored) {
				// if the in-flight fetch fails, the next fill still owes this open's range
				this.#fill_since ??= this.#last_seq;
			}
		};

		source.onmessage = (e) => {
			let raw: AuditLogEventJson;
			try {
				const notification: SseNotification = JSON.parse(e.data as string);
				raw = notification.params as AuditLogEventJson;
				if (DEV) console.log('[audit_log_sse]', notification.method, raw);
			} catch {
				// ignore malformed messages
				return;
			}
			if (!audit_log_filter_matches(raw, this.#stream_filter)) return;
			// a stream filter other than the list's lets through events the list
			// excludes, and what it streams doesn't cover the list's filter
			if (!audit_log_filter_matches(raw, this.#list_filter)) return;
			const anchors = filters_equal(this.#list_filter, this.#stream_filter);
			// normalize SSE events to include username fields
			this.#merge([{ ...raw, username: null, target_username: null }], false, anchors);
		};

		source.onerror = () => {
			if (DEV) console.log('[audit_log_sse] error, readyState:', source.readyState);
			if (source !== this.#event_source) return;
			if (source.readyState === EventSource.CLOSED) {
				// `EventSource` gave up (a refused connection) and won't retry
				source.close();
				this.#event_source = null;
				this.stream_status = 'closed';
			} else {
				this.stream_status = 'connecting';
			}
		};

		return () => {
			if (subscription === this.#subscribe_count) this.disconnect();
		};
	}

	/** Close the SSE connection and abort an in-flight gap fill. */
	disconnect(): void {
		this.gap_fill.abort();
		if (this.#event_source) {
			this.#event_source.close();
			this.#event_source = null;
		}
		this.stream_status = 'off';
	}

	/**
	 * Fetch the events missed before the stream (re)opened, with the stream's
	 * filter, from the start a fill still owes (`#fill_since`) or `since_seq`.
	 */
	async #fill_gap(since_seq: number): Promise<void> {
		const filter = this.#stream_filter;
		const from = this.#fill_since ?? since_seq;
		this.#fill_since = from;
		await this.gap_fill.run(async (signal) => {
			const limit = AUDIT_LOG_FIND_LIMIT_MAX;
			const { events } = await this.#get_rpc().find({ ...filter, since_seq: from, limit });
			// aborted, such as by a disconnect or a newest-page fetch
			if (signal.aborted) return;
			// a later-page fetch under another filter replaced the list meanwhile
			if (!filters_equal(this.#list_filter, filter)) return;
			this.#fill_since = null;
			if (events.length >= limit) this.gap_truncated = true;
			this.#merge(events, true, true);
		});
	}

	/**
	 * Merge events into the newest-first list by `seq`, deduplicating by `id`.
	 *
	 * @param incoming - events to merge, any order
	 * @param replace - whether an incoming event replaces a listed one with the
	 *   same `id` (gap-fill rows carry resolved usernames; live rows don't)
	 * @param anchors - whether the events advance the gap-fill anchor (live rows
	 *   under another filter than the list's don't)
	 */
	#merge(
		incoming: Array<AuditLogEventWithUsernamesJson>,
		replace: boolean,
		anchors: boolean
	): void {
		if (incoming.length === 0) return;
		if (anchors) this.#last_seq = Math.max(this.#last_seq ?? 0, max_seq(incoming));
		const head = this.events[0];
		// fast path: one event newer than everything listed
		if (incoming.length === 1 && (!head || incoming[0]!.seq > head.seq)) {
			this.events = [incoming[0]!, ...this.events];
			return;
		}
		const by_id: Map<string, AuditLogEventWithUsernamesJson> = new Map();
		for (const event of this.events) by_id.set(event.id, event);
		for (const event of incoming) {
			if (replace || !by_id.has(event.id)) by_id.set(event.id, event);
		}
		this.events = Array.from(by_id.values()).sort((a, b) => b.seq - a.seq);
	}
}

/** The filter fields of a list input. */
const to_audit_log_filter = (input: AuditLogFindInput | undefined): AuditLogFilter | undefined => {
	if (!input) return undefined;
	const { event_type, outcome, account_id } = input;
	return { event_type, outcome, account_id };
};

/** Whether two filters select the same events — absent and empty fields are equal. */
const filters_equal = (a: AuditLogFilter | undefined, b: AuditLogFilter | undefined): boolean =>
	(a?.event_type || undefined) === (b?.event_type || undefined) &&
	(a?.outcome || undefined) === (b?.outcome || undefined) &&
	(a?.account_id || undefined) === (b?.account_id || undefined);

const max_seq = (events: Array<AuditLogEventJson>): number => {
	let max = 0;
	for (const event of events) if (event.seq > max) max = event.seq;
	return max;
};
