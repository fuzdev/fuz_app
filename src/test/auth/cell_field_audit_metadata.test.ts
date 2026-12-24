/**
 * Tests for `CellFieldRemoveAuditMetadata`.
 *
 * @module
 */

import { assert, test } from 'vitest';
import { parse } from '@fuzdev/fuz_schema/schema.ts';

import { CellFieldRemoveAuditMetadata } from '#lib/auth/cell_field_audit_metadata.ts';

const SOURCE_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const TARGET_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

test('CellFieldRemoveAuditMetadata requires the removed target', () => {
	const metadata = { source_id: SOURCE_ID, name: 'link' };
	assert.isTrue(parse(CellFieldRemoveAuditMetadata, { ...metadata, target_id: TARGET_ID }).ok);

	const result = parse(CellFieldRemoveAuditMetadata, metadata);
	assert.ok(!result.ok);
	assert.deepStrictEqual(
		result.issues.map((issue) => issue.path),
		[['target_id']]
	);
});
