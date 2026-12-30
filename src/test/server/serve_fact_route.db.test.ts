/**
 * Cell-scoped, per-reference fact serving.
 *
 * Two routes:
 *
 * - `GET /api/cells/:cell_id/facts/:hash` — the per-reference read. A fact
 *   is viewable through a named cell iff the caller views the cell
 *   AND `cell.refs` includes the hash — scoped to *that* reference, never unioned
 *   across the fact's other referrers. 404 masks an unviewable cell, a
 *   missing cell, and a missing cell→fact edge identically.
 * - `GET /api/facts/:hash` — the bare-hash read, **admin only**. Non-admin
 *   callers are rejected at the auth phase; admins serve the bytes.
 *
 * Coverage:
 * - malformed hash / cell_id param → 400 (`invalid_route_params`)
 * - well-formed but absent cell / hash → 404
 * - embedded fact via a viewable public cell → 200 + bytes
 * - served fact carries the untrusted-content hardening headers
 *   (`X-Content-Type-Options: nosniff` + `Content-Security-Policy`) and no
 *   forced `Content-Disposition`
 * - embedded fact via a private cell → owner 200, anon/non-owner 404
 * - cell the caller can view but which doesn't reference the hash → 404
 *   (missing edge mask)
 * - bare-hash endpoint: anon → 401, non-admin → 403, admin → 200
 * - **cross-owner dedup does not leak**: A's private cell + B's public cell
 *   reference identical bytes (one fact row); B's viewer reads via B's cell,
 *   but cannot reach A's reference, and the bare-hash endpoint admits no
 *   non-admin via B's public cell to A's bytes.
 * - a disk-backed fact streams from the facts dir; a row whose `external_url`
 *   names **another fact's file** is a 404 (the URL must address its own hash),
 *   so a private fact's bytes never serve under a public cell's hash
 * - a disk fact whose file is gone → 404 with an empty body; one whose file
 *   can't be opened → 500 `internal_error` (both before any 200 is committed,
 *   twin of the Rust `fuz_fact_serving` disk branch); HEAD answers the same
 *   statuses and leaves no handle on the file
 * - **soft-deleted (tombstoned) actor in the public-read resolution**: a
 *   1-active-+-1-tombstone reader resolves as the owner (the tombstone is
 *   excluded from the active-actor count), and a tombstoned-only reader
 *   resolves anonymous — never the deleted actor (the A6 latent multi-actor
 *   hazard, twin of the Rust `public_request_context.rs` PG suite)
 *
 * @module
 */

import { test, assert } from 'vitest';
import { chmod, mkdtemp, readdir, readlink, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Db } from '#lib/db/db.ts';
import { PgFactStore } from '#lib/db/fact_store.ts';
import type { FactHash } from '@fuzdev/fuz_util/hash_schemas.ts';
import { ERROR_INVALID_QUERY_PARAMS, ERROR_INVALID_ROUTE_PARAMS } from '#lib/http/error_schemas.ts';
import { ROLE_ADMIN } from '#lib/auth/role_schema.ts';
import type { TestApp } from '#lib/testing/test_app.ts';
import { TEST_ORIGIN } from '#lib/testing/test_origin.ts';
import { create_test_extra_actor, soft_delete_test_actor } from '#lib/testing/db_entities.ts';
import { create_cell_test_app, create_cell } from '../auth/cell_test_helpers.ts';
import { query_put_fact } from '#lib/db/fact_queries.ts';
import { query_put_fact_holder } from '#lib/db/fact_holder_queries.ts';
import { fact_hash_bytes } from '@fuzdev/fuz_util/fact_hash.ts';
import { create_node_runtime } from '#lib/runtime/node.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';
import { describe_db } from '../cell_db_fixture.ts';
import { expect_logged_error } from '#lib/testing/logged_errors.ts';

const PUBLIC_HEADERS = { host: 'localhost:5173', origin: TEST_ORIGIN };

/** A well-formed hash no seeded cell references. */
const UNREFERENCED_HASH = `blake3:${'0'.repeat(64)}`;

const encode = (s: string): Uint8Array => new TextEncoder().encode(s);

/** GET `/api/cells/:cell_id/facts/:hash` — the per-reference read. */
const get_cell_fact = (
	app: TestApp,
	cell_id: string,
	hash: string,
	headers?: Record<string, string>
) =>
	app.app.request(`/api/cells/${cell_id}/facts/${hash}`, {
		method: 'GET',
		headers: { ...PUBLIC_HEADERS, ...headers }
	});

/** HEAD `/api/cells/:cell_id/facts/:hash` — Hono runs the GET handler and drops the body. */
const head_cell_fact = (app: TestApp, cell_id: string, hash: string) =>
	app.app.request(`/api/cells/${cell_id}/facts/${hash}`, {
		method: 'HEAD',
		headers: PUBLIC_HEADERS
	});

/**
 * Count this process's open file descriptors on `path`, read from
 * `/proc/self/fd` — `null` where that isn't available (non-Linux).
 */
const count_open_fds = async (path: string): Promise<number | null> => {
	let fds: Array<string>;
	try {
		fds = await readdir('/proc/self/fd');
	} catch {
		return null;
	}
	// fd links name the resolved path, so a symlinked tmpdir still matches
	const target = await realpath(path);
	let count = 0;
	for (const fd of fds) {
		try {
			if ((await readlink(join('/proc/self/fd', fd))) === target) count++;
		} catch {
			// the fd closed while listing
		}
	}
	return count;
};

/** GET `/api/facts/:hash` — the bare-hash (admin-only) read. */
const get_bare_fact = (app: TestApp, hash: string, headers?: Record<string, string>) =>
	app.app.request(`/api/facts/${hash}`, {
		method: 'GET',
		headers: { ...PUBLIC_HEADERS, ...headers }
	});

describe_db('serve_fact_route', (get_db) => {
	/**
	 * Store embedded bytes directly in the test DB and return the hash. `holder`
	 * is the actor the put records as holding the bytes — the non-admin owner
	 * whose cell will reference them (`null` for a system put).
	 */
	const put_embedded = (
		bytes: Uint8Array,
		content_type: string,
		holder: Uuid | null
	): Promise<FactHash> =>
		new PgFactStore({ deps: { db: get_db() } }).put(bytes, { content_type, holder });

	test('malformed hash param → 400', async () => {
		const app = await create_cell_test_app(get_db);
		const cell = await create_cell(app, { kind: 'image', data: {}, visibility: 'public' });
		const res = await get_cell_fact(app, cell.id, 'not-a-blake3-hash');
		assert.strictEqual(res.status, 400);
		const body = (await res.json()) as { error?: string };
		assert.strictEqual(body.error, ERROR_INVALID_ROUTE_PARAMS);
	});

	test('malformed cell_id param → 400', async () => {
		const app = await create_cell_test_app(get_db);
		const hash = `blake3:${'a'.repeat(64)}`;
		const res = await get_cell_fact(app, 'not-a-uuid', hash);
		assert.strictEqual(res.status, 400);
		const body = (await res.json()) as { error?: string };
		assert.strictEqual(body.error, ERROR_INVALID_ROUTE_PARAMS);
	});

	test('absent cell → 404', async () => {
		const app = await create_cell_test_app(get_db);
		const absent_cell = '00000000-0000-4000-8000-000000000000';
		const hash = `blake3:${'a'.repeat(64)}`;
		const res = await get_cell_fact(app, absent_cell, hash);
		assert.strictEqual(res.status, 404);
	});

	test('viewable cell that does not reference the hash → 404 (missing-edge mask)', async () => {
		const app = await create_cell_test_app(get_db);
		// A public cell exists, and the fact bytes exist — but the cell does
		// not reference this hash. A caller naming this (cell, hash) pair must
		// get 404, never "the fact exists elsewhere".
		const hash = await put_embedded(encode('unreferenced bytes'), 'text/plain', null);
		const cell = await create_cell(app, {
			kind: 'note',
			data: { text: 'no refs' },
			visibility: 'public'
		});

		const res = await get_cell_fact(app, cell.id, hash); // anonymous
		assert.strictEqual(res.status, 404);
	});

	test('embedded fact via a viewable public cell → anonymous 200 + bytes', async () => {
		const app = await create_cell_test_app(get_db);
		const owner = await app.create_account({ username: 'fact_pub_owner' });
		const bytes = encode('public cover bytes');
		const hash = await put_embedded(bytes, 'text/plain', owner.actor.id);
		const cell = await create_cell(app, {
			kind: 'image',
			data: { cover: hash },
			visibility: 'public',
			headers: owner.create_session_headers()
		});

		const res = await get_cell_fact(app, cell.id, hash); // anonymous
		assert.strictEqual(res.status, 200);
		assert.strictEqual(res.headers.get('content-type'), 'text/plain');
		const back = new Uint8Array(await res.arrayBuffer());
		assert.deepEqual(back, bytes);
	});

	test('served fact carries the untrusted-content hardening headers', async () => {
		// Every served fact carries `X-Content-Type-Options: nosniff` +
		// `Content-Security-Policy: default-src 'none'; sandbox` so a fact stored
		// as (or sniffable to) `text/html` can't execute as stored XSS for a
		// reader of a referencing cell. These values must stay byte-identical to
		// the Rust twin (`fuz_fact_serving::serve`) for cross-backend parity.
		const app = await create_cell_test_app(get_db);
		// Store the bytes AS text/html — the exact stored-XSS shape the headers
		// neutralize.
		const hash = await put_embedded(
			encode('<script>alert(1)</script>'),
			'text/html',
			app.backend.actor.id
		);
		const cell = await create_cell(app, {
			kind: 'image',
			data: { cover: hash },
			visibility: 'public'
		});

		const res = await get_cell_fact(app, cell.id, hash); // anonymous
		assert.strictEqual(res.status, 200);
		assert.strictEqual(res.headers.get('x-content-type-options'), 'nosniff');
		assert.strictEqual(res.headers.get('content-security-policy'), "default-src 'none'; sandbox");
		// Content-Disposition is deliberately NOT forced (inline images must render).
		assert.strictEqual(res.headers.get('content-disposition'), null);
	});

	test.each([
		['an empty type', ''],
		['a blank type', '  '],
		['a type with a newline', 'text/plain\nx'],
		['a type with a newline at its end', 'image/png\n'],
		['a type with a control character', 'text/plain\u0001'],
		['a type past Latin-1', 'text/plain; name=\u0100']
	])('%s is served as application/octet-stream', async (_label, type) => {
		const app = await create_cell_test_app(get_db);
		const bytes = encode('typed bytes');
		const hash = await put_embedded(bytes, type, app.backend.actor.id);
		const cell = await create_cell(app, {
			kind: 'image',
			data: { cover: hash },
			visibility: 'public'
		});
		const res = await get_cell_fact(app, cell.id, hash);
		assert.strictEqual(res.status, 200);
		assert.strictEqual(res.headers.get('Content-Type'), 'application/octet-stream');
		assert.deepEqual(new Uint8Array(await res.arrayBuffer()), bytes);
	});

	test.each<[label: string, stored: string, served: string]>([
		['a script', 'text/javascript', 'text/plain'],
		['a script by an old name', 'application/x-javascript', 'text/plain'],
		['a style sheet', 'text/css', 'text/plain'],
		['WebAssembly', 'application/wasm', 'text/plain'],
		['a script in capitals, with a parameter', ' TEXT/JavaScript ; charset=utf-8', 'text/plain'],
		['a script with text after a space', 'text/javascript charset=utf-8', 'text/plain'],
		['a style sheet with text after a tab', 'text/css\tx', 'text/plain'],
		['a script last in a list', 'image/png, text/javascript', 'text/plain'],
		['a script first in a list', 'text/javascript, image/png', 'text/plain'],
		['source that no browser runs', 'text/typescript', 'text/typescript'],
		['data', 'application/json', 'application/json'],
		['a script named in a parameter', 'image/png; name="text/css"', 'image/png; name="text/css"']
	])('%s is served by the rule for scripts and style sheets', async (_label, stored, served) => {
		const app = await create_cell_test_app(get_db);
		const hash = await put_embedded(encode('typed bytes'), stored, app.backend.actor.id);
		const cell = await create_cell(app, {
			kind: 'image',
			data: { cover: hash },
			visibility: 'public'
		});
		const res = await get_cell_fact(app, cell.id, hash);
		assert.strictEqual(res.status, 200);
		assert.strictEqual(res.headers.get('Content-Type'), served);
	});

	test('embedded fact via a private cell → anon/non-owner 404, owner 200', async () => {
		const app = await create_cell_test_app(get_db);
		const owner = await app.create_account({ username: 'fact_priv_owner' });
		const other = await app.create_account({ username: 'fact_priv_other' });
		const bytes = encode('secret cover bytes');
		const hash = await put_embedded(bytes, 'application/octet-stream', owner.actor.id);
		const cell = await create_cell(app, {
			kind: 'image',
			data: { cover: hash }, // private (default visibility)
			headers: owner.create_session_headers()
		});

		// Anonymous caller: the named private cell does not admit them.
		const anon = await get_cell_fact(app, cell.id, hash);
		assert.strictEqual(anon.status, 404);

		// A different authenticated account that can't view the cell: 404.
		const as_other = await get_cell_fact(app, cell.id, hash, other.create_session_headers());
		assert.strictEqual(as_other.status, 404);

		// Owner of the referencing cell: admitted.
		const as_owner = await get_cell_fact(app, cell.id, hash, owner.create_session_headers());
		assert.strictEqual(as_owner.status, 200);
		const back = new Uint8Array(await as_owner.arrayBuffer());
		assert.deepEqual(back, bytes);
	});

	test('a non-viewer does the same reads whether or not the private cell references the hash', async () => {
		// The view check runs before the edge check, so a caller that can't
		// view a cell can't time its refs: a referenced hash and an unreferenced
		// one issue the same statements and answer the same bodyless 404.
		const recorded: Array<string> = [];
		const inner = get_db();
		const recording_db = new Db({
			client: {
				query: <T>(text: string, values?: Array<unknown>) => {
					recorded.push(text);
					return inner.client.query<T>(text, values);
				}
			},
			transaction: (fn) => inner.transaction(fn)
		});
		const app = await create_cell_test_app(() => recording_db);
		const owner = await app.create_account({ username: 'fact_order_owner' });
		const other = await app.create_account({ username: 'fact_order_other' });
		const hash = await put_embedded(encode('order secret'), 'text/plain', owner.actor.id);
		const cell = await create_cell(app, {
			kind: 'image',
			data: { cover: hash }, // private (default visibility)
			headers: owner.create_session_headers()
		});

		const ask = async (
			asked: string,
			headers?: Record<string, string>
		): Promise<{ status: number; body: string; reads: Array<string> }> => {
			recorded.length = 0;
			const res = await get_cell_fact(app, cell.id, asked, headers);
			return { status: res.status, body: await res.text(), reads: [...recorded] };
		};

		for (const [caller, headers] of [
			['anonymous', undefined],
			['signed-in non-viewer', other.create_session_headers()]
		] as const) {
			// the signed-in arm carries the order pin (anonymous makes no queries)
			// warm the caller's session so a once-per-window touch can't skew the traces
			await ask(UNREFERENCED_HASH, headers);
			const referenced = await ask(hash, headers);
			const unreferenced = await ask(UNREFERENCED_HASH, headers);
			assert.strictEqual(referenced.status, 404, caller);
			assert.strictEqual(referenced.body, '', caller);
			assert.deepEqual(unreferenced, referenced, caller);
		}
	});

	test('bare-hash endpoint is admin-only: anon → 401, non-admin → 403, admin → 200', async () => {
		const app = await create_cell_test_app(get_db);
		const member = await app.create_account({ username: 'bare_member' });
		const admin = await app.create_account({ username: 'bare_admin', roles: [ROLE_ADMIN] });
		const bytes = encode('bare-hash admin bytes');
		const hash = await put_embedded(bytes, 'text/plain', app.backend.actor.id);
		// Reference it from a public cell so the only thing gating the bare-hash
		// read is the admin auth, not reachability.
		await create_cell(app, { kind: 'image', data: { cover: hash }, visibility: 'public' });

		// Anonymous → 401 (auth required) at the pre-authorization guard.
		const anon = await get_bare_fact(app, hash);
		assert.strictEqual(anon.status, 401);

		// Authenticated non-admin → 403 (role gate). Even though a public cell
		// references the bytes, the bare-hash endpoint no longer unions over
		// referrers for non-admins.
		const as_member = await get_bare_fact(app, hash, member.create_session_headers());
		assert.strictEqual(as_member.status, 403);

		// Admin → 200 + bytes.
		const as_admin = await get_bare_fact(app, hash, admin.create_session_headers());
		assert.strictEqual(as_admin.status, 200);
		const back = new Uint8Array(await as_admin.arrayBuffer());
		assert.deepEqual(back, bytes);
	});

	// Query-shape contract on the bare-hash route — its query schema is
	// `object({acting: ActingActor})`, validated in the pipeline's
	// params → query → 401 → authz → 403 phase order over Hono's
	// first-occurrence-wins `c.req.query()`. Pinned as the TS half of the
	// cross-impl query-shape convergence (the Rust twin's derived-serde
	// extractor used to silently ignore unknown keys and answer duplicated
	// ones with axum's plain-text "duplicate field" 400).
	test('bare-hash: unknown query key → 400 invalid_query_params, even anonymous', async () => {
		const app = await create_cell_test_app(get_db);
		const admin = await app.create_account({ username: 'qs_admin', roles: [ROLE_ADMIN] });
		const hash = `blake3:${'a'.repeat(64)}`;

		// Authenticated admin: the strict query schema refuses the unknown key.
		const as_admin = await app.app.request(`/api/facts/${hash}?foo=1`, {
			method: 'GET',
			headers: { ...PUBLIC_HEADERS, ...admin.create_session_headers() }
		});
		assert.strictEqual(as_admin.status, 400);
		const body = (await as_admin.json()) as { error?: string };
		assert.strictEqual(body.error, ERROR_INVALID_QUERY_PARAMS);

		// Anonymous: query validation precedes the 401 guard (phase order), so
		// the same request without credentials is still a 400 — while a clean
		// anonymous request is the 401 control.
		const anon_bad = await app.app.request(`/api/facts/${hash}?foo=1`, {
			method: 'GET',
			headers: PUBLIC_HEADERS
		});
		assert.strictEqual(anon_bad.status, 400);
		const anon_clean = await app.app.request(`/api/facts/${hash}`, {
			method: 'GET',
			headers: PUBLIC_HEADERS
		});
		assert.strictEqual(anon_clean.status, 401);
	});

	test('bare-hash: duplicated acting keys take the first occurrence, not a 400', async () => {
		const app = await create_cell_test_app(get_db);
		const admin = await app.create_account({ username: 'qs_dup_admin', roles: [ROLE_ADMIN] });
		const bytes = encode('query-shape bytes');
		const hash = await put_embedded(bytes, 'text/plain', null);

		// First occurrence is the admin's real actor; the second is garbage.
		// Hono keeps the first, so the request succeeds — last-wins (or a
		// derived-serde duplicate-field reject) would 400 instead.
		const res = await app.app.request(
			`/api/facts/${hash}?acting=${admin.actor.id}&acting=not-a-uuid`,
			{ method: 'GET', headers: { ...PUBLIC_HEADERS, ...admin.create_session_headers() } }
		);
		assert.strictEqual(res.status, 200);
	});

	test('bare-hash: malformed acting value → 400 invalid_query_params', async () => {
		const app = await create_cell_test_app(get_db);
		const admin = await app.create_account({ username: 'qs_bad_admin', roles: [ROLE_ADMIN] });
		const hash = `blake3:${'a'.repeat(64)}`;
		const res = await app.app.request(`/api/facts/${hash}?acting=not-a-uuid`, {
			method: 'GET',
			headers: { ...PUBLIC_HEADERS, ...admin.create_session_headers() }
		});
		assert.strictEqual(res.status, 400);
		const body = (await res.json()) as { error?: string };
		assert.strictEqual(body.error, ERROR_INVALID_QUERY_PARAMS);
	});

	// The headline security property: global content-dedup must not defeat A's
	// stated privacy intent. A and B store identical bytes → one fact row. B
	// publishes from a public cell; A keeps a private cell. A viewer of B's
	// cell reads the bytes via B's cell (correct — B published them) but
	// cannot reach A's private reference, and the bare-hash endpoint admits no
	// non-admin via B's public cell.
	test('cross-owner dedup does not leak A’s private reference', async () => {
		const app = await create_cell_test_app(get_db);
		const a = await app.create_account({ username: 'dedup_owner_a' });
		const b = await app.create_account({ username: 'dedup_owner_b' });
		const viewer = await app.create_account({ username: 'dedup_viewer' });

		// Identical bytes. Content-dedup collapses them to ONE fact row.
		const shared = encode('identical bytes from two owners');
		const hash_a = await put_embedded(shared, 'text/plain', a.actor.id);
		const hash_b = await put_embedded(shared, 'text/plain', b.actor.id);
		assert.strictEqual(hash_a, hash_b); // same hash → same fact row (dedup)
		const hash = hash_a;

		// A references it from a PRIVATE cell (A's stated intent: private).
		const a_cell = await create_cell(app, {
			kind: 'doc',
			data: { cover: hash }, // private (default)
			headers: a.create_session_headers()
		});
		// B references identical bytes from a PUBLIC cell (B's published copy).
		const b_cell = await create_cell(app, {
			kind: 'image',
			data: { cover: hash },
			visibility: 'public',
			headers: b.create_session_headers()
		});

		// 1. The viewer reads the bytes via B's public cell — correct, B
		// published them.
		const via_b = await get_cell_fact(app, b_cell.id, hash, viewer.create_session_headers());
		assert.strictEqual(via_b.status, 200);
		assert.deepEqual(new Uint8Array(await via_b.arrayBuffer()), shared);

		// 2. The viewer CANNOT read A's private reference — naming A's cell
		// fails the view rule. 404 mask: indistinguishable from "no such
		// cell→fact edge". A's privacy intent holds despite the shared row.
		const via_a = await get_cell_fact(app, a_cell.id, hash, viewer.create_session_headers());
		assert.strictEqual(via_a.status, 404);

		// 3. The bare-hash endpoint no longer unions over referrers for
		// non-admins: B's public cell does NOT let the viewer reach the bytes
		// by bare hash. 403 (role gate), not 200.
		const bare = await get_bare_fact(app, hash, viewer.create_session_headers());
		assert.strictEqual(bare.status, 403);

		// 4. Anonymous bare-hash → 401, regardless of B's public cell.
		const bare_anon = await get_bare_fact(app, hash);
		assert.strictEqual(bare_anon.status, 401);
	});

	test("a disk fact streams; an external_url naming another fact's file → 404", async () => {
		expect_logged_error("addresses another fact's file; answering 404");
		const facts_dir = await mkdtemp(join(tmpdir(), 'fuz_serve_fact_disk_'));
		try {
			const app = await create_cell_test_app(get_db, { facts_dir });
			const owner = await app.create_account({ username: 'disk_fact_owner' });
			const disk_store = new PgFactStore({
				deps: { db: get_db() },
				embedded_threshold: 0,
				disk_root: facts_dir,
				fs: create_node_runtime()
			});

			// the private bytes, on disk, referenced by no public cell
			const secret = encode('private bytes on disk');
			const secret_hash = await disk_store.put(secret, {
				content_type: 'text/plain',
				holder: null
			});
			const secret_row = await get_db().query_one<{ external_url: string }>(
				'SELECT external_url FROM fact WHERE hash = $1',
				[secret_hash]
			);
			assert.ok(secret_row?.external_url.startsWith('file:'));

			// control: a disk fact of its own serves through a public cell
			const own = encode('public bytes on disk');
			const own_hash = await disk_store.put(own, {
				content_type: 'text/plain',
				holder: owner.actor.id
			});
			const own_cell = await create_cell(app, {
				kind: 'image',
				data: { cover: own_hash },
				visibility: 'public',
				headers: owner.create_session_headers()
			});
			const own_res = await get_cell_fact(app, own_cell.id, own_hash);
			assert.strictEqual(own_res.status, 200);
			assert.deepEqual(new Uint8Array(await own_res.arrayBuffer()), own);

			// a row written past the store: another hash whose URL is the private
			// fact's file, referenced from a public cell
			const hijack_hash = fact_hash_bytes(encode('the hijacking row'));
			await query_put_fact(
				{ db: get_db() },
				{
					hash: hijack_hash,
					bytes: null,
					external_url: secret_row!.external_url,
					content_type: 'text/plain',
					size: secret.length
				}
			);
			await query_put_fact_holder({ db: get_db() }, owner.actor.id, hijack_hash);
			const hijack_cell = await create_cell(app, {
				kind: 'image',
				data: { cover: hijack_hash },
				visibility: 'public',
				headers: owner.create_session_headers()
			});
			const hijack = await get_cell_fact(app, hijack_cell.id, hijack_hash);
			assert.strictEqual(hijack.status, 404);
			assert.strictEqual(await hijack.text(), '');
			// and the store's own read refuses it
			assert.strictEqual(await disk_store.get(hijack_hash), null);
		} finally {
			await rm(facts_dir, { recursive: true, force: true });
		}
	});

	test('a disk fact whose file is missing → 404; unopenable → 500; HEAD closes the file', async () => {
		expect_logged_error('failed Error: EACCES: permission denied');
		const facts_dir = await mkdtemp(join(tmpdir(), 'fuz_serve_fact_disk_missing_'));
		try {
			const app = await create_cell_test_app(get_db, { facts_dir });
			const owner = await app.create_account({ username: 'disk_missing_owner' });
			const disk_store = new PgFactStore({
				deps: { db: get_db() },
				embedded_threshold: 0,
				disk_root: facts_dir,
				fs: create_node_runtime()
			});
			const put_public = async (
				text: string
			): Promise<{ cell_id: Uuid; hash: FactHash; path: string }> => {
				const hash = await disk_store.put(encode(text), {
					content_type: 'text/plain',
					holder: owner.actor.id
				});
				const row = await get_db().query_one<{ external_url: string }>(
					'SELECT external_url FROM fact WHERE hash = $1',
					[hash]
				);
				assert.ok(row?.external_url.startsWith('file:'));
				const cell = await create_cell(app, {
					kind: 'image',
					data: { cover: hash },
					visibility: 'public',
					headers: owner.create_session_headers()
				});
				return {
					cell_id: cell.id,
					hash,
					path: join(facts_dir, row!.external_url.slice('file:'.length))
				};
			};

			// large enough that a stream built for the dropped body stalls on
			// backpressure instead of reading to EOF and closing on its own
			const present_text = 'bytes a HEAD reads the headers of '.repeat(64 * 1024);
			const present = await put_public(present_text);
			const head_res = await head_cell_fact(app, present.cell_id, present.hash);
			assert.strictEqual(head_res.status, 200);
			assert.strictEqual(
				head_res.headers.get('Content-Length'),
				String(encode(present_text).byteLength)
			);
			assert.strictEqual(await head_res.text(), '');
			const open_fds = await count_open_fds(present.path);
			if (open_fds !== null) {
				assert.strictEqual(open_fds, 0, 'HEAD must not leave the fact file open');
			}

			const missing = await put_public('bytes whose file goes missing');
			await rm(missing.path);
			const missing_res = await get_cell_fact(app, missing.cell_id, missing.hash);
			assert.strictEqual(missing_res.status, 404);
			assert.strictEqual(await missing_res.text(), '');
			assert.strictEqual((await head_cell_fact(app, missing.cell_id, missing.hash)).status, 404);

			// root opens a mode-0 file anyway, so the 500 half can't be forced there
			if (process.getuid?.() !== 0) {
				const unopenable = await put_public('bytes whose file is unreadable');
				await chmod(unopenable.path, 0o000);
				const unopenable_res = await get_cell_fact(app, unopenable.cell_id, unopenable.hash);
				assert.strictEqual(unopenable_res.status, 500);
				assert.deepEqual(await unopenable_res.json(), { error: 'internal_error' });
				assert.strictEqual(
					(await head_cell_fact(app, unopenable.cell_id, unopenable.hash)).status,
					500
				);
			}
		} finally {
			await rm(facts_dir, { recursive: true, force: true });
		}
	});

	// A6 follow-up: the pure-public read path
	// (`build_public_request_context` → `query_active_actors_by_account`) counts
	// only **active** actors, so a soft-deleted (tombstoned) actor neither
	// demotes an otherwise single-actor account to anonymous nor — the hazard —
	// gets resolved as the sole actor and carries its `role_grants` into a
	// public read. Twin of the Rust `public_request_context.rs` PG suite, here
	// observed end-to-end through the cell serve route: a private cell the owner
	// can view iff resolution lands on their actor. Latent until per-actor
	// soft-delete (without a whole-account delete) ships — seeded directly here.

	test('public read: single active-actor owner views own private cell (tombstone control)', async () => {
		// Control for the two tombstone cases — same setup minus the tombstone, so
		// the difference is attributable to the soft-delete and nothing else.
		const app = await create_cell_test_app(get_db);
		const owner = await app.create_account({ username: 'tomb_control_owner' });
		const bytes = encode('control private bytes');
		const hash = await put_embedded(bytes, 'text/plain', owner.actor.id);
		const cell = await create_cell(app, {
			kind: 'image',
			data: { cover: hash }, // private (default)
			headers: owner.create_session_headers()
		});

		// Exactly one active actor → resolves the owner → admitted to their cell.
		const res = await get_cell_fact(app, cell.id, hash, owner.create_session_headers());
		assert.strictEqual(res.status, 200);
		assert.deepEqual(new Uint8Array(await res.arrayBuffer()), bytes);
	});

	test('public read: 1 active + 1 tombstoned actor still resolves the owner', async () => {
		// Functional half: 1 active + 1 tombstoned is still a single-actor
		// account. The tombstone must not push the active count to 2 and demote
		// the owner to anonymous (denying them their own actor's view).
		const app = await create_cell_test_app(get_db, {
			exclude_db_invariants: {
				actor_tombstone_disagrees_with_account:
					'one of two actors of the owner is soft-deleted by hand — a state no handler produces yet'
			}
		});
		const owner = await app.create_account({ username: 'tomb_extra_owner' });
		const bytes = encode('extra-actor private bytes');
		const hash = await put_embedded(bytes, 'text/plain', owner.actor.id);
		const cell = await create_cell(app, {
			kind: 'image',
			data: { cover: hash }, // private (default)
			headers: owner.create_session_headers()
		});

		// Add a second actor and tombstone it → 1 active + 1 soft-deleted actor.
		const extra_id = (await create_test_extra_actor(get_db(), owner.account.id, 'to_delete')).id;
		await soft_delete_test_actor(get_db(), extra_id);

		// The active count is still 1 → resolves the owner's active actor → 200.
		// An unfiltered count (2) would fall back to anonymous → 404.
		const res = await get_cell_fact(app, cell.id, hash, owner.create_session_headers());
		assert.strictEqual(res.status, 200);
		assert.deepEqual(new Uint8Array(await res.arrayBuffer()), bytes);
	});

	test('public read: tombstoned-only account resolves anonymous, not the deleted actor', async () => {
		// Security half (the hazard the fix closes): an account whose only actor
		// is tombstoned has *zero* active actors → anonymous. An unfiltered count
		// would see one actor, resolve the deleted actor, and carry its
		// `role_grants` into the read — admitting the caller to their own private
		// cell after the actor was deleted.
		const app = await create_cell_test_app(get_db, {
			exclude_db_invariants: {
				actor_tombstone_disagrees_with_account:
					'the only actor of the account is soft-deleted by hand, the account left live — a state no handler produces yet'
			}
		});
		const ghost = await app.create_account({ username: 'tomb_ghost_owner' });
		const bytes = encode('ghost private bytes');
		const hash = await put_embedded(bytes, 'text/plain', ghost.actor.id);
		// Create the private cell while the actor is still active (so it owns it).
		const cell = await create_cell(app, {
			kind: 'image',
			data: { cover: hash }, // private (default)
			headers: ghost.create_session_headers()
		});

		// Tombstone the account's only actor → zero active actors. The
		// account-scoped session stays valid (only account soft-delete revokes
		// sessions), so the account id still resolves — only the actor count
		// changes.
		await soft_delete_test_actor(get_db(), ghost.actor.id);

		// Resolution counts zero active actors → anonymous → 404 on the private
		// cell. An unfiltered count would resolve the deleted actor → owner → 200.
		const res = await get_cell_fact(app, cell.id, hash, ghost.create_session_headers());
		assert.strictEqual(res.status, 404);
	});
});
