/**
 * Specs and a one-socket harness for the `register_action_ws` tests: a stub
 * `upgradeWebSocket` captures the `createEvents` callback, and the harness feeds
 * onOpen/onMessage/onClose with a fake Hono context and a fake `WSContext`.
 *
 * @module
 */

import { Hono } from 'hono';
import { literal, object, string } from '@fuzdev/fuz_schema/schema.ts';
import { Logger } from '@fuzdev/fuz_util/log.ts';
import { ActingActor } from '#lib/primitive_schemas.ts';
import { register_action_ws } from '#lib/actions/register_action_ws.ts';
import {
	noop_notification_sender,
	type NotificationSender
} from '#lib/actions/notification_sender.ts';
import { type SocketCloseContext, type SocketOpenContext } from '#lib/actions/ws_socket_session.ts';
import type { ActionContext } from '#lib/actions/action_types.ts';
import type { ActionSpecUnion, RequestResponseActionSpec } from '#lib/actions/action_spec.ts';
import { ConnectionRegistry } from '#lib/actions/connection_registry.ts';
import type { BuiltinCredentialType } from '#lib/auth/credential_type_schema.ts';
import { InboundBytesBudget } from '#lib/http/inbound_budget.ts';
import { RateLimiter } from '#lib/rate_limiter.ts';
import { type EffectErrorContext, type RequestTracker } from '#lib/http/pending_effects.ts';
import { create_stub_db } from '#lib/testing/stubs.ts';
import {
	create_fake_hono_context,
	create_fake_ws,
	create_stub_upgrade,
	dispatch_ws_message,
	type FakeWs
} from '#lib/testing/ws_round_trip.ts';

const log = new Logger('test', { level: 'off' });

// --- spec fixtures -------------------------------------------------------

export const echo_spec: RequestResponseActionSpec = {
	method: 'echo',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'none' },
	side_effects: false,
	input: object({ value: string }),
	output: object({ value: string }),
	async: true,
	description: 'echo'
};

export const no_input_spec: RequestResponseActionSpec = {
	method: 'ping',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'none', actor: 'none' },
	side_effects: false,
	input: literal(null),
	output: literal(null),
	async: true,
	description: 'ping'
};

export const keeper_spec: RequestResponseActionSpec = {
	method: 'keeper_only',
	kind: 'request_response',
	initiator: 'frontend',
	auth: {
		account: 'required',
		actor: 'required',
		roles: ['keeper'],
		credential_types: ['daemon_token']
	},
	side_effects: false,
	input: object({ acting: ActingActor }),
	output: literal(null),
	async: true,
	description: 'keeper only'
};

export const role_spec: RequestResponseActionSpec = {
	method: 'role_only',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', roles: ['admin'] },
	side_effects: false,
	input: object({ acting: ActingActor }),
	output: literal(null),
	async: true,
	description: 'role only'
};

export const specs: Array<ActionSpecUnion> = [echo_spec, no_input_spec, keeper_spec, role_spec];

// --- harness -------------------------------------------------------------

export interface Harness {
	registry: ConnectionRegistry;
	fake: FakeWs;
	/** Returns a promise for async hooks; existing callers can still ignore it. */
	on_open: () => Promise<void>;
	on_message: (data: unknown) => Promise<void>;
	/** Returns a promise for async hooks; existing callers can still ignore it. */
	on_close: () => Promise<void>;
}

export const build_harness = async (opts: {
	handlers: Record<string, (input: unknown, ctx: ActionContext) => unknown>;
	credential_type?: BuiltinCredentialType;
	role?: string;
	on_socket_open?: (ctx: SocketOpenContext) => void | Promise<void>;
	on_socket_close?: (ctx: SocketCloseContext) => void | Promise<void>;
	receive_timeout?: number | null;
	actions?: Array<{
		spec: ActionSpecUnion;
		handler?: (input: unknown, ctx: ActionContext) => unknown;
	}>;
	action_ip_rate_limiter?: RateLimiter | null;
	action_account_rate_limiter?: RateLimiter | null;
	action_mutation_rate_limiter?: RateLimiter | null;
	action_method_rate_limiters?: ReadonlyMap<string, RateLimiter>;
	max_message_bytes?: number;
	on_effect_error?: (error: unknown, context: EffectErrorContext) => void;
	notification_sender?: NotificationSender;
	request_tracker?: RequestTracker | null;
	inbound_budget?: InboundBytesBudget;
	log?: Logger;
}): Promise<Harness> => {
	const stub = create_stub_upgrade();
	const actions =
		opts.actions ?? specs.map((spec) => ({ spec, handler: opts.handlers[spec.method] }));
	const stub_db = create_stub_db();
	const { registry } = register_action_ws({
		record_role_snapshot_refusal: null,
		notification_sender: opts.notification_sender ?? noop_notification_sender,
		path: '/ws',
		connection_closer: null,
		request_tracker: opts.request_tracker ?? null,
		app: new Hono(),
		upgradeWebSocket: stub.upgradeWebSocket,
		allowed_origins: [],
		actions,
		db: stub_db,
		on_socket_open: opts.on_socket_open,
		on_socket_close: opts.on_socket_close,
		receive_timeout: opts.receive_timeout ?? null,
		action_ip_rate_limiter: opts.action_ip_rate_limiter ?? null,
		action_account_rate_limiter: opts.action_account_rate_limiter ?? null,
		action_mutation_rate_limiter: opts.action_mutation_rate_limiter ?? null,
		action_method_rate_limiters: opts.action_method_rate_limiters ?? new Map(),
		max_message_bytes: opts.max_message_bytes,
		inbound_budget: opts.inbound_budget ?? new InboundBytesBudget(),
		on_effect_error: opts.on_effect_error,
		log: opts.log ?? log
	});

	const c = create_fake_hono_context({
		credential_type: opts.credential_type ?? 'session',
		role: opts.role
	});
	const events = await stub.get_create_events()(c);
	const fake = create_fake_ws();

	return {
		registry,
		fake,
		on_open: async () => {
			await (events.onOpen?.(new Event('open'), fake.ws) as Promise<void> | void);
		},
		on_message: async (data: unknown) => {
			const event = new MessageEvent('message', {
				data: typeof data === 'string' || data instanceof ArrayBuffer ? data : JSON.stringify(data)
			});
			if (events.onMessage) await dispatch_ws_message(events.onMessage, event, fake.ws);
		},
		on_close: async () => {
			await (events.onClose?.(new CloseEvent('close'), fake.ws) as Promise<void> | void);
		}
	};
};

export const parse_json = (s: string): any => JSON.parse(s);
