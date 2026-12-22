/**
 * An in-memory `ActionEventEnvironment` and a recording transport, for the
 * suites that drive an `ActionDispatcher`, an `ActionEvent` or an RPC client
 * without a server.
 *
 * Not itself a test file, so vitest doesn't pick it up.
 *
 * @module
 */

import type { ActionEventEnvironment } from '#lib/actions/action_event_types.ts';
import type { ActionSpecUnion } from '#lib/actions/action_spec.ts';
import type { Transport } from '#lib/actions/transports.ts';

/** An environment over `specs`, its handlers added one at a time. */
export class TestEnvironment implements ActionEventEnvironment {
	executor: ActionEventEnvironment['executor'];
	handlers: Map<string, Map<string, (event: any) => any>> = new Map();
	specs: Map<string, ActionSpecUnion> = new Map();

	constructor(
		specs: Array<ActionSpecUnion> = [],
		executor: ActionEventEnvironment['executor'] = 'frontend'
	) {
		this.executor = executor;
		for (const spec of specs) {
			this.specs.set(spec.method, spec);
		}
	}

	lookup_action_handler(method: string, phase: string): ((event: any) => any) | undefined {
		return this.handlers.get(method)?.get(phase);
	}

	lookup_action_spec(method: string): ActionSpecUnion | undefined {
		return this.specs.get(method);
	}

	add_handler(method: string, phase: string, handler: (event: any) => any): void {
		if (!this.handlers.has(method)) {
			this.handlers.set(method, new Map());
		}
		this.handlers.get(method)!.set(phase, handler);
	}
}

/** One `send` a mock transport took. */
export interface CapturedSend {
	message: any;
	options: any;
}

/**
 * A ready transport that answers a request from `responses` by its method, else
 * `null`, recording each send in `captured`.
 */
export const create_mock_transport = (
	responses?: Map<string, any>,
	captured?: Array<CapturedSend>
): Transport => ({
	transport_name: 'mock',
	send: (async (message: any, options?: any) => {
		captured?.push({ message, options });
		if ('id' in message && responses?.has(message.method)) {
			return { jsonrpc: '2.0', id: message.id, result: responses.get(message.method) };
		}
		return null;
	}) as Transport['send'],
	is_ready: () => true
});
