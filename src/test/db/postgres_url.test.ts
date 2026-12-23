/**
 * Tests for db/postgres_url.ts — the database name, the maintenance URL, the
 * password environment, the already-exists predicate, the client argv, and
 * the URL with another database or redacted.
 *
 * @module
 */

import { inspect } from 'node:util';
import { describe, test, assert } from 'vitest';

import {
	is_createdb_already_exists,
	parse_db_name,
	redact_database_url,
	rewrite_query_pairs,
	to_createdb_args,
	to_dropdb_args,
	to_maintenance_database_name,
	to_maintenance_database_url,
	to_postgres_password_env,
	with_database_name
} from '#lib/db/postgres_url.ts';

describe('parse_db_name', () => {
	test('reads and decodes the database of a Postgres URL', () => {
		assert.strictEqual(parse_db_name('postgres://localhost/app'), 'app');
		assert.strictEqual(parse_db_name('postgresql://u:p@h:5433/app%20db?sslmode=disable'), 'app db');
		assert.strictEqual(parse_db_name('postgres:///app'), 'app');
	});

	test('is null for no database, a non-Postgres URL, or a bad one', () => {
		for (const url of [
			'postgres://localhost',
			'postgres://localhost/',
			'file:///tmp/data',
			'memory://',
			'not a url',
			'postgres://localhost/%E0%A4%A'
		]) {
			assert.strictEqual(parse_db_name(url), null, url);
		}
	});
});

describe('to_maintenance_database_url', () => {
	test('swaps in the postgres database and drops the password, keeping the rest', () => {
		assert.strictEqual(
			to_maintenance_database_url(
				'postgresql://role:pw@db.local:5433/app?sslmode=require&password=pw2',
				'app'
			),
			'postgresql://role@db.local:5433/postgres?sslmode=require'
		);
	});

	test('keeps every other query pair byte for byte', () => {
		// a `URLSearchParams` rewrite would turn each `%20` into `+`, which libpq reads literally
		for (const [url, expected] of [
			[
				'postgres://h/app?options=-c%20search_path%3Dapp',
				'postgres://h/postgres?options=-c%20search_path%3Dapp'
			],
			['postgres:///app?host=/run/a%20b&password=x', 'postgres:///postgres?host=/run/a%20b'],
			['postgres://h/app?pass%77ord=x&a=1', 'postgres://h/postgres?a=1'],
			['postgres://h/app?password=x', 'postgres://h/postgres'],
			['postgres://h/app', 'postgres://h/postgres'],
			// libpq would read `#x` as part of the database name
			['postgres://h/app?a=1#x', 'postgres://h/postgres?a=1']
		] as const) {
			assert.strictEqual(to_maintenance_database_url(url, 'app'), expected, url);
		}
	});

	test('uses template1 to reach a database named postgres', () => {
		assert.strictEqual(to_maintenance_database_name('postgres'), 'template1');
		assert.strictEqual(to_maintenance_database_name('app'), 'postgres');
		assert.strictEqual(
			to_maintenance_database_url('postgres://h/postgres', 'postgres'),
			'postgres://h/template1'
		);
	});
});

describe('rewrite_query_pairs', () => {
	test('replaces and drops pairs by their decoded key, leaving the others as written', () => {
		const url = new URL('postgres://h/app?a=1%202&pass%77ord=x&&b=%2B');
		rewrite_query_pairs(url, (pair, key) =>
			key === 'password' ? 'password=REDACTED' : key === 'b' ? null : pair
		);
		assert.strictEqual(url.href, 'postgres://h/app?a=1%202&password=REDACTED');
	});

	test('a pair with a malformed escape in its key gets a null key', () => {
		const keys: Array<string | null> = [];
		rewrite_query_pairs(new URL('postgres://h/app?%ZZ=1'), (pair, key) => {
			keys.push(key);
			return pair;
		});
		assert.deepStrictEqual(keys, [null]);
	});
});

describe('to_postgres_password_env', () => {
	test('carries a userinfo password, decoded', () => {
		assert.deepStrictEqual(to_postgres_password_env('postgres://u:p%40ss%2Fw@h/app'), {
			PGPASSWORD: 'p@ss/w'
		});
		assert.deepStrictEqual(to_postgres_password_env('postgres://:only@h/app'), {
			PGPASSWORD: 'only'
		});
	});

	test('a password parameter wins over the userinfo, decoded as libpq decodes it', () => {
		assert.deepStrictEqual(to_postgres_password_env('postgres://u:a@h/app?password=b%20c+d'), {
			PGPASSWORD: 'b c+d'
		});
	});

	test('the last password parameter wins, and only the exact key `password` counts', () => {
		assert.deepStrictEqual(to_postgres_password_env('postgres://h/app?password=a&password=b'), {
			PGPASSWORD: 'b'
		});
		// libpq's keys are case-sensitive: `Password` is no password parameter
		assert.deepStrictEqual(to_postgres_password_env('postgres://u:a@h/app?Password=b'), {
			PGPASSWORD: 'a'
		});
	});

	test('is empty for a URL with no password', () => {
		assert.deepStrictEqual(to_postgres_password_env('postgres://u@h/app'), {});
		assert.deepStrictEqual(to_postgres_password_env('postgres:///app'), {});
	});

	test('is null for a malformed percent-escape', () => {
		assert.strictEqual(to_postgres_password_env('postgres://u:p%ZZ@h/app'), null);
		assert.strictEqual(to_postgres_password_env('postgres://h/app?password=%E0%A4%A'), null);
	});
});

describe('is_createdb_already_exists', () => {
	test("reads createdb's already-exists refusal of that database only", () => {
		assert.ok(
			is_createdb_already_exists(
				'createdb: error: database creation failed: ERROR:  database "app_test" already exists',
				'app_test'
			)
		);
		assert.ok(
			!is_createdb_already_exists(
				'createdb: error: database creation failed: ERROR:  database "other" already exists',
				'app_test'
			)
		);
		assert.ok(
			!is_createdb_already_exists(
				'createdb: error: connection to server on socket "/x/.s.PGSQL.5432" failed',
				'app_test'
			)
		);
	});
});

describe('client argv', () => {
	test('createdb never prompts and ends options before the name', () => {
		assert.deepStrictEqual(to_createdb_args('-x'), ['--no-password', '--', '-x']);
		assert.deepStrictEqual(to_createdb_args('app', 'postgres://u:pw@h:5433/other'), [
			'--no-password',
			'--maintenance-db=postgres://u@h:5433/postgres',
			'--',
			'app'
		]);
	});

	test('dropdb drops only an existing database, through the maintenance URL', () => {
		assert.deepStrictEqual(to_dropdb_args('postgres', 'postgres://h/postgres'), [
			'--if-exists',
			'--no-password',
			'--maintenance-db=postgres://h/template1',
			'--',
			'postgres'
		]);
	});
});

describe('with_database_name', () => {
	test('replaces the database and keeps the server, role and query', () => {
		assert.strictEqual(
			with_database_name('postgres://user:pw@db.local:5433/first?sslmode=disable', 'second'),
			'postgres://user:pw@db.local:5433/second?sslmode=disable'
		);
	});

	test('adds a database to a URL naming none', () => {
		assert.strictEqual(
			with_database_name('postgres://localhost', 'fuz_app_test_x'),
			'postgres://localhost/fuz_app_test_x'
		);
	});

	test('keeps a percent sign in the name', () => {
		for (const name of ['100%', 'a%20b']) {
			assert.strictEqual(parse_db_name(with_database_name('postgres://h/first', name)), name);
		}
	});
});

describe('a URL that does not parse', () => {
	test('throws without the URL, which may hold a password', () => {
		// `pg` accepts this one, where `new URL` refuses credentials with no host
		const url = 'postgres://u:s3cr3t@/db?host=/run/postgresql';
		for (const call of [
			() => redact_database_url(url),
			() => with_database_name(url, 'x'),
			() => to_maintenance_database_url(url, 'x'),
			() => to_postgres_password_env(url),
			() => to_createdb_args('x', url),
			() => to_dropdb_args('x', url)
		]) {
			let error: unknown;
			try {
				call();
			} catch (err) {
				error = err;
			}
			assert.instanceOf(error, TypeError);
			assert.notInclude(inspect(error), 's3cr3t');
		}
	});
});

describe('redact_database_url', () => {
	test('replaces a userinfo password and a password parameter', () => {
		const redacted = redact_database_url(
			'postgres://user:hunter2@db.local/app?password=hunter3&sslmode=require'
		);
		assert.notInclude(redacted, 'hunter2');
		assert.notInclude(redacted, 'hunter3');
		assert.include(redacted, 'user:REDACTED@db.local');
		assert.include(redacted, 'password=REDACTED');
		assert.include(redacted, 'sslmode=require');
	});

	test('prints every other query parameter as written', () => {
		assert.strictEqual(
			redact_database_url('postgres://h/app?options=-c%20search_path%3Dapp&password=x'),
			'postgres://h/app?options=-c%20search_path%3Dapp&password=REDACTED'
		);
	});

	test('replaces an `sslpassword` parameter, one with an encoded key included', () => {
		assert.strictEqual(
			redact_database_url('postgres://h/app?sslkey=/k&sslpassword=s3cr3t&sslp%61ssword=s3cr3t'),
			'postgres://h/app?sslkey=/k&sslpassword=REDACTED&sslpassword=REDACTED'
		);
	});

	test('hides a URL with a fragment, or with an unencoded `@` after its host and port', () => {
		for (const url of [
			// a password `new URL` reads as a port and the text after it
			'postgres://user:12/s3cr3t@host/db',
			'postgres://user:12?s3cr3t@host/db',
			'postgres://user:12#s3cr3t@host/db',
			'postgres://u:p@b:5/s3cr3t@h/db',
			// maybe with no password in it
			'postgres://h/a@b',
			// a fragment, which may be a parameter's tail
			'postgres://u@h/db?password=a#s3cr3t',
			'postgres://u@h/db?sslpassword=a#s3cr3t'
		]) {
			assert.strictEqual(redact_database_url(url), '(not a URL; hidden)', url);
		}
		// before the host, or encoded, it shows
		assert.strictEqual(
			redact_database_url('postgres://u:p@ss@h/a%40b'),
			'postgres://u:REDACTED@h/a%40b'
		);
	});

	test('leaves a URL with no password as it was', () => {
		assert.strictEqual(redact_database_url('postgres://localhost/app'), 'postgres://localhost/app');
	});
});
