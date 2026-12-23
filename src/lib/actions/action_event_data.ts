/**
 * Action event data types — discriminated union for state machine data.
 *
 * @module
 */

import { nullable, object, string, unknown, type Infer } from '@fuzdev/fuz_schema/schema.ts';

import { ActionEventPhase, ActionKind } from './action_spec.ts';
import {
	JsonrpcRequest,
	JsonrpcResponseOrError,
	JsonrpcNotification,
	JsonrpcErrorObject
} from '../http/jsonrpc.ts';
import { ActionExecutor, ActionEventStep } from './action_event_types.ts';

/**
 * The loose shape of any action event's data: which fields are `null` in which
 * state is `ActionEventDataUnion`'s to say.
 */
export const ActionEventData = object({
	kind: ActionKind,
	phase: ActionEventPhase,
	step: ActionEventStep,
	method: string,
	executor: ActionExecutor,
	input: nullable(unknown),
	output: nullable(unknown),
	error: nullable(JsonrpcErrorObject),
	progress: nullable(unknown),
	// Fields for specific kinds - always present but may be null
	request: nullable(JsonrpcRequest),
	response: nullable(JsonrpcResponseOrError),
	notification: nullable(JsonrpcNotification)
});
export type ActionEventData = Infer<typeof ActionEventData>;

export type ActionEventRequestResponseData<
	TMethod extends string = string,
	TInput = unknown,
	TOutput = unknown
> =
	| {
			kind: 'request_response';
			phase: 'send_request';
			step: 'initial';
			method: TMethod;
			executor: ActionExecutor;
			input: unknown;
			output: null;
			error: null;
			progress: null;
			request: null;
			response: null;
			notification: null;
	  }
	| {
			kind: 'request_response';
			phase: 'send_request';
			step: 'parsed';
			method: TMethod;
			executor: ActionExecutor;
			input: TInput;
			output: null;
			error: null;
			progress: null;
			request: null;
			response: null;
			notification: null;
	  }
	| {
			kind: 'request_response';
			phase: 'send_request';
			step: 'handling';
			method: TMethod;
			executor: ActionExecutor;
			input: TInput;
			output: null;
			error: null;
			progress: unknown;
			request: JsonrpcRequest;
			response: null;
			notification: null;
	  }
	| {
			kind: 'request_response';
			phase: 'send_request';
			step: 'handled';
			method: TMethod;
			executor: ActionExecutor;
			input: TInput;
			output: null;
			error: null;
			progress: unknown;
			request: JsonrpcRequest;
			response: null;
			notification: null;
	  }
	| {
			kind: 'request_response';
			phase: 'send_request';
			step: 'failed';
			method: TMethod;
			executor: ActionExecutor;
			input: unknown;
			output: null;
			error: JsonrpcErrorObject;
			progress: unknown;
			request: JsonrpcRequest | null;
			response: null;
			notification: null;
	  }
	| {
			kind: 'request_response';
			phase: 'receive_request';
			step: 'initial';
			method: TMethod;
			executor: ActionExecutor;
			input: unknown;
			output: null;
			error: null;
			progress: null;
			request: JsonrpcRequest;
			response: null;
			notification: null;
	  }
	| {
			kind: 'request_response';
			phase: 'receive_request';
			step: 'parsed';
			method: TMethod;
			executor: ActionExecutor;
			input: TInput;
			output: null;
			error: null;
			progress: null;
			request: JsonrpcRequest;
			response: null;
			notification: null;
	  }
	| {
			kind: 'request_response';
			phase: 'receive_request';
			step: 'handling';
			method: TMethod;
			executor: ActionExecutor;
			input: TInput;
			output: null;
			error: null;
			progress: unknown;
			request: JsonrpcRequest;
			response: null;
			notification: null;
	  }
	| {
			kind: 'request_response';
			phase: 'receive_request';
			step: 'handled';
			method: TMethod;
			executor: ActionExecutor;
			input: TInput;
			output: TOutput;
			error: null;
			progress: unknown;
			request: JsonrpcRequest;
			response: null;
			notification: null;
	  }
	| {
			kind: 'request_response';
			phase: 'receive_request';
			step: 'failed';
			method: TMethod;
			executor: ActionExecutor;
			input: unknown;
			output: null;
			error: JsonrpcErrorObject;
			progress: unknown;
			request: JsonrpcRequest;
			response: null;
			notification: null;
	  }
	| {
			kind: 'request_response';
			phase: 'send_response';
			step: 'initial';
			method: TMethod;
			executor: ActionExecutor;
			input: TInput;
			output: TOutput;
			error: null;
			progress: null;
			request: JsonrpcRequest;
			response: JsonrpcResponseOrError;
			notification: null;
	  }
	| {
			kind: 'request_response';
			phase: 'send_response';
			step: 'parsed';
			method: TMethod;
			executor: ActionExecutor;
			input: TInput;
			output: TOutput;
			error: null;
			progress: null;
			request: JsonrpcRequest;
			response: JsonrpcResponseOrError;
			notification: null;
	  }
	| {
			kind: 'request_response';
			phase: 'send_response';
			step: 'handling';
			method: TMethod;
			executor: ActionExecutor;
			input: TInput;
			output: TOutput;
			error: null;
			progress: unknown;
			request: JsonrpcRequest;
			response: JsonrpcResponseOrError;
			notification: null;
	  }
	| {
			kind: 'request_response';
			phase: 'send_response';
			step: 'handled';
			method: TMethod;
			executor: ActionExecutor;
			input: TInput;
			output: TOutput;
			error: null;
			progress: unknown;
			request: JsonrpcRequest;
			response: JsonrpcResponseOrError;
			notification: null;
	  }
	| {
			kind: 'request_response';
			phase: 'send_response';
			step: 'failed';
			method: TMethod;
			executor: ActionExecutor;
			input: TInput;
			output: TOutput | null;
			error: JsonrpcErrorObject;
			progress: unknown;
			request: JsonrpcRequest;
			response: JsonrpcResponseOrError;
			notification: null;
	  }
	| {
			kind: 'request_response';
			phase: 'receive_response';
			step: 'initial';
			method: TMethod;
			executor: ActionExecutor;
			input: TInput;
			output: unknown;
			error: null;
			progress: null;
			request: JsonrpcRequest;
			response: JsonrpcResponseOrError;
			notification: null;
	  }
	| {
			kind: 'request_response';
			phase: 'receive_response';
			step: 'parsed';
			method: TMethod;
			executor: ActionExecutor;
			input: TInput;
			output: TOutput;
			error: null;
			progress: null;
			request: JsonrpcRequest;
			response: JsonrpcResponseOrError;
			notification: null;
	  }
	| {
			kind: 'request_response';
			phase: 'receive_response';
			step: 'handling';
			method: TMethod;
			executor: ActionExecutor;
			input: TInput;
			output: TOutput;
			error: null;
			progress: unknown;
			request: JsonrpcRequest;
			response: JsonrpcResponseOrError;
			notification: null;
	  }
	| {
			kind: 'request_response';
			phase: 'receive_response';
			step: 'handled';
			method: TMethod;
			executor: ActionExecutor;
			input: TInput;
			output: TOutput;
			error: null;
			progress: unknown;
			request: JsonrpcRequest;
			response: JsonrpcResponseOrError;
			notification: null;
	  }
	| {
			kind: 'request_response';
			phase: 'receive_response';
			step: 'failed';
			method: TMethod;
			executor: ActionExecutor;
			input: TInput;
			output: TOutput | null;
			error: JsonrpcErrorObject;
			progress: unknown;
			request: JsonrpcRequest;
			response: JsonrpcResponseOrError;
			notification: null;
	  }
	// send_error phase (when a `send_request` or `receive_request` handler throws)
	| {
			kind: 'request_response';
			phase: 'send_error';
			step: 'initial';
			method: TMethod;
			executor: ActionExecutor;
			input: unknown;
			output: null;
			error: JsonrpcErrorObject;
			progress: null;
			request: JsonrpcRequest | null;
			response: null;
			notification: null;
	  }
	| {
			kind: 'request_response';
			phase: 'send_error';
			step: 'parsed';
			method: TMethod;
			executor: ActionExecutor;
			input: TInput;
			output: null;
			error: JsonrpcErrorObject;
			progress: null;
			request: JsonrpcRequest | null;
			response: null;
			notification: null;
	  }
	| {
			kind: 'request_response';
			phase: 'send_error';
			step: 'handling';
			method: TMethod;
			executor: ActionExecutor;
			input: TInput;
			output: null;
			error: JsonrpcErrorObject;
			progress: unknown;
			request: JsonrpcRequest | null;
			response: null;
			notification: null;
	  }
	| {
			kind: 'request_response';
			phase: 'send_error';
			step: 'handled';
			method: TMethod;
			executor: ActionExecutor;
			input: TInput;
			output: null;
			error: JsonrpcErrorObject;
			progress: unknown;
			request: JsonrpcRequest | null;
			response: null;
			notification: null;
	  }
	// receive_error phase (when the response is an error or its result fails
	// `spec.output`, or a `receive_response` handler throws)
	| {
			kind: 'request_response';
			phase: 'receive_error';
			step: 'initial';
			method: TMethod;
			executor: ActionExecutor;
			input: TInput;
			output: null;
			error: JsonrpcErrorObject;
			progress: null;
			request: JsonrpcRequest;
			response: JsonrpcResponseOrError;
			notification: null;
	  }
	| {
			kind: 'request_response';
			phase: 'receive_error';
			step: 'parsed';
			method: TMethod;
			executor: ActionExecutor;
			input: TInput;
			output: null;
			error: JsonrpcErrorObject;
			progress: null;
			request: JsonrpcRequest;
			response: JsonrpcResponseOrError;
			notification: null;
	  }
	| {
			kind: 'request_response';
			phase: 'receive_error';
			step: 'handling';
			method: TMethod;
			executor: ActionExecutor;
			input: TInput;
			output: null;
			error: JsonrpcErrorObject;
			progress: unknown;
			request: JsonrpcRequest;
			response: JsonrpcResponseOrError;
			notification: null;
	  }
	| {
			kind: 'request_response';
			phase: 'receive_error';
			step: 'handled';
			method: TMethod;
			executor: ActionExecutor;
			input: TInput;
			output: null;
			error: JsonrpcErrorObject;
			progress: unknown;
			request: JsonrpcRequest;
			response: JsonrpcResponseOrError;
			notification: null;
	  };

export type ActionEventRemoteNotificationData<TMethod extends string = string, TInput = unknown> =
	| {
			kind: 'remote_notification';
			phase: 'send';
			step: 'initial';
			method: TMethod;
			executor: ActionExecutor;
			input: unknown;
			output: null;
			error: null;
			progress: null;
			request: null;
			response: null;
			notification: null;
	  }
	| {
			kind: 'remote_notification';
			phase: 'send';
			step: 'parsed';
			method: TMethod;
			executor: ActionExecutor;
			input: TInput;
			output: null;
			error: null;
			progress: null;
			request: null;
			response: null;
			notification: null;
	  }
	| {
			kind: 'remote_notification';
			phase: 'send';
			step: 'handling';
			method: TMethod;
			executor: ActionExecutor;
			input: TInput;
			output: null;
			error: null;
			progress: unknown;
			request: null;
			response: null;
			notification: JsonrpcNotification;
	  }
	| {
			kind: 'remote_notification';
			phase: 'send';
			step: 'handled';
			method: TMethod;
			executor: ActionExecutor;
			input: TInput;
			output: null;
			error: null;
			progress: unknown;
			request: null;
			response: null;
			notification: JsonrpcNotification;
	  }
	| {
			kind: 'remote_notification';
			phase: 'send';
			step: 'failed';
			method: TMethod;
			executor: ActionExecutor;
			input: unknown;
			output: null;
			error: JsonrpcErrorObject;
			progress: unknown;
			request: null;
			response: null;
			notification: JsonrpcNotification | null;
	  }
	| {
			kind: 'remote_notification';
			phase: 'receive';
			step: 'initial';
			method: TMethod;
			executor: ActionExecutor;
			input: unknown;
			output: null;
			error: null;
			progress: null;
			request: null;
			response: null;
			notification: JsonrpcNotification;
	  }
	| {
			kind: 'remote_notification';
			phase: 'receive';
			step: 'parsed';
			method: TMethod;
			executor: ActionExecutor;
			input: TInput;
			output: null;
			error: null;
			progress: null;
			request: null;
			response: null;
			notification: JsonrpcNotification;
	  }
	| {
			kind: 'remote_notification';
			phase: 'receive';
			step: 'handling';
			method: TMethod;
			executor: ActionExecutor;
			input: TInput;
			output: null;
			error: null;
			progress: unknown;
			request: null;
			response: null;
			notification: JsonrpcNotification;
	  }
	| {
			kind: 'remote_notification';
			phase: 'receive';
			step: 'handled';
			method: TMethod;
			executor: ActionExecutor;
			input: TInput;
			output: null;
			error: null;
			progress: unknown;
			request: null;
			response: null;
			notification: JsonrpcNotification;
	  }
	| {
			kind: 'remote_notification';
			phase: 'receive';
			step: 'failed';
			method: TMethod;
			executor: ActionExecutor;
			input: unknown;
			output: null;
			error: JsonrpcErrorObject;
			progress: unknown;
			request: null;
			response: null;
			notification: JsonrpcNotification;
	  };

export type ActionEventLocalCallData<
	TMethod extends string = string,
	TInput = unknown,
	TOutput = unknown
> =
	| {
			kind: 'local_call';
			phase: 'execute';
			step: 'initial';
			method: TMethod;
			executor: ActionExecutor;
			input: unknown;
			output: null;
			error: null;
			progress: null;
			request: null;
			response: null;
			notification: null;
	  }
	| {
			kind: 'local_call';
			phase: 'execute';
			step: 'parsed';
			method: TMethod;
			executor: ActionExecutor;
			input: TInput;
			output: null;
			error: null;
			progress: null;
			request: null;
			response: null;
			notification: null;
	  }
	| {
			kind: 'local_call';
			phase: 'execute';
			step: 'handling';
			method: TMethod;
			executor: ActionExecutor;
			input: TInput;
			output: null;
			error: null;
			progress: unknown;
			request: null;
			response: null;
			notification: null;
	  }
	| {
			kind: 'local_call';
			phase: 'execute';
			step: 'handled';
			method: TMethod;
			executor: ActionExecutor;
			input: TInput;
			output: TOutput;
			error: null;
			progress: unknown;
			request: null;
			response: null;
			notification: null;
	  }
	| {
			kind: 'local_call';
			phase: 'execute';
			step: 'failed';
			method: TMethod;
			executor: ActionExecutor;
			input: unknown;
			output: null;
			error: JsonrpcErrorObject;
			progress: unknown;
			request: null;
			response: null;
			notification: null;
	  };

/**
 * An action event's data, discriminated by `kind`, `phase` and `step`. Two states an
 * event can reach are missing: `send_error` and `receive_error` at `failed`, where the
 * handler of that phase threw.
 *
 * An inbound message is typed as present from the `initial` step of its phase, but
 * is `null` until its setter runs: `request` in `receive_request`
 * (`ActionEvent.set_request`), `response` in `receive_response`
 * (`ActionEvent.set_response`), and `notification` in `receive`
 * (`ActionEvent.set_notification`).
 */
export type ActionEventDataUnion<
	TMethod extends string = string,
	TInput = unknown,
	TOutput = unknown
> =
	| ActionEventRequestResponseData<TMethod, TInput, TOutput>
	| ActionEventRemoteNotificationData<TMethod, TInput>
	| ActionEventLocalCallData<TMethod, TInput, TOutput>;
