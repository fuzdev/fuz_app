import '../assert_dev_env.ts';

import type { BackendConfig } from './backend_config.ts';
import { spawn_backend } from './spawn_backend.ts';
import { bootstrap } from '../transports/bootstrap.ts';
import { create_fetch_transport } from '../transports/fetch_transport.ts';
import type { BootstrappedBackendHandle } from './setup.ts';

export interface BootstrapBackendOptions {
	/**
	 * Runs after the binary is up and before the keeper bootstrap — the one
	 * window in a backend's life where `POST {bootstrap_path}` still answers on
	 * the token, so probes of the bootstrap route itself go here.
	 */
	readonly before_bootstrap?: (config: BackendConfig) => Promise<void>;
}

/**
 * Spawn the test binary `config` describes, bootstrap its keeper, and return the
 * backend's handle with the keeper's transports, account, actor and cookies.
 *
 * The caller owns the backend and awaits the handle's `teardown`, which rejects
 * on an unclean shutdown (`BackendHandle.teardown`). The handle holds
 * functions, which vitest's `provide` refuses, so a `globalSetup` provides
 * `serialize_bootstrapped_handle(handle)`. `create_cross_backend_global_setup`
 * is that setup ready-made.
 *
 * @throws Error when the spawn fails (`spawn_backend`) or the backend refuses the
 *   bootstrap (`bootstrap`). A failed bootstrap, or a throw from
 *   `before_bootstrap`, tears the backend down before it is rethrown.
 */
export const bootstrap_backend = async (
	config: BackendConfig,
	options?: BootstrapBackendOptions
): Promise<BootstrappedBackendHandle> => {
	const handle = await spawn_backend(config);
	try {
		await options?.before_bootstrap?.(config);
		const keeper_transport = create_fetch_transport({ base_url: config.base_url });
		const keeper = await bootstrap({ transport: keeper_transport, config });
		return {
			...handle,
			keeper_transport,
			keeper_daemon_transport: create_fetch_transport({
				base_url: config.base_url,
				origin: null
			}),
			keeper_account: keeper.account,
			keeper_actor: keeper.actor,
			keeper_cookies: keeper.cookies
		};
	} catch (err) {
		// the bootstrap's error is the report; a teardown that also failed is
		// logged beside it rather than replacing it
		await handle.teardown().catch((teardown_error: unknown) => {
			console.error(teardown_error);
		});
		throw err;
	}
};
