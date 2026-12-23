/**
 * Every committed surface, the generated snapshots (`surface_snapshots.ts`) and
 * `common_routes`, which is edited by hand: `http/common_routes.ts` and
 * `server/serve_fact_route.ts` import `node:` modules, which a genfile can't
 * load in gro's box.
 *
 * @module
 */

import { readFileSync } from 'node:fs';
import { assert } from 'vitest';
import { Logger } from '@fuzdev/fuz_util/log.ts';

import {
	create_health_route_spec,
	create_ready_route_spec,
	create_server_status_route_spec
} from '#lib/http/common_routes.ts';
import type { AppSurfaceRpcMethod } from '#lib/http/surface.ts';
import {
	create_serve_cell_fact_route_spec,
	create_serve_fact_route_spec
} from '#lib/server/serve_fact_route.ts';

import {
	SURFACE_SNAPSHOT_NAMES,
	surface_snapshot_source,
	type SurfaceSnapshot,
	type SurfaceSnapshotName,
	type SurfaceSnapshotSource
} from './surface_snapshots.ts';

/** The directory of the surface snapshots. */
export const SURFACE_FIXTURES_URL = new URL('./fixtures/surface/', import.meta.url);

/** A committed surface's name, its file's without `.json`. */
export type CommittedSurfaceName = SurfaceSnapshotName | 'common_routes';

/** Every committed surface's name. */
export const COMMITTED_SURFACE_NAMES: ReadonlyArray<CommittedSurfaceName> = [
	...SURFACE_SNAPSHOT_NAMES,
	'common_routes'
];

/** The live specs behind a committed surface. */
export const committed_surface_source = (name: CommittedSurfaceName): SurfaceSnapshotSource => {
	if (name !== 'common_routes') return surface_snapshot_source(name);
	const log = new Logger('test', { level: 'off' });
	return {
		routes: [
			create_health_route_spec(),
			create_ready_route_spec({ expected: { schema_version: ['name'] } }),
			create_server_status_route_spec({ version: '0.0.0', get_uptime_ms: () => 0 }),
			create_serve_cell_fact_route_spec({ facts_dir: '/facts', log }),
			create_serve_fact_route_spec({ facts_dir: '/facts', log })
		]
	};
};

/** Reads a committed surface. */
export const read_surface_snapshot = (name: CommittedSurfaceName): SurfaceSnapshot =>
	JSON.parse(readFileSync(new URL(`${name}.json`, SURFACE_FIXTURES_URL), 'utf8'));

/** A committed snapshot's entry for one action. */
export const read_surface_method = (
	name: SurfaceSnapshotName,
	method: string
): AppSurfaceRpcMethod => {
	const entry = read_surface_snapshot(name).methods?.find((m) => m.name === method);
	assert.ok(entry, `no '${method}' in the ${name} snapshot`);
	return entry;
};
