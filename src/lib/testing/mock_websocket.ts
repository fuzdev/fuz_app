import './assert_dev_env.ts';

/**
 * A `WebSocket` stand-in the test drives, for frontend code that constructs
 * sockets itself (`FrontendWebsocketClient` and the clients built on it):
 * `install_mock_websocket` swaps it in as `globalThis.WebSocket`, every
 * socket constructed is recorded, and the test plays the server with
 * `fire_open`, `fire_message`, `fire_close` and `fire_error`.
 *
 * Run the real client over it rather than faking the client: its close-code
 * rules, queue and reconnect then come along, where a fake re-encoding them
 * drifts.
 *
 * @module
 */

/** A listener as the mock calls it, with the event the test fired. */
export type MockWebSocketListener = (event: any) => void;

/** The code `close` records and `fire_close` sends when given none, a normal closure. */
const NORMAL_CLOSURE = 1000;

/**
 * Convert `value` as WebIDL's `[Clamp] unsigned short` does, the type of
 * `WebSocket.close`'s `code`: NaN is 0, the value is clamped to 0–65535,
 * then rounded to the nearest integer, ties to even.
 */
const to_clamped_unsigned_short = (value: number): number => {
	if (Number.isNaN(value)) return 0;
	const x = Math.min(Math.max(value, 0), 65535);
	const floor = Math.floor(x);
	const fraction = x - floor;
	if (fraction < 0.5) return floor;
	if (fraction > 0.5) return floor + 1;
	return floor % 2 === 0 ? floor : floor + 1;
};

/**
 * The socket. Like a browser's, `close()` doesn't fire `close` itself: it
 * leaves the socket `CLOSING` until the close event, the server's answer,
 * which a test fires with `fire_close`.
 *
 * Unlike a browser's, it has no `onopen`-style handlers, ignores listener options such
 * as `once`, and records what `send` is given in every state. The `fire_*` methods act in
 * every state too. `fire_error` doesn't close the socket: follow it with `fire_close`, as
 * a browser's failed connection does.
 */
export class MockWebSocket {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSING = 2;
	static readonly CLOSED = 3;

	readonly url: string;
	readyState: number = MockWebSocket.CONNECTING;
	/** Every frame `send` was given, oldest first. */
	readonly sent: Array<string> = [];
	/** The code the client closed with, `null` until it does. */
	close_code: number | null = null;
	/** The reason the client closed with, `null` until it does (`''` when it gave none). */
	close_reason: string | null = null;
	/** Set to make `close()` throw, for a client's teardown under failure. */
	close_throws = false;

	/** By event type, each listener with an object that is new each time it's registered. */
	readonly #listeners: Map<string, Map<MockWebSocketListener, object>> = new Map();

	constructor(url: string | URL) {
		this.url = String(url);
	}

	addEventListener(type: string, listener: MockWebSocketListener): void {
		let listeners = this.#listeners.get(type);
		if (!listeners) this.#listeners.set(type, (listeners = new Map()));
		if (!listeners.has(listener)) listeners.set(listener, {});
	}

	removeEventListener(type: string, listener: MockWebSocketListener): void {
		this.#listeners.get(type)?.delete(listener);
	}

	/**
	 * Call the listeners of `type` with `event`, in the order added. As in a
	 * browser, one added during the call waits for the next event, and one
	 * removed before its turn isn't called.
	 */
	dispatch(type: string, event: unknown): void {
		const listeners = this.#listeners.get(type);
		if (!listeners) return;
		for (const [listener, registration] of [...listeners]) {
			if (listeners.get(listener) === registration) listener(event);
		}
	}

	send(data: string): void {
		this.sent.push(data);
	}

	/**
	 * Converts `code` as a browser does, clamped to an unsigned short and rounded, ties to
	 * even, so `3000.5` closes with 3000, and records the converted code. Records nothing on
	 * a socket already closing or closed.
	 *
	 * @throws DOMException `InvalidAccessError` when the converted code is
	 *   neither 1000 nor in 3000–4999, as a browser does
	 */
	close(code: number = NORMAL_CLOSURE, reason: string = ''): void {
		if (this.close_throws) throw new Error('MockWebSocket: close failure');
		const converted = to_clamped_unsigned_short(code);
		if (converted !== NORMAL_CLOSURE && !(converted >= 3000 && converted <= 4999)) {
			throw new DOMException(
				`MockWebSocket: close code ${code} is neither 1000 nor in 3000-4999`,
				'InvalidAccessError'
			);
		}
		if (this.readyState >= MockWebSocket.CLOSING) return;
		this.close_code = converted;
		this.close_reason = reason;
		this.readyState = MockWebSocket.CLOSING;
	}

	/** The server accepts the connection: the socket is `OPEN`, then `open` fires. */
	fire_open(): void {
		this.readyState = MockWebSocket.OPEN;
		this.dispatch('open', new Event('open'));
	}

	/** The server sends a frame. */
	fire_message(data: string): void {
		this.dispatch('message', { data });
	}

	/**
	 * The connection closes: the socket is `CLOSED`, then `close` fires. The event is a
	 * plain object, since `CloseEvent` differs across environments, and its `wasClean` is
	 * true for code 1000 alone.
	 */
	fire_close(code: number = NORMAL_CLOSURE, reason: string = ''): void {
		this.readyState = MockWebSocket.CLOSED;
		this.dispatch('close', { code, reason, wasClean: code === NORMAL_CLOSURE });
	}

	fire_error(): void {
		this.dispatch('error', new Event('error'));
	}
}

/** What `install_mock_websocket` returns: the sockets constructed, and the way back. */
export interface MockWebSocketInstall {
	/** Every socket constructed since the install, oldest first. */
	readonly instances: Array<MockWebSocket>;
	/** Set to make the constructor throw, as a browser's does on a bad URL. */
	throw_on_construct: boolean;
	/** The socket constructed last; throws when none was. */
	last: () => MockWebSocket;
	/** Put back the `WebSocket` the install replaced. */
	restore: () => void;
}

/**
 * Swap a `MockWebSocket` class in as `globalThis.WebSocket` — call in a
 * `beforeEach` and `restore` in the `afterEach`. Each install records into
 * its own `instances`.
 */
export const install_mock_websocket = (): MockWebSocketInstall => {
	const original = globalThis.WebSocket;
	const install: MockWebSocketInstall = {
		instances: [],
		throw_on_construct: false,
		last: () => {
			const socket = install.instances.at(-1);
			if (!socket) throw new Error('install_mock_websocket: no WebSocket constructed');
			return socket;
		},
		restore: () => {
			globalThis.WebSocket = original;
		}
	};
	class InstalledMockWebSocket extends MockWebSocket {
		constructor(url: string | URL) {
			if (install.throw_on_construct) {
				throw new Error('install_mock_websocket: construct failure');
			}
			super(url);
			install.instances.push(this);
		}
	}
	globalThis.WebSocket = InstalledMockWebSocket as unknown as typeof globalThis.WebSocket;
	return install;
};
