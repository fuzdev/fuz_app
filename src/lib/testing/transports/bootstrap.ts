import '../assert_dev_env.ts';

/**
 * The keeper bootstrap of a spawned test backend, over HTTP.
 *
 * A backend refuses a second bootstrap, so this runs once per backend, right after the spawn
 * (`bootstrap_backend` does both). The first `_testing_reset` wipes the keeper it returns, so
 * a test uses its fixture's (`BootstrappedBackendHandle`).
 *
 * @module
 */

import { parse, string, strip_object } from '@fuzdev/fuz_schema/schema.ts';

import { Uuid } from '../../primitive_schemas.ts';
import { format_issues } from '../../schema_issues.ts';

import type { BackendConfig } from '../cross_backend/backend_config.ts';
import type { FetchTransport } from './fetch_transport.ts';

/** The keys of `BootstrapOutput` (`auth/bootstrap_route_schema.ts`) read here. Others are stripped. */
const BootstrapResponse = strip_object({
	account: strip_object({ id: Uuid, username: string }),
	actor: strip_object({ id: Uuid })
});

export interface BootstrapOptions {
	/**
	 * The transport to the backend. Its jar holds the keeper's session cookie once `bootstrap`
	 * resolves, so later calls on it are authenticated as the keeper.
	 */
	readonly transport: FetchTransport;
	/**
	 * The backend's config, read for `name`, `bootstrap_path`, and the token, username and
	 * password in `bootstrap`. The token must already be in the file at `bootstrap.token_path`,
	 * where `spawn_backend` writes it.
	 */
	readonly config: BackendConfig;
}

/** The keeper `bootstrap` created. */
export interface BootstrapResult {
	/** The transport passed in, now carrying the keeper's session cookie. */
	readonly transport: FetchTransport;
	readonly account: { readonly id: Uuid; readonly username: string };
	readonly actor: { readonly id: Uuid };
	/**
	 * The transport's whole jar as `name=value` pairs (`FetchTransport.cookies`), for the
	 * `cookies` of a WebSocket or SSE transport.
	 */
	readonly cookies: ReadonlyArray<string>;
}

/**
 * `POST` the config's token, username and password to `bootstrap_path`, creating the keeper.
 *
 * @throws Error when the backend refuses, with the status and the body, or answers a 2xx
 *   whose JSON isn't the expected shape, with the body
 * @throws SyntaxError when a 2xx body isn't JSON
 */
export const bootstrap = async (options: BootstrapOptions): Promise<BootstrapResult> => {
	const { transport, config } = options;
	const response = await transport(config.bootstrap_path, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			token: config.bootstrap.token,
			username: config.bootstrap.username,
			password: config.bootstrap.password
		})
	});
	if (!response.ok) {
		const body = await response.text().catch(() => '<unreadable>');
		throw new Error(`bootstrap(${config.name}) failed: status=${response.status} body=${body}`);
	}
	const raw: unknown = await response.json();
	const parsed = parse(BootstrapResponse, raw);
	if (!parsed.ok) {
		throw new Error(
			`bootstrap(${config.name}) returned unexpected body: ${JSON.stringify(raw)} (${format_issues(
				parsed.issues
			)})`
		);
	}
	return {
		transport,
		account: parsed.value.account,
		actor: parsed.value.actor,
		cookies: transport.cookies()
	};
};
