/**
 * The spine's surface, held to the files committed in `fixtures/surface/`. A
 * failure here is either a mistake or an intended change: run `gro gen` and
 * review the diff. `common_routes.json` is edited by hand
 * (`surface_test_helpers.ts`).
 *
 * @module
 */

import { readdirSync } from 'node:fs';
import { describe, test, assert } from 'vitest';

import { all_fuz_auth_action_spec_registries } from '#lib/auth/all_action_spec_registries.ts';

import {
	build_surface_snapshot,
	SURFACE_SNAPSHOT_NAMES,
	surface_snapshot_source
} from './surface_snapshots.ts';
import {
	COMMITTED_SURFACE_NAMES,
	committed_surface_source,
	read_surface_snapshot,
	SURFACE_FIXTURES_URL
} from './surface_test_helpers.ts';

describe('surface snapshots', () => {
	for (const name of COMMITTED_SURFACE_NAMES) {
		test(`${name} is the committed snapshot`, () => {
			const live = build_surface_snapshot(committed_surface_source(name));
			const committed = read_surface_snapshot(name);
			const update = name === 'common_routes' ? 'edit its file' : 'run `gro gen`';
			const message = `the ${name} surface changed: ${update}, then review the diff`;
			assert.deepStrictEqual(live, committed, message);
			// key order too, which the served surface keeps
			assert.strictEqual(JSON.stringify(live), JSON.stringify(committed), message);
		}, 30_000);
	}

	test('every file is a committed surface', () => {
		assert.deepStrictEqual(
			readdirSync(SURFACE_FIXTURES_URL).sort(),
			COMMITTED_SURFACE_NAMES.map((name) => `${name}.json`).sort()
		);
	});

	test('every action registry has a snapshot', () => {
		const snapshotted = SURFACE_SNAPSHOT_NAMES.map((name) => surface_snapshot_source(name).actions);
		for (const { name, specs } of all_fuz_auth_action_spec_registries) {
			assert.include(snapshotted, specs, `the ${name} registry has no snapshot`);
		}
	});
});
