/**
 * The twin conformance tables each exist twice: here, beside the TS legs that
 * read them, and in the Rust spine's crates, which embed their copy with
 * `include_str!` for their own unit tests. This holds each pair
 * byte-identical, so a row added on one side fails here until it reaches the
 * other. The X-Accel validator corpus and the stated cell role-scope cases
 * (`../cell_role_scope_cases.json`) are held the same way. The database
 * invariant statement rides along: `db_invariants.sql` is
 * generated here (`db_invariants.gen.sql.ts`) and embedded by the Rust
 * spine's `_testing_db_invariants`, so an invariant added here fails until
 * the regenerated file is copied over. So do the SQL statements the two
 * resets share as constants (`TWIN_SQL_CONSTANTS`), each read out of the
 * Rust source as a plain string literal, and the Rust testing kit's
 * backdoor list (`RUST_STANDARD_TESTING_BACKDOOR_METHODS`), read the same way
 * as a slice of plain literals.
 *
 * It reads the Cargo workspace the Rust stub is built from
 * (`resolve_rust_spine_stub_workspace_dir`), so it runs under the
 * `cross_backend_rust_spine_stub` project, whose setup builds from that
 * checkout on any database engine — and fails, rather than skips, when the
 * checkout or a copy is missing. The census holding every JSON table beside
 * the cross-backend modules or under `src/test/` to a twin entry or a named
 * exemption needs no checkout, so it runs as a unit test
 * (`conformance_table_census.test.ts`).
 *
 * @module
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test, assert } from 'vitest';

import { RUST_STANDARD_TESTING_BACKDOOR_METHODS } from '#lib/testing/cross_backend/spine_surface_constants.ts';
import { RESET_SESSION_CLOCK_STAMP_SQL } from '#lib/testing/cross_backend/testing_reset_actions.ts';

import { TWIN_TABLES } from './conformance_twin_tables.ts';
import { resolve_rust_spine_stub_workspace_dir } from './global_setup_helpers.ts';

describe('conformance table copies', () => {
	test.each(TWIN_TABLES)(
		'the Rust spine embeds $name byte for byte',
		({ name, ts_url, rust_path }) => {
			const rust_copy = join(resolve_rust_spine_stub_workspace_dir(), rust_path);
			assert.ok(existsSync(rust_copy), `the Rust copy of ${name} is missing: ${rust_copy}`);
			assert.ok(
				readFileSync(ts_url).equals(readFileSync(rust_copy)),
				`${name} differs from ${rust_copy} — copy the edited file over the other`
			);
		}
	);
});

/** A SQL statement both spines hold as a constant: the TS value, and the Rust `const` naming it. */
interface TwinSqlConstant {
	readonly name: string;
	readonly ts_value: string;
	readonly rust_path: string;
}

const TWIN_SQL_CONSTANTS: ReadonlyArray<TwinSqlConstant> = [
	{
		name: 'RESET_SESSION_CLOCK_STAMP_SQL',
		ts_value: RESET_SESSION_CLOCK_STAMP_SQL,
		rust_path: 'crates/fuz_testing/src/testing_reset.rs'
	}
];

/**
 * The value of `const <name>: &str = "...";` in Rust source — a plain string
 * literal with no escapes, which is all a shared statement needs; anything
 * else is refused rather than read wrong.
 */
const read_rust_str_const = (source: string, name: string): string | null => {
	const match = new RegExp(`const ${name}: &str =\\s*"([^"\\\\]*)";`).exec(source);
	return match ? match[1]! : null;
};

describe('shared SQL constants', () => {
	test.each(TWIN_SQL_CONSTANTS)(
		'the Rust spine holds $name byte for byte',
		({ name, ts_value, rust_path }) => {
			const rust_file = join(resolve_rust_spine_stub_workspace_dir(), rust_path);
			assert.ok(existsSync(rust_file), `the Rust source of ${name} is missing: ${rust_file}`);
			const rust_value = read_rust_str_const(readFileSync(rust_file, 'utf8'), name);
			assert.ok(rust_value !== null, `no plain-literal \`const ${name}: &str\` in ${rust_file}`);
			assert.strictEqual(rust_value, ts_value, `${name} differs from ${rust_file}`);
		}
	);
});

/**
 * The items of `const <name>: &[&str] = &[...];` in Rust source — plain
 * string literals with no escapes; anything else is refused rather than read
 * wrong.
 */
const read_rust_str_slice_const = (source: string, name: string): Array<string> | null => {
	const match = new RegExp(`const ${name}: &\\[&str\\] = &\\[([^\\]]*)\\];`).exec(source);
	if (!match) return null;
	const items = match[1]!
		.split(',')
		.map((item) => item.trim())
		.filter((item) => item !== '');
	const values: Array<string> = [];
	for (const item of items) {
		const literal = /^"([^"\\]*)"$/.exec(item);
		if (!literal) return null;
		values.push(literal[1]!);
	}
	return values;
};

describe('shared method lists', () => {
	test('the Rust testing kit mounts RUST_STANDARD_TESTING_BACKDOOR_METHODS, in order', () => {
		const rust_file = join(
			resolve_rust_spine_stub_workspace_dir(),
			'crates/fuz_testing/src/testing_server.rs'
		);
		assert.ok(existsSync(rust_file), `the Rust source is missing: ${rust_file}`);
		const rust_value = read_rust_str_slice_const(
			readFileSync(rust_file, 'utf8'),
			'TESTING_STANDARD_BACKDOOR_METHODS'
		);
		assert.ok(
			rust_value !== null,
			`no plain-literal \`const TESTING_STANDARD_BACKDOOR_METHODS: &[&str]\` in ${rust_file}`
		);
		assert.deepStrictEqual(rust_value, [...RUST_STANDARD_TESTING_BACKDOOR_METHODS]);
	});
});
