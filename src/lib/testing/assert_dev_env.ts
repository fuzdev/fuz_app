/**
 * The production guard of the testing modules: importing it throws unless `DEV`
 * of `esm-env` is true. Every module under `testing/` imports it first, but for
 * `testing/cross_backend/make_cross_backend_project.ts`.
 *
 * `DEV` follows the bundler's `development` or `production` condition. With
 * neither it reads `NODE_ENV`, and an unset one counts as production, so a plain
 * Node script needs `NODE_ENV` set to import a testing module.
 *
 * @module
 */

import { DEV } from 'esm-env';

if (!DEV) {
	throw new Error(
		'fuz_app testing utilities must not be imported in production. ' +
			'These modules are intended for use in test files only.'
	);
}
