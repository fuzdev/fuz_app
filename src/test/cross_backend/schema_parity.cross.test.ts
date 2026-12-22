/**
 * Cross-backend schema-parity gate for fuz_app's own spine.
 *
 * fuz_app ships the canonical TS spine and the Rust spine is its twin;
 * the cross-backend suites already prove their wire behavior converges. This
 * gate proves their **database schema** converges too: it spawns both the TS
 * spine (Node) and the Rust `testing_spine_stub`, each over its own database
 * on one real Postgres server, via the dual-spawn
 * `global_setup_schema_parity.ts`, captures each backend's live
 * schema over the `_testing_schema_snapshot` RPC (TS introspects via
 * `query_schema_snapshot`, Rust via `fuz_db::query_schema_snapshot`), and
 * asserts **full** structural equality — failing loud with the specific drift.
 *
 * A second test asserts **migration-identity** parity over the
 * `_testing_migration_tracker` RPC: the two spines must record byte-identical
 * `schema_version` rows (namespace + name + sequence + checksum). The schema snapshot
 * excludes that tracker by design (provenance-agnostic), so this is the gate
 * that catches a migration-name or partitioning divergence — the gap that let
 * the visiones cutover break.
 *
 * Both backends migrate the same namespaces (auth + `fuz_cell` +
 * `fuz_facts`), so there are no excluded tables. The
 * snapshot captures `CREATE TYPE ... AS ENUM` types, so an enum's label-set /
 * ordering drift is a gated fact here, not invisible.
 *
 * Runs under the dual-spawn `cross_backend_parity` project, which it shares
 * with the action-manifest parity gate (`action_manifest_parity.cross.test.ts`)
 * — one TS-spine + Rust-stub spawn serves both. Opt-in (behind
 * `FUZ_TEST_CROSS_BACKEND=1`); both sides need a Postgres they can reach —
 * index definitions are compared as the engine renders them, so the TS spine
 * runs on Postgres here too, not on its in-memory default.
 * `npm run test:cross:parity` rebuilds the stub, creates both databases, and
 * empties the TS spine's before each run.
 *
 * @module
 */

import { describe, test } from 'vitest';

import { inject_parity_handles } from '#lib/testing/cross_backend/provided_context.ts';
import {
	capture_schema_snapshot,
	capture_migration_tracker
} from '#lib/testing/cross_backend/setup.ts';
import {
	assert_schema_snapshots_equal,
	assert_migration_trackers_equal
} from '#lib/testing/schema_parity.ts';

describe('cross-backend schema parity', () => {
	test('TS spine (node) and Rust spine_stub schemas match', async () => {
		const { a: ts, b: rust } = inject_parity_handles();
		const [ts_snapshot, rust_snapshot] = await Promise.all([
			capture_schema_snapshot(ts),
			capture_schema_snapshot(rust)
		]);
		assert_schema_snapshots_equal(ts_snapshot, rust_snapshot, { a: 'ts', b: 'rust' });
	});

	// The migration-identity gate the schema snapshot is blind to: the two
	// spines must record byte-identical `schema_version` rows (namespace + name
	// + sequence + checksum) so a consumer can swap TS↔Rust over one DB without
	// re-bootstrapping. A name rename or partitioning change that yields an
	// identical schema passes the snapshot test above but breaks the runner's
	// positional name-prefix check at boot — exactly the divergence
	// (`cell_v0` vs `full_cell_schema`) that crashed the 2026-06-23 visiones
	// cutover and that the snapshot gate (which excludes `schema_version`)
	// could not see.
	test('TS spine (node) and Rust spine_stub record identical migration identity', async () => {
		const { a: ts, b: rust } = inject_parity_handles();
		const [ts_tracker, rust_tracker] = await Promise.all([
			capture_migration_tracker(ts),
			capture_migration_tracker(rust)
		]);
		assert_migration_trackers_equal(ts_tracker, rust_tracker, { a: 'ts', b: 'rust' });
	});
});
