/**
 * `npm run release:check` — exits `0` when fuz_app and fuz are checked out,
 * with nothing uncommitted, at the commits the last good `npm run test:cross`
 * tested here, and `1` with each reason otherwise
 * (`list_release_refusals`). It runs no test and changes nothing.
 *
 * @module
 */

import { existsSync, readFileSync } from 'node:fs';

import { FUZ_TEST_POSTGRES_URL_ENV } from '#lib/testing/db.ts';

import {
	CROSS_RUN_RECORD_PATH,
	list_release_refusals,
	read_checkouts,
	resolve_checkout_dirs
} from './cross_run_record.ts';

const checkouts = read_checkouts(resolve_checkout_dirs());
const refusals = list_release_refusals(
	existsSync(CROSS_RUN_RECORD_PATH) ? readFileSync(CROSS_RUN_RECORD_PATH, 'utf-8') : null,
	checkouts,
	process.env
);

console.log(
	refusals.length === 0
		? 'release:check: the cross-backend suites passed on these commits'
		: 'release:check: not cleared for release'
);
for (const [name, { commit, dir }] of Object.entries(checkouts)) {
	console.log(`  ${name.padEnd('fuz_app'.length)}  ${commit}  ${dir}`);
}
if (refusals.length > 0) {
	console.log(`\n${refusals.map((refusal) => `  - ${refusal}`).join('\n')}`);
	console.log(
		'\nWith both committed and pulled, run:\n' +
			`  ${FUZ_TEST_POSTGRES_URL_ENV}=postgres://… npm run test:cross`
	);
	process.exitCode = 1;
}
console.log(
	'\nNot covered: the full fault list (`npm run test:faults`), the suites on pglet, and files ' +
		'git ignores, such as a package copied into `node_modules` by hand.'
);
