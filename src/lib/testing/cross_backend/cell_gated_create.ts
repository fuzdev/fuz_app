import '../assert_dev_env.ts';

/**
 * Cross-backend parity suite for the **parent-aware cell-creation authorizer**
 * (`CellCreateAuthorize`) — the directory model.
 *
 * The authorizer adds no method, column, or wire shape, so the schema-snapshot
 * and action-manifest parity gates are **blind** to a TS↔Rust authorizer
 * divergence (the authorizer in the wrong phase, a different deny shape, the
 * 404/403 split). This behavioral cross case is the only gate that catches
 * one — proven *here in fuz_app*, against both reference spines.
 *
 * Both spines mount the same directory-model policy (the TS spine binary via
 * `test_cell_gated_create_authorize`, the Rust `testing_spine_stub` via
 * `TestCellGatedCreateAuthorize`): admin bypasses; a non-admin creating a
 * `kind: 'space'` **root** is denied (admin-only); under a space or a post
 * only the listed edges are allowed, to a `participant`; plain parentless
 * creates stay open. The suite asserts all spines agree on:
 *
 * - **root-create admin-only** — a non-admin `space` root → **403**
 *   `cell_create_forbidden`; admin → succeeds.
 * - **a contribution gated by its edge** — under a public space, an
 *   unauthorized stranger → **403**; a `participant` → succeeds, at the
 *   author's visibility; a kind the edge doesn't list →
 *   **403**.
 * - **404 on a hidden parent vs 403 on a visible one** — a contribution under a
 *   **private** space the caller can't view → **404** `cell_not_found` (the
 *   parent is masked); under a **public** space → **403** (you see it, you
 *   can't contribute).
 * - **a deep contribution** — a comment under a post records the space as
 *   its governing root, and a stranger who views the public post is refused
 *   the comment edge → **403** `cell_create_forbidden`.
 * - **a soft-deleted root refuses contributions** — soft delete doesn't
 *   cascade, so a live post can sit under a deleted space; a comment under it
 *   → **404** `cell_not_found`, the same shape as a missing parent (the
 *   authorizer never sees a root id without its data).
 *
 * Gated on `capabilities.cell_gated_create` — `true` only on the reference
 * spine binaries that mount the policy, so it skips for generic consumers and
 * the in-process default app (the authorizer hook's in-process coverage is the
 * standalone `auth/cell_create_authorize.db.test.ts`).
 *
 * @module
 */

import { describe, assert } from 'vitest';

import { CellCreateOutput } from '../../auth/cell_action_specs.ts';
import { requires, test_if } from './capabilities.ts';
import { cross_rpc_call, error_reason, expect_output } from './cross_rpc.ts';
import type { RpcPathCapabilityGatedCrossSuiteOptions } from './setup.ts';
import { SPINE_RPC_PATH } from './spine_surface_constants.ts';
import { PARTICIPATION_ROLE, SPACE_CELL_KIND } from './test_cell_gated_create_authorize.ts';

export const describe_cell_gated_create_cross_tests = (
	options: RpcPathCapabilityGatedCrossSuiteOptions
): void => {
	const { setup_test, capabilities } = options;
	const rpc_path = options.rpc_path ?? SPINE_RPC_PATH;

	describe('cell_gated_create authorizer parity (directory model)', () => {
		test_if(
			requires(capabilities, ['cell_gated_create']),
			'a non-admin is denied a `space` root (admin-only), admin succeeds',
			async () => {
				const fixture = await setup_test();
				const stranger = await fixture.create_account({ username: 'space_stranger' });
				const denied = await cross_rpc_call(
					fixture.transport,
					rpc_path,
					'cell_create',
					{ kind: SPACE_CELL_KIND, data: {} },
					stranger.create_session_headers()
				);
				assert.ok(!denied.ok, 'a non-admin must not create a space root');
				assert.strictEqual(error_reason(denied), 'cell_create_forbidden');
				assert.strictEqual(denied.status, 403);

				const space = expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_create',
						{ kind: SPACE_CELL_KIND, data: {}, visibility: 'public' },
						fixture.create_session_headers()
					),
					CellCreateOutput
				);
				assert.strictEqual(space.cell.kind, SPACE_CELL_KIND, 'admin creates the space root');
				assert.strictEqual(space.cell.parent_id, null, 'a root is parentless');
				assert.strictEqual(space.cell.root_id, null, 'a root has no governing root');
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			'a contribution under a public space: unauthorized → 403, participant → allowed',
			async () => {
				const fixture = await setup_test();
				const space = expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_create',
						{ kind: SPACE_CELL_KIND, data: {}, visibility: 'public' },
						fixture.create_session_headers()
					),
					CellCreateOutput
				);

				// A non-participant sees the public space but can't contribute → 403.
				const stranger = await fixture.create_account({ username: 'post_stranger' });
				const forbidden = await cross_rpc_call(
					fixture.transport,
					rpc_path,
					'cell_create',
					{ kind: 'post', data: {}, parent_id: space.cell.id },
					stranger.create_session_headers()
				);
				assert.ok(!forbidden.ok, 'a non-participant must not post in the space');
				assert.strictEqual(error_reason(forbidden), 'cell_create_forbidden');
				assert.strictEqual(forbidden.status, 403);

				// A participant may post; the contribution carries the directory edges.
				const participant = await fixture.create_account({
					username: 'post_participant',
					roles: [PARTICIPATION_ROLE]
				});
				const post = expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_create',
						{ kind: 'post', data: {}, parent_id: space.cell.id },
						participant.create_session_headers()
					),
					CellCreateOutput
				);
				assert.strictEqual(post.cell.parent_id, space.cell.id, 'parent edge set');
				assert.strictEqual(post.cell.root_id, space.cell.id, 'root resolved to the space');
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			'an allowed contribution is born at its visibility; an unlisted kind under a space is denied',
			async () => {
				const fixture = await setup_test();
				const space = expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_create',
						{ kind: SPACE_CELL_KIND, data: {}, visibility: 'public' },
						fixture.create_session_headers()
					),
					CellCreateOutput
				);
				const participant = await fixture.create_account({
					username: 'edge_participant',
					roles: [PARTICIPATION_ROLE]
				});
				for (const kind of ['post', 'react']) {
					const created = expect_output(
						await cross_rpc_call(
							fixture.transport,
							rpc_path,
							'cell_create',
							{ kind, data: {}, parent_id: space.cell.id, visibility: 'public' },
							participant.create_session_headers()
						),
						CellCreateOutput
					);
					assert.strictEqual(created.cell.visibility, 'public', `${kind}: the author's visibility`);
				}
				// `comment` is an edge under a post, not under a space
				const unlisted = await cross_rpc_call(
					fixture.transport,
					rpc_path,
					'cell_create',
					{ kind: 'comment', data: {}, parent_id: space.cell.id },
					participant.create_session_headers()
				);
				assert.strictEqual(error_reason(unlisted), 'cell_create_forbidden');
				assert.strictEqual(unlisted.status, 403);
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			'a contribution under a hidden (private) space is 404-masked (not 403)',
			async () => {
				const fixture = await setup_test();
				// A private space — only admin/owner can view it.
				const space = expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_create',
						{ kind: SPACE_CELL_KIND, data: {}, visibility: 'private' },
						fixture.create_session_headers()
					),
					CellCreateOutput
				);
				const stranger = await fixture.create_account({ username: 'hidden_stranger' });
				const masked = await cross_rpc_call(
					fixture.transport,
					rpc_path,
					'cell_create',
					{ kind: 'post', data: {}, parent_id: space.cell.id },
					stranger.create_session_headers()
				);
				assert.ok(!masked.ok, 'a stranger must not contribute under a hidden space');
				assert.strictEqual(
					error_reason(masked),
					'cell_not_found',
					'a hidden parent 404-masks the attempt (never reveals it exists)'
				);
				assert.strictEqual(masked.status, 404);
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			'a deep contribution (comment under a post) records the governing root and is gated by its parent',
			async () => {
				const fixture = await setup_test();
				const space = expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_create',
						{ kind: SPACE_CELL_KIND, data: {}, visibility: 'public' },
						fixture.create_session_headers()
					),
					CellCreateOutput
				);
				const participant = await fixture.create_account({
					username: 'deep_participant',
					roles: [PARTICIPATION_ROLE]
				});

				// A post lives directly under the space — the shallow case
				// (`root_id === parent_id`). It is public, so a stranger views it
				// and the comment edge's gate, not the view check, refuses one below.
				const post = expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_create',
						{ kind: 'post', data: {}, parent_id: space.cell.id, visibility: 'public' },
						participant.create_session_headers()
					),
					CellCreateOutput
				);
				assert.strictEqual(post.cell.root_id, space.cell.id, 'a post roots at the space');

				// A comment lives under the post — the DEEP case. Here
				// `root_id !== parent_id`, so the handler reads the governing root
				// (the space) for its liveness *through* the post (the separate in-tx
				// root read), and the authorizer gates the `post → comment` edge.
				const comment = expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_create',
						{ kind: 'comment', data: {}, parent_id: post.cell.id },
						participant.create_session_headers()
					),
					CellCreateOutput
				);
				assert.strictEqual(
					comment.cell.parent_id,
					post.cell.id,
					'the immediate parent is the post'
				);
				assert.strictEqual(
					comment.cell.root_id,
					space.cell.id,
					'the governing root resolves to the space (deep read through the post), not the post'
				);
				// a non-participant viewer of the post is refused the edge
				const stranger = await fixture.create_account({ username: 'deep_stranger' });
				const denied = await cross_rpc_call(
					fixture.transport,
					rpc_path,
					'cell_create',
					{ kind: 'comment', data: {}, parent_id: comment.cell.parent_id },
					stranger.create_session_headers()
				);
				assert.ok(!denied.ok, 'a stranger must not comment');
				assert.strictEqual(denied.status, 403);
				assert.strictEqual(error_reason(denied), 'cell_create_forbidden');
			}
		);

		test_if(
			requires(capabilities, ['cell_gated_create']),
			'a contribution under a soft-deleted root is 404 cell_not_found (the missing-parent shape)',
			async () => {
				const fixture = await setup_test();
				const admin_headers = fixture.create_session_headers();
				const space = expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_create',
						{ kind: SPACE_CELL_KIND, data: {}, visibility: 'public' },
						admin_headers
					),
					CellCreateOutput
				);
				const participant = await fixture.create_account({
					username: 'tombstone_participant',
					roles: [PARTICIPATION_ROLE]
				});
				const participant_headers = participant.create_session_headers();
				const post = expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_create',
						{ kind: 'post', data: {}, parent_id: space.cell.id },
						participant_headers
					),
					CellCreateOutput
				);
				// Soft delete doesn't cascade: the post stays live (and viewable by
				// its author) under the tombstoned space.
				const deleted = await cross_rpc_call(
					fixture.transport,
					rpc_path,
					'cell_delete',
					{ cell_id: space.cell.id },
					admin_headers
				);
				assert.ok(deleted.ok, `cell_delete failed: ${JSON.stringify(deleted.error)}`);

				const refused = await cross_rpc_call(
					fixture.transport,
					rpc_path,
					'cell_create',
					{ kind: 'comment', data: {}, parent_id: post.cell.id },
					participant_headers
				);
				assert.ok(!refused.ok, 'a contribution under a deleted root must be refused');
				assert.strictEqual(error_reason(refused), 'cell_not_found');
				assert.strictEqual(refused.status, 404);
				// Byte-identical to the missing-parent refusal.
				const missing_parent = await cross_rpc_call(
					fixture.transport,
					rpc_path,
					'cell_create',
					{ kind: 'comment', data: {}, parent_id: '00000000-0000-4000-8000-000000000000' },
					participant_headers
				);
				assert.deepStrictEqual(refused.error, missing_parent.error);
			}
		);
	});
};
