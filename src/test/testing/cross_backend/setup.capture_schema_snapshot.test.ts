/**
 * `capture_schema_snapshot` holds the backend's answer to `SchemaSnapshot`: a
 * malformed one fails the capture, where the diff would read a field both
 * answers lack as equal.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';

import {
	capture_schema_snapshot,
	type ReconstructedBootstrappedBackendHandle
} from '#lib/testing/cross_backend/setup.ts';

/** The parts of a handle a capture reads, over a transport that answers `result`. */
const create_answering_handle = (result: unknown): ReconstructedBootstrappedBackendHandle =>
	({
		config: { name: 'stub', rpc_path: '/api/rpc' },
		daemon_token: 'token',
		keeper_daemon_transport: () => Promise.resolve(Response.json({ jsonrpc: '2.0', id: 1, result }))
	}) as unknown as ReconstructedBootstrappedBackendHandle;

describe('capture_schema_snapshot', () => {
	test('returns the snapshot', async () => {
		const snapshot = { tables: {}, sequences: { a_id_seq: { data_type: 'bigint' } }, enums: {} };
		assert.deepStrictEqual(
			await capture_schema_snapshot(create_answering_handle(snapshot)),
			snapshot
		);
	});

	test('rejects a snapshot missing a field', async () => {
		await assert_rejects(
			() => capture_schema_snapshot(create_answering_handle({ tables: {}, sequences: {} })),
			/^_testing_schema_snapshot: the answer fails its schema:\nenums: /
		);
	});
});
