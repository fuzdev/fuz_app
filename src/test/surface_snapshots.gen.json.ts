import type { Gen } from '@fuzdev/gro/gen.ts';

import {
	build_surface_snapshot,
	SURFACE_SNAPSHOT_NAMES,
	surface_snapshot_source
} from './surface_snapshots.ts';

/**
 * Writes `fixtures/surface/<name>.json` for each snapshot of
 * `surface_snapshots.ts`, so a change to the spine's surface is a diff to
 * review and an unintended one fails `gro gen --check`.
 *
 * @nodocs
 */
export const gen: Gen = () =>
	SURFACE_SNAPSHOT_NAMES.map((name) => ({
		filename: `./fixtures/surface/${name}.json`,
		content:
			JSON.stringify(build_surface_snapshot(surface_snapshot_source(name)), null, '\t') + '\n'
	}));
