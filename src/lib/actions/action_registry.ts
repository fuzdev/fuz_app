/**
 * `ActionRegistry` — an `ActionSpecUnion[]` looked up by method and narrowed by kind.
 *
 * Each getter that answers an array builds a new one on every read, so a
 * caller can mutate the result. `spec_by_method` is built on the first read and
 * kept: a spec pushed onto `specs` later is missing from it.
 *
 * @module
 */

import type {
	ActionSpecUnion,
	RemoteNotificationActionSpec,
	LocalCallActionSpec
} from './action_spec.ts';

export class ActionRegistry {
	readonly specs: Array<ActionSpecUnion>;

	constructor(specs: Array<ActionSpecUnion>) {
		this.specs = specs;
	}

	#spec_by_method: Map<string, ActionSpecUnion> | undefined;
	get spec_by_method(): Map<string, ActionSpecUnion> {
		return (this.#spec_by_method ??= new Map(this.specs.map((spec) => [spec.method, spec])));
	}

	get methods(): Array<string> {
		return this.specs.map((spec) => spec.method);
	}

	get remote_notification_specs(): Array<RemoteNotificationActionSpec> {
		return this.specs.filter((spec) => spec.kind === 'remote_notification');
	}

	get remote_notification_methods(): Array<string> {
		return this.remote_notification_specs.map((spec) => spec.method);
	}

	get local_call_specs(): Array<LocalCallActionSpec> {
		return this.specs.filter((spec) => spec.kind === 'local_call');
	}

	get local_call_methods(): Array<string> {
		return this.local_call_specs.map((spec) => spec.method);
	}

	/**
	 * The `remote_notification` specs the backend can initiate (`'backend'` or
	 * `'both'`), less the methods another spec's `streams` names, which a handler
	 * sends with `ctx.notify`.
	 */
	get broadcast_specs(): Array<RemoteNotificationActionSpec> {
		const streams_targets: Set<string> = new Set();
		for (const spec of this.specs) {
			if (spec.streams) streams_targets.add(spec.streams);
		}
		return this.remote_notification_specs.filter(
			(spec) => spec.initiator !== 'frontend' && !streams_targets.has(spec.method)
		);
	}
}
