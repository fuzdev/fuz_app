/**
 * `ActionRegistry` — query and filter utility over `ActionSpecUnion[]`.
 *
 * Vocabulary:
 * - `*_handled_*` — the request_response specs the named side can receive, and
 *   so owns the handler of.
 * - `*_relevant_to_*` — a loose set by kind alone: every spec for the frontend,
 *   every spec but the `local_call` ones for the backend, whatever the initiator.
 * - `broadcast_*` — the `remote_notification` specs the backend can initiate,
 *   less the methods another spec's `streams` names, which a handler sends with
 *   `ctx.notify`.
 * - `backend_initiated_*` — the `broadcast_*` rule over specs of every kind.
 * - `frontend_to_backend_*`, `backend_to_frontend_*` — the specs the first side can
 *   initiate, `local_call` ones and `streams` targets included.
 *
 * An initiator of `'both'` counts for either side.
 *
 * Each getter that answers an array builds a new one on every read, so a
 * caller can mutate the result. `spec_by_method` is built on the first read and
 * kept, and so are the `streams` targets: a spec pushed onto `specs` later is
 * missing from them.
 *
 * @module
 */

import type {
	ActionSpecUnion,
	RequestResponseActionSpec,
	RemoteNotificationActionSpec,
	LocalCallActionSpec
} from './action_spec.ts';
import { is_public_auth } from '../http/auth_shape.ts';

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

	// --- Kind-narrow getters ---

	get request_response_specs(): Array<RequestResponseActionSpec> {
		return this.specs.filter((spec) => spec.kind === 'request_response');
	}

	get remote_notification_specs(): Array<RemoteNotificationActionSpec> {
		return this.specs.filter((spec) => spec.kind === 'remote_notification');
	}

	get local_call_specs(): Array<LocalCallActionSpec> {
		return this.specs.filter((spec) => spec.kind === 'local_call');
	}

	get request_response_methods(): Array<string> {
		return this.request_response_specs.map((spec) => spec.method);
	}

	get remote_notification_methods(): Array<string> {
		return this.remote_notification_specs.map((spec) => spec.method);
	}

	get local_call_methods(): Array<string> {
		return this.local_call_specs.map((spec) => spec.method);
	}

	// --- Loose "relevant to side" getters ---
	// Backs the `FrontendActionMethod` / `BackendActionMethod` enums.

	get specs_relevant_to_frontend(): Array<ActionSpecUnion> {
		return this.specs.slice();
	}

	get specs_relevant_to_backend(): Array<ActionSpecUnion> {
		return this.specs.filter((spec) => spec.kind !== 'local_call');
	}

	get methods_relevant_to_frontend(): Array<string> {
		return this.specs_relevant_to_frontend.map((spec) => spec.method);
	}

	get methods_relevant_to_backend(): Array<string> {
		return this.specs_relevant_to_backend.map((spec) => spec.method);
	}

	// --- Narrow handler-side getters (request_response only) ---
	// Drives the `FrontendRequestResponseMethod` / `BackendRequestResponseMethod`
	// enums.

	get frontend_handled_specs(): Array<RequestResponseActionSpec> {
		return this.request_response_specs.filter((spec) => spec.initiator !== 'frontend');
	}

	get backend_handled_specs(): Array<RequestResponseActionSpec> {
		return this.request_response_specs.filter((spec) => spec.initiator !== 'backend');
	}

	get frontend_handled_methods(): Array<string> {
		return this.frontend_handled_specs.map((spec) => spec.method);
	}

	get backend_handled_methods(): Array<string> {
		return this.backend_handled_specs.map((spec) => spec.method);
	}

	// --- Broadcast / backend-initiated getters ---

	get broadcast_specs(): Array<RemoteNotificationActionSpec> {
		const streams_targets = this.#get_streams_target_methods();
		return this.remote_notification_specs.filter(
			(spec) => spec.initiator !== 'frontend' && !streams_targets.has(spec.method)
		);
	}

	get broadcast_methods(): Array<string> {
		return this.broadcast_specs.map((spec) => spec.method);
	}

	get backend_initiated_specs(): Array<ActionSpecUnion> {
		const streams_targets = this.#get_streams_target_methods();
		return this.specs.filter(
			(spec) => spec.initiator !== 'frontend' && !streams_targets.has(spec.method)
		);
	}

	get backend_initiated_methods(): Array<string> {
		return this.backend_initiated_specs.map((spec) => spec.method);
	}

	// --- Initiator-direction ---

	get backend_to_frontend_specs(): Array<ActionSpecUnion> {
		return this.specs.filter((spec) => spec.initiator === 'backend' || spec.initiator === 'both');
	}

	get frontend_to_backend_specs(): Array<ActionSpecUnion> {
		return this.specs.filter((spec) => spec.initiator === 'frontend' || spec.initiator === 'both');
	}

	get frontend_to_backend_methods(): Array<string> {
		return this.frontend_to_backend_specs.map((spec) => spec.method);
	}

	get backend_to_frontend_methods(): Array<string> {
		return this.backend_to_frontend_specs.map((spec) => spec.method);
	}

	// --- Auth ---

	get public_specs(): Array<ActionSpecUnion> {
		return this.specs.filter((spec) => spec.auth !== null && is_public_auth(spec.auth));
	}

	/** The specs that need an account but no role or credential type. */
	get authenticated_specs(): Array<ActionSpecUnion> {
		return this.specs.filter(
			(spec) =>
				spec.auth?.account === 'required' &&
				!spec.auth.roles?.length &&
				!spec.auth.credential_types?.length
		);
	}

	get public_methods(): Array<string> {
		return this.public_specs.map((spec) => spec.method);
	}

	get authenticated_methods(): Array<string> {
		return this.authenticated_specs.map((spec) => spec.method);
	}

	// --- Internal ---

	#streams_target_methods: Set<string> | undefined;
	#get_streams_target_methods(): Set<string> {
		if (this.#streams_target_methods) return this.#streams_target_methods;
		const targets = new Set<string>();
		for (const spec of this.specs) {
			if (spec.streams) targets.add(spec.streams);
		}
		return (this.#streams_target_methods = targets);
	}
}
