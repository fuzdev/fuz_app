import '../assert_dev_env.ts';

/**
 * Cross-backend fact-serving parity suite: the per-reference (cell-scoped) read
 * model of `docs/security.md` §Fact Access Control over real HTTP, for
 * `server/serve_fact_route.ts` and its Rust twin, the `fuz_fact_serving`
 * routers.
 *
 * What it holds a backend to:
 *
 * - **cell-scoped admit** — anon reads a fact through a public referencing
 *   cell;
 * - **no leak through dedup** — A's private reference to bytes that B also
 *   publishes stays 404 for B and for anon. The two share one `fact` row, and
 *   access is decided on the `(cell, hash)` edge, never unioned;
 * - **masked 404** — a missing cell, a cell the caller can't view, a viewable
 *   cell without the hash, a hash with no row, and a row whose file is missing
 *   all answer a 404 with no body and no content type;
 * - **hardening headers** — a served fact carries `nosniff`, the sandboxing CSP
 *   and the private cache policy, whatever its content type;
 * - **no scripts or style sheets** — a fact stored with a script's or a style
 *   sheet's type is served as `text/plain`;
 * - **bare hash** — `GET /api/facts/:hash` is admin only: non-admin → 403,
 *   anonymous → 401;
 * - **URL bound to hash** — a row whose `external_url` is a well-formed `file:`
 *   URL naming another hash's file is a masked 404 on both routes;
 * - **anonymous downgrade** — on the cell-scoped route a multi-actor account
 *   (the route has no `acting`) and a scope-narrowed API token read what an
 *   anonymous caller reads, and are not refused.
 *
 * A non-admin's cell may reference only a fact its actor holds, so a fact one
 * references is put with that actor as its `holder`. The keeper is a global
 * admin, whom ref admission doesn't gate.
 *
 * Gated on `capabilities.fact_serving`, the bare-hash cases on
 * `fact_serving_admin_hash` as well. The missing-file case needs a backend that
 * serves external facts from disk, not by X-Accel.
 *
 * @module
 */

import { describe, assert } from 'vitest';
import { object } from '@fuzdev/fuz_schema/schema.ts';
import { fact_hash_bytes } from '@fuzdev/fuz_util/fact_hash.ts';
import { FactHashSchema } from '../../primitive_schemas.ts';

import { CellCreateOutput } from '../../auth/cell_action_specs.ts';
import {
	FACT_CACHE_CONTROL,
	FACT_CONTENT_SECURITY_POLICY,
	FACT_X_CONTENT_TYPE_OPTIONS
} from '../../server/fact_security_headers.ts';
import type { FetchTransport } from '../transports/fetch_transport.ts';
import { requires, test_if } from './capabilities.ts';
import { cross_rpc_call, expect_output } from './cross_rpc.ts';
import { mint_narrowed_api_token } from './narrowed_api_token.ts';
import { SPINE_RPC_PATH } from './spine_surface_constants.ts';
import type { RpcPathCapabilityGatedCrossSuiteOptions, SetupTest, TestFixture } from './setup.ts';

export interface FactServingCrossTestOptions extends RpcPathCapabilityGatedCrossSuiteOptions {
	/** A setup whose keeper has a second actor. Without it the multi-actor case is skipped. */
	readonly setup_test_multi_actor?: SetupTest;
}

/** A well-formed hash no case seeds a fact for. */
const UNRELATED_HASH = `blake3:${'0'.repeat(64)}`;
/** Nil UUID — a valid `Uuid` param that resolves to no cell. */
const NIL_UUID = '00000000-0000-0000-0000-000000000000';

/**
 * What a fact stored with each type is served as. A page can't run or apply a
 * `text/plain` response as a script or a style sheet, since every fact carries
 * `nosniff`.
 */
const SERVED_CONTENT_TYPES: ReadonlyArray<readonly [stored: string, served: string]> = [
	// every JavaScript MIME type of the MIME Sniffing standard
	['application/ecmascript', 'text/plain'],
	['application/javascript', 'text/plain'],
	['application/x-ecmascript', 'text/plain'],
	['application/x-javascript', 'text/plain'],
	['text/ecmascript', 'text/plain'],
	['text/javascript', 'text/plain'],
	['text/javascript1.0', 'text/plain'],
	['text/javascript1.1', 'text/plain'],
	['text/javascript1.2', 'text/plain'],
	['text/javascript1.3', 'text/plain'],
	['text/javascript1.4', 'text/plain'],
	['text/javascript1.5', 'text/plain'],
	['text/jscript', 'text/plain'],
	['text/livescript', 'text/plain'],
	['text/x-ecmascript', 'text/plain'],
	['text/x-javascript', 'text/plain'],
	['application/wasm', 'text/plain'],
	['text/css', 'text/plain'],
	// other spellings of the same types
	['Text/JavaScript', 'text/plain'],
	['text/javascript; charset=utf-8', 'text/plain'],
	['text/css;charset=utf-8', 'text/plain'],
	['\ttext/javascript ;', 'text/plain'],
	// Firefox ends a type at whitespace
	['text/javascript charset=utf-8', 'text/plain'],
	['text/css\t(x)', 'text/plain'],
	// a browser takes the first type of a list, or the last that parses
	['image/png, text/javascript', 'text/plain'],
	['text/css,', 'text/plain'],
	// types that only look alike, and data
	['text/typescript', 'text/typescript'],
	['text/javascript2', 'text/javascript2'],
	['image/png; name="text/css"', 'image/png; name="text/css"'],
	['application/json', 'application/json'],
	['text/xsl', 'text/xsl'],
	['image/svg+xml', 'image/svg+xml']
];

/** `_testing_put_fact`'s output, strict, so a backend answering an extra field or a malformed hash fails. */
const TestingPutFactOutput = object({ hash: FactHashSchema });

/** Input for `cross_put_fact` — `_testing_put_fact`'s params. */
export interface CrossPutFactInput {
	readonly content: string;
	readonly content_type?: string;
	/** The actor the put is on behalf of — recorded as a holder. Omit for a system put. */
	readonly holder?: string;
	/**
	 * Store an external row naming this URL, verbatim and with no bytes, instead
	 * of an embedded one.
	 */
	readonly external_url?: string;
}

/**
 * Seeds a fact with `_testing_put_fact`, as the daemon token: an embedded one,
 * or a bare external row when `external_url` is given. Content already stored
 * keeps its first `content_type` and `external_url`, and a `holder` is recorded
 * all the same.
 *
 * @returns the `blake3:` hash of `content`
 */
export const cross_put_fact = async (
	fixture: Pick<TestFixture, 'fresh_transport' | 'create_daemon_token_headers'>,
	rpc_path: string,
	input: CrossPutFactInput
): Promise<string> =>
	expect_output(
		await cross_rpc_call(
			// Origin-free transport — the daemon-token middleware discards the
			// credential when an `Origin` / `Referer` is present (browser
			// context), and cross-process `fixture.transport` auto-adds `Origin`.
			fixture.fresh_transport({ origin: null }),
			rpc_path,
			'_testing_put_fact',
			input,
			fixture.create_daemon_token_headers()
		),
		TestingPutFactOutput
	).hash;

const fact_get = async (
	transport: FetchTransport,
	path: string,
	headers: Record<string, string>
): Promise<{ status: number; content_type: string | null; text: string; headers: Headers }> => {
	const res = await transport(path, { method: 'GET', headers });
	return {
		status: res.status,
		content_type: res.headers.get('content-type'),
		text: await res.text(),
		headers: res.headers
	};
};

/** Asserts a served fact carries `nosniff`, the sandboxing CSP and the private cache policy. */
const assert_fact_headers = (headers: Headers, label: string): void => {
	assert.strictEqual(
		headers.get('x-content-type-options'),
		FACT_X_CONTENT_TYPE_OPTIONS,
		`${label}: X-Content-Type-Options`
	);
	assert.strictEqual(
		headers.get('content-security-policy'),
		FACT_CONTENT_SECURITY_POLICY,
		`${label}: Content-Security-Policy`
	);
	assert.strictEqual(headers.get('cache-control'), FACT_CACHE_CONTROL, `${label}: Cache-Control`);
};

/**
 * Assert a 404 is the masked one: no body and no content type, so the
 * response says nothing about which check refused it.
 */
const assert_masked_404 = (
	got: { status: number; content_type: string | null; text: string },
	label: string
): void => {
	assert.strictEqual(got.status, 404, `${label} did not 404`);
	assert.strictEqual(got.text, '', `${label}: a masked 404 has no body`);
	assert.isNull(got.content_type, `${label}: a masked 404 has no content type`);
};

export const describe_fact_serving_cross_tests = (options: FactServingCrossTestOptions): void => {
	const { setup_test, setup_test_multi_actor, capabilities } = options;
	const rpc_path = options.rpc_path ?? SPINE_RPC_PATH;

	type Fixture = Awaited<ReturnType<typeof setup_test>>;

	/** Seeds an embedded fact with no holder, so only an admin's cell may reference it. */
	const put_fact = (fixture: Fixture, content: string, content_type?: string): Promise<string> =>
		cross_put_fact(
			fixture,
			rpc_path,
			content_type === undefined ? { content } : { content, content_type }
		);

	/**
	 * Creates a cell whose `data` names `hash`, which makes it one of the cell's
	 * refs. An account with more than one actor has to pass `acting`.
	 */
	const create_cell_with_ref = async (
		transport: FetchTransport,
		headers: Record<string, string>,
		hash: string,
		visibility: 'public' | 'private',
		acting?: string
	): Promise<string> =>
		expect_output(
			await cross_rpc_call(
				transport,
				rpc_path,
				'cell_create',
				acting === undefined
					? { kind: 'doc', data: { cover: hash }, visibility }
					: { kind: 'doc', data: { cover: hash }, visibility, acting },
				headers
			),
			CellCreateOutput
		).cell.id;

	const cell_fact_path = (cell_id: string, hash: string): string =>
		`/api/cells/${cell_id}/facts/${hash}`;

	describe('fact serving parity (cell-scoped per-reference reads)', () => {
		test_if(
			requires(capabilities, ['fact_serving']),
			'cell-scoped admit: anon reads a fact through a public referencing cell',
			async () => {
				const fixture = await setup_test();
				const hash = await put_fact(fixture, 'public-fact-bytes', 'text/plain');
				const cell_id = await create_cell_with_ref(
					fixture.transport,
					fixture.create_session_headers(),
					hash,
					'public'
				);
				const anon = fixture.fresh_transport({ origin: null });
				const got = await fact_get(anon, cell_fact_path(cell_id, hash), {});
				assert.strictEqual(got.status, 200, `expected 200, body: ${got.text}`);
				assert.strictEqual(got.text, 'public-fact-bytes');
				// The served `Content-Type` echoes the seeded value on both backends.
				assert.strictEqual(got.content_type, 'text/plain', 'served content-type drifted');
				assert_fact_headers(got.headers, 'cell-scoped text/plain fact');
			}
		);

		test_if(
			requires(capabilities, ['fact_serving']),
			'a fact stored as a script or a style sheet is served as text/plain',
			async () => {
				const fixture = await setup_test();
				const hashes: Array<string> = [];
				for (const [stored] of SERVED_CONTENT_TYPES) {
					hashes.push(await put_fact(fixture, `typed bytes: ${stored}`, stored));
				}
				const created = expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						'cell_create',
						{ kind: 'doc', data: { hashes }, visibility: 'public' },
						fixture.create_session_headers()
					),
					CellCreateOutput
				);
				const anon = fixture.fresh_transport({ origin: null });
				const served: Array<readonly [string, string | null]> = [];
				for (const [i, [stored]] of SERVED_CONTENT_TYPES.entries()) {
					const path = cell_fact_path(created.cell.id, hashes[i]!);
					const got = await fact_get(anon, path, {});
					assert.strictEqual(got.status, 200, `${stored}: ${got.text}`);
					assert.strictEqual(got.text, `typed bytes: ${stored}`);
					assert_fact_headers(got.headers, stored);
					served.push([stored, got.content_type]);
				}
				assert.deepEqual(served, [...SERVED_CONTENT_TYPES]);
			}
		);

		test_if(
			requires(capabilities, ['fact_serving']),
			'cross-owner dedup does not leak: A’s private reference stays 404 while B publishes the same bytes',
			async () => {
				const fixture = await setup_test();
				const a = await fixture.create_account({ username: 'fact_owner_a' });
				const b = await fixture.create_account({ username: 'fact_owner_b' });
				// One fact, identical bytes put by both owners — deduped to a single
				// row, each owner a holder.
				const hash = await cross_put_fact(fixture, rpc_path, {
					content: 'shared-deduped-bytes',
					holder: a.actor.id
				});
				assert.strictEqual(
					await cross_put_fact(fixture, rpc_path, {
						content: 'shared-deduped-bytes',
						holder: b.actor.id
					}),
					hash
				);
				const t = fixture.fresh_transport();
				const a_cell = await create_cell_with_ref(t, a.create_session_headers(), hash, 'private');
				const b_cell = await create_cell_with_ref(t, b.create_session_headers(), hash, 'public');

				// B published it from a public cell → readable via B's cell (anon OK).
				const anon = fixture.fresh_transport({ origin: null });
				const via_b = await fact_get(anon, cell_fact_path(b_cell, hash), {});
				assert.strictEqual(
					via_b.status,
					200,
					`B's public cell should serve the fact: ${via_b.text}`
				);
				// Seeded without a content_type → both backends fall back to octet-stream.
				assert.strictEqual(
					via_b.content_type,
					'application/octet-stream',
					'no-content-type fact should serve as octet-stream'
				);
				assert_fact_headers(via_b.headers, 'octet-stream fact');

				// A's PRIVATE reference must NOT leak — to anon or to B — even though
				// the identical bytes are world-readable via B's public cell.
				const a_via_anon = await fact_get(anon, cell_fact_path(a_cell, hash), {});
				assert_masked_404(a_via_anon, "A's private reference read by anon");
				const a_via_b = await fact_get(t, cell_fact_path(a_cell, hash), b.create_session_headers());
				assert_masked_404(a_via_b, "A's private reference read by B");

				// A can read its own private cell's fact.
				const a_via_a = await fact_get(t, cell_fact_path(a_cell, hash), a.create_session_headers());
				assert.strictEqual(a_via_a.status, 200, 'A could not read its own private fact');
			}
		);

		test_if(
			requires(capabilities, ['fact_serving']),
			'unviewable private cell: a referenced and an unreferenced hash answer alike',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'fact_unviewable_owner' });
				const other = await fixture.create_account({ username: 'fact_unviewable_other' });
				const hash = await cross_put_fact(fixture, rpc_path, {
					content: 'unviewable-cell-bytes',
					holder: owner.actor.id
				});
				const t = fixture.fresh_transport();
				const cell_id = await create_cell_with_ref(
					t,
					owner.create_session_headers(),
					hash,
					'private'
				);
				const anon = fixture.fresh_transport({ origin: null });
				// the view check runs before the edge check, so a caller that can't
				// view the cell gets one answer whatever the cell references
				for (const [label, transport, headers] of [
					['anon', anon, {}],
					['non-viewer', t, other.create_session_headers()]
				] as const) {
					const referenced = await fact_get(transport, cell_fact_path(cell_id, hash), headers);
					const unreferenced = await fact_get(
						transport,
						cell_fact_path(cell_id, UNRELATED_HASH),
						headers
					);
					assert_masked_404(referenced, `${label}: referenced hash`);
					assert_masked_404(unreferenced, `${label}: unreferenced hash`);
					assert.strictEqual(
						unreferenced.content_type,
						referenced.content_type,
						`${label}: content type differs`
					);
				}
			}
		);

		test_if(
			requires(capabilities, ['fact_serving']),
			'404-mask: missing cell, missing edge, and edge-without-bytes all 404 alike',
			async () => {
				const fixture = await setup_test();
				const hash = await put_fact(fixture, '404-mask-bytes');
				const t = fixture.fresh_transport();
				const admin_headers = fixture.create_session_headers();

				// Missing cell → 404.
				const missing = await fact_get(t, cell_fact_path(NIL_UUID, hash), admin_headers);
				assert_masked_404(missing, 'missing cell');

				// A viewable (keeper-owned, public) cell that references a DIFFERENT
				// hash → 404 (missing cell→fact edge), even though the caller can view
				// the cell. The keeper is an admin, so its cell may name a hash that
				// was never stored.
				const unrelated_cell = await create_cell_with_ref(
					t,
					admin_headers,
					UNRELATED_HASH,
					'public'
				);
				const no_edge = await fact_get(t, cell_fact_path(unrelated_cell, hash), admin_headers);
				assert_masked_404(no_edge, 'cell without the edge');

				// Edge present but no `fact` row: the same cell DOES reference
				// `UNRELATED_HASH`, which was never seeded. Cell + edge + view all
				// pass, so this exercises the distinct serve-time "metadata missing"
				// 404 branch — masked identically to the authz 404s above.
				const edge_no_bytes = await fact_get(
					t,
					cell_fact_path(unrelated_cell, UNRELATED_HASH),
					admin_headers
				);
				assert_masked_404(edge_no_bytes, 'edge to an absent fact');
			}
		);

		/**
		 * Seed a row written past the store: a well-formed `file:` URL, but the
		 * address of another hash, so serving it would hand out that fact's bytes
		 * under this one's name.
		 */
		const put_foreign_url_fact = (fixture: Fixture, holder?: string): Promise<string> => {
			const other = 'ab' + 'cd'.repeat(31);
			return cross_put_fact(fixture, rpc_path, {
				content: 'row-with-a-foreign-url',
				content_type: 'text/plain',
				...(holder === undefined ? {} : { holder }),
				external_url: `file:${other.slice(0, 2)}/${other.slice(2)}`
			});
		};

		test_if(
			requires(capabilities, ['fact_serving']),
			"an external_url naming another fact's file is a masked 404 on the cell route",
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'fact_url_owner' });
				const hash = await put_foreign_url_fact(fixture, owner.actor.id);
				const cell_id = await create_cell_with_ref(
					fixture.fresh_transport(),
					owner.create_session_headers(),
					hash,
					'public'
				);

				const anon = fixture.fresh_transport({ origin: null });
				assert_masked_404(
					await fact_get(anon, cell_fact_path(cell_id, hash), {}),
					'foreign-url fact via a public cell'
				);
			}
		);

		test_if(
			requires(capabilities, ['fact_serving']),
			'an external fact whose disk file is missing is a masked 404',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'fact_missing_file_owner' });
				const content = 'external-row-whose-file-is-missing';
				const hex = fact_hash_bytes(new TextEncoder().encode(content)).slice('blake3:'.length);
				const hash = await cross_put_fact(fixture, rpc_path, {
					content,
					content_type: 'text/plain',
					holder: owner.actor.id,
					external_url: `file:${hex.slice(0, 2)}/${hex.slice(2)}`
				});
				assert.strictEqual(hash, `blake3:${hex}`);
				const cell_id = await create_cell_with_ref(
					fixture.fresh_transport(),
					owner.create_session_headers(),
					hash,
					'public'
				);

				const anon = fixture.fresh_transport({ origin: null });
				assert_masked_404(
					await fact_get(anon, cell_fact_path(cell_id, hash), {}),
					'external fact with no file on disk'
				);
			}
		);

		test_if(
			requires(capabilities, ['fact_serving', 'fact_serving_admin_hash']),
			"an external_url naming another fact's file is a masked 404 on the bare-hash route",
			async () => {
				const fixture = await setup_test();
				const hash = await put_foreign_url_fact(fixture);
				assert_masked_404(
					await fact_get(
						fixture.fresh_transport(),
						`/api/facts/${hash}`,
						fixture.create_session_headers()
					),
					'foreign-url fact by bare hash, as admin'
				);
			}
		);

		test_if(
			requires(capabilities, ['fact_serving', 'fact_serving_admin_hash']),
			'bare-hash route is admin-only',
			async () => {
				const fixture = await setup_test();
				const non_admin = await fixture.create_account({ username: 'fact_non_admin' });
				// stored as `text/html`, the type the hardening headers keep from
				// executing in the admin's session
				const hash = await put_fact(fixture, 'bare-hash-bytes', 'text/html');
				const t = fixture.fresh_transport();

				// keeper holds ROLE_ADMIN → 200 + the actual bytes, hardened.
				const as_admin = await fact_get(t, `/api/facts/${hash}`, fixture.create_session_headers());
				assert.strictEqual(as_admin.status, 200, `admin bare-hash read failed: ${as_admin.text}`);
				assert.strictEqual(as_admin.text, 'bare-hash-bytes', 'bare-hash route served wrong bytes');
				assert.strictEqual(as_admin.content_type, 'text/html', 'served content-type drifted');
				assert_fact_headers(as_admin.headers, 'bare-hash text/html fact');

				// non-admin → 403.
				const as_non_admin = await fact_get(
					t,
					`/api/facts/${hash}`,
					non_admin.create_session_headers()
				);
				assert.strictEqual(as_non_admin.status, 403, 'non-admin reached the bare-hash route');

				// anonymous → 401.
				const anon = fixture.fresh_transport({ origin: null });
				const as_anon = await fact_get(anon, `/api/facts/${hash}`, {});
				assert.strictEqual(as_anon.status, 401, 'anon reached the bare-hash route');
			}
		);

		// A narrowed token reaches no non-RPC surface; on this anonymous-admitting
		// route it is downgraded to anonymous rather than refused (a 403 would
		// enforce nothing — the holder drops the header). So the owner's narrowed
		// token reads exactly what an anonymous caller reads: its private fact
		// 404s, a public cell still serves. The owner's full-scope bearer reading
		// the private fact pins that the 404 is the scope, not the bearer.
		test_if(
			requires(capabilities, ['fact_serving']),
			'narrowed api token is treated as anonymous on the cell-scoped route',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'fact_narrowed_owner' });
				const hash = await cross_put_fact(fixture, rpc_path, {
					content: 'narrowed-token-bytes',
					holder: owner.actor.id
				});
				const t = fixture.fresh_transport();
				const session = owner.create_session_headers();
				const private_cell = await create_cell_with_ref(t, session, hash, 'private');
				const public_cell = await create_cell_with_ref(t, session, hash, 'public');
				const token = await mint_narrowed_api_token({
					app: fixture.transport,
					rpc_path,
					session_headers: session,
					methods: ['cell_get']
				});
				// no `Origin` — a bearer in a browser context is discarded
				const bare = fixture.fresh_transport({ origin: null });
				const narrowed = { authorization: `Bearer ${token}` };

				const full = await fact_get(
					bare,
					cell_fact_path(private_cell, hash),
					owner.create_bearer_headers()
				);
				assert.strictEqual(full.status, 200, `full-scope bearer read failed: ${full.text}`);

				const anon_private = await fact_get(bare, cell_fact_path(private_cell, hash), {});
				const narrowed_private = await fact_get(bare, cell_fact_path(private_cell, hash), narrowed);
				assert_masked_404(anon_private, 'anon read of a private fact');
				assert_masked_404(narrowed_private, 'narrowed-token read of a private fact');

				const narrowed_public = await fact_get(bare, cell_fact_path(public_cell, hash), narrowed);
				assert.strictEqual(narrowed_public.status, 200, 'narrowed token refused a public cell');
				assert.strictEqual(narrowed_public.text, 'narrowed-token-bytes');
			}
		);

		// The single-actor owner in the cross-owner case reads its own private fact.
		// A multi-actor one can't, since the route has no `acting`.
		test_if(
			requires(capabilities, ['fact_serving'], setup_test_multi_actor !== undefined),
			'multi-actor caller is treated as anonymous (public-only) on the cell-scoped route',
			async () => {
				const fixture = await setup_test_multi_actor!();
				assert.ok(fixture.extra_actors.length >= 1, 'multi-actor setup seeded no second actor');

				const t = fixture.fresh_transport();
				const keeper = fixture.create_session_headers();
				const acting = fixture.actor.id; // the keeper's bootstrap actor

				const hash = await put_fact(fixture, 'multi-actor-bytes');
				const private_cell = await create_cell_with_ref(t, keeper, hash, 'private', acting);
				const public_cell = await create_cell_with_ref(t, keeper, hash, 'public', acting);

				const own_private = await fact_get(t, cell_fact_path(private_cell, hash), keeper);
				assert_masked_404(own_private, "multi-actor owner's private read");

				const via_public = await fact_get(t, cell_fact_path(public_cell, hash), keeper);
				assert.strictEqual(via_public.status, 200, 'multi-actor caller blocked from a public cell');
				assert.strictEqual(via_public.text, 'multi-actor-bytes');
			}
		);
	});
};
