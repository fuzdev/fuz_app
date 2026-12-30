/**
 * The id a cell gets from a nonce, held to `../cell_derived_id_vectors.json`, whose ids
 * neither spine computed and whose copy the Rust `fuz_cell` tests read. And that no
 * schema module loads the derivation, and with it BLAKE3's WASM, into a client.
 *
 * @module
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assert, describe, test } from 'vitest';
import * as s from '@fuzdev/fuz_schema/schema.ts';

import { CellNonce } from '#lib/auth/cell_action_specs.ts';
import { derive_cell_clone_id, derive_cell_create_id } from '#lib/auth/cell_derived_id.ts';
import { Uuid } from '#lib/primitive_schemas.ts';

import { LIB_DIR, walk_value_imports } from '../import_graph.ts';

const { vectors } = s.parse_or_throw(
	s.object({
		about: s.string,
		vectors: s.pipe(
			s.array(
				s.object({
					name: s.string,
					verb: s.literals(['create', 'clone']),
					actor_id: Uuid,
					original_id: s.nullable(Uuid),
					nonce: CellNonce,
					id: Uuid
				})
			),
			s.min_length(1)
		)
	}),
	JSON.parse(readFileSync(new URL('../cell_derived_id_vectors.json', import.meta.url), 'utf8'))
);

describe('cell derived id', () => {
	for (const { name, verb, actor_id, original_id, nonce, id } of vectors) {
		test(`${verb}: ${name}`, () => {
			assert.strictEqual(verb === 'clone', original_id !== null);
			const derive = (to_case: (id: string) => string): Uuid => {
				const actor = to_case(actor_id) as Uuid;
				return original_id === null
					? derive_cell_create_id(actor, nonce)
					: derive_cell_clone_id(actor, to_case(original_id) as Uuid, nonce);
			};
			assert.strictEqual(
				derive((v) => v),
				id
			);
			// the bytes are hashed, not the text
			assert.strictEqual(
				derive((v) => v.toUpperCase()),
				id
			);
			// version 8, the RFC 9562 variant
			assert.match(id, /^.{8}-.{4}-8.{3}-[89ab].{3}-.{12}$/);
		});
	}

	test('no schema module reaches the derivation', () => {
		const modules = readdirSync(LIB_DIR, { recursive: true, encoding: 'utf8' }).filter((name) =>
			/(?:_action_specs|_schema)\.ts$/.test(name)
		);
		assert.include(modules, 'auth/cell_action_specs.ts');
		const reach = (module: string): Array<string> =>
			walk_value_imports(join(LIB_DIR, module), /cell_derived_id\.ts$/, LIB_DIR).chains;
		assert.deepStrictEqual(modules.flatMap(reach), []);
		assert.isNotEmpty(
			reach('auth/cell_actions.ts'),
			'the walk finds the import where there is one'
		);
	});
});
