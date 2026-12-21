/**
 * Tests for the room ICE servers (`actions/room_ice.ts`): the TURN credential's
 * known answer (the Rust twin pins the same vector), the env's rules, the
 * answer's shape, and the secret kept out of what logs and serializes.
 *
 * @module
 */

import { inspect } from 'node:util';
import { assert, describe, test } from 'vitest';

import {
	ICE_URLS_VAR,
	TURN_SECRET_MIN_BYTES,
	TURN_SECRET_VAR,
	TURN_TTL_SECONDS_VAR,
	TurnSecret,
	create_ice_join_extra,
	ice_servers,
	parse_ice_env,
	turn_credential,
	type IceEnv,
	type IceEnvVars
} from '#lib/actions/room_ice.ts';
import type { MemberId } from '#lib/actions/room_action_specs.ts';

const SECRET = 'coturn-test-secret-at-least-32-bytes';
const MEMBER = '0f3b5c2e-8a41-4d6b-9e27-3c5d1a7f9b08';

const env_ok = (vars: IceEnvVars): IceEnv => {
	const parsed = parse_ice_env(vars);
	if (!parsed.ok) assert.fail(parsed.message);
	return parsed.value;
};

const refusal = (vars: IceEnvVars): string => {
	const parsed = parse_ice_env(vars);
	if (parsed.ok) assert.fail(`expected a refusal of ${JSON.stringify(vars)}`);
	return parsed.message;
};

describe('turn_credential', () => {
	// derived outside this code, with
	// `printf %s "$username" | openssl dgst -sha1 -hmac "$secret" -binary | base64`
	test('matches the known answer', () => {
		assert.deepStrictEqual(turn_credential(new TurnSecret(SECRET), 1767225600, MEMBER), {
			username: '1767225600:0f3b5c2e-8a41-4d6b-9e27-3c5d1a7f9b08',
			credential: 'o0RT3y2zH4QGup5TckXe4/F2iME='
		});
	});
});

describe('parse_ice_env', () => {
	test('unset lists no servers', () => {
		assert.deepStrictEqual(ice_servers(env_ok({}), MEMBER, 0), []);
	});

	test('STUN only answers one entry without credentials', () => {
		const env = env_ok({ FUZ_ICE_URLS: ' stun:a.test:3478 , stun:b.test ' });
		assert.deepStrictEqual(ice_servers(env, MEMBER, 0), [
			{ urls: ['stun:a.test:3478', 'stun:b.test'] }
		]);
	});

	test('TURN URLs share one entry with the seat credential', () => {
		const env = env_ok({
			FUZ_ICE_URLS:
				'turn:r.test:3478?transport=udp,stun:r.test:3478,turns:r.test:5349?transport=tcp',
			SECRET_FUZ_TURN_SECRET: SECRET,
			FUZ_TURN_TTL_SECONDS: '3600'
		});
		assert.deepStrictEqual(ice_servers(env, MEMBER, 1767222000), [
			{ urls: ['stun:r.test:3478'] },
			{
				urls: ['turn:r.test:3478?transport=udp', 'turns:r.test:5349?transport=tcp'],
				username: '1767225600:0f3b5c2e-8a41-4d6b-9e27-3c5d1a7f9b08',
				credential: 'o0RT3y2zH4QGup5TckXe4/F2iME='
			}
		]);
	});

	test('the TTL defaults to twelve hours', () => {
		const env = env_ok({ FUZ_ICE_URLS: 'turn:r.test', SECRET_FUZ_TURN_SECRET: SECRET });
		assert.strictEqual(env.turn?.ttl_seconds, 43_200);
	});

	test('malformed URLs are refused naming the var', () => {
		for (const value of [
			'',
			'  ',
			'stun:a,,stun:b',
			'stun:a,',
			'http://a',
			'STUN:a',
			'stun:',
			'turns:',
			'stun:a b',
			'stun:a\u0085b',
			'stun:a?transport=udp',
			'turn:?transport=udp',
			'turn:a?',
			'turn:a?transport=sctp',
			'turn:a?transport=udp&x=1',
			'turn://a',
			'turn:a/b',
			'turn:user@a',
			'stun:a#f'
		]) {
			const message = refusal({ FUZ_ICE_URLS: value });
			assert.ok(message.startsWith(`${ICE_URLS_VAR}: `), `${JSON.stringify(value)}: ${message}`);
		}
	});

	test('the URL shapes a browser takes are admitted', () => {
		const env = env_ok({
			FUZ_ICE_URLS: 'stun:[::1]:3478,turn:host?transport=tcp,turns:[::1]:5349?transport=udp',
			SECRET_FUZ_TURN_SECRET: SECRET
		});
		assert.deepStrictEqual(env.stun_urls, ['stun:[::1]:3478']);
		assert.deepStrictEqual(env.turn?.urls, [
			'turn:host?transport=tcp',
			'turns:[::1]:5349?transport=udp'
		]);
	});

	// the Rust twin pins the same texts
	test('refusals quote the entry escaped', () => {
		for (const [value, expected] of [
			[
				'turn:a?transport=sctp',
				String.raw`FUZ_ICE_URLS: "turn:a?transport=sctp": a turn: or turns: URL's only query is transport=udp or transport=tcp`
			],
			[
				'stun:a\tb\u0085"\\',
				String.raw`FUZ_ICE_URLS: "stun:a\u{9}b\u{85}\"\\": has whitespace or a control character`
			],
			[
				'stun:a\u007f b',
				String.raw`FUZ_ICE_URLS: "stun:a\u{7f} b": has whitespace or a control character`
			]
		] as const) {
			assert.strictEqual(refusal({ FUZ_ICE_URLS: value }), expected);
		}
		assert.strictEqual(
			refusal({
				FUZ_ICE_URLS: 'turn:r.test',
				SECRET_FUZ_TURN_SECRET: SECRET,
				FUZ_TURN_TTL_SECONDS: '12h'
			}),
			'FUZ_TURN_TTL_SECONDS: must be a whole number of seconds between 600 and 604800'
		);
	});

	test('a TURN URL requires the secret', () => {
		assert.ok(refusal({ FUZ_ICE_URLS: 'turn:r.test' }).startsWith(`${TURN_SECRET_VAR}: required`));
	});

	test('the secret and TTL are refused without a TURN URL', () => {
		for (const [key, value] of [
			[TURN_SECRET_VAR, SECRET],
			[TURN_TTL_SECONDS_VAR, '3600']
		] as const) {
			for (const urls of [undefined, 'stun:a.test']) {
				const message = refusal({ [key]: value, ...(urls && { FUZ_ICE_URLS: urls }) });
				assert.ok(message.startsWith(`${key}: set, but`), message);
			}
		}
	});

	test('a weak secret is refused without quoting it', () => {
		for (const secret of [SECRET.slice(0, TURN_SECRET_MIN_BYTES - 1), ` ${SECRET}`, '   ']) {
			const message = refusal({ FUZ_ICE_URLS: 'turn:r.test', SECRET_FUZ_TURN_SECRET: secret });
			assert.ok(message.startsWith(`${TURN_SECRET_VAR}: `), message);
			if (secret.trim()) assert.notInclude(message, secret.trim());
		}
		env_ok({
			FUZ_ICE_URLS: 'turn:r.test',
			SECRET_FUZ_TURN_SECRET: SECRET.slice(0, TURN_SECRET_MIN_BYTES)
		});
	});

	test('the TTL is bounded', () => {
		for (const [value, ok] of [
			['599', false],
			['600', true],
			['604800', true],
			['604801', false],
			['', false],
			['12h', false],
			['-1', false],
			[' 3600 ', true]
		] as const) {
			const parsed = parse_ice_env({
				FUZ_ICE_URLS: 'turn:r.test',
				SECRET_FUZ_TURN_SECRET: SECRET,
				FUZ_TURN_TTL_SECONDS: value
			});
			assert.strictEqual(parsed.ok, ok, JSON.stringify(value));
			if (!parsed.ok) assert.ok(parsed.message.startsWith(`${TURN_TTL_SECONDS_VAR}: `));
		}
	});

	test('the parsed env never shows the secret', () => {
		const env = env_ok({ FUZ_ICE_URLS: 'turn:r.test', SECRET_FUZ_TURN_SECRET: SECRET });
		assert.notInclude(inspect(env, { depth: null }), SECRET);
		assert.notInclude(JSON.stringify(env), SECRET);
		assert.notInclude(String(env.turn?.secret), SECRET);
	});
});

describe('create_ice_join_extra', () => {
	test('mints for the seat at the clock', () => {
		const env = env_ok({
			FUZ_ICE_URLS: 'stun:r.test,turn:r.test',
			SECRET_FUZ_TURN_SECRET: SECRET,
			FUZ_TURN_TTL_SECONDS: '3600'
		});
		const extra = create_ice_join_extra(env, () => 1767222000);
		assert.deepStrictEqual(extra({ room_id: 'r', member_id: MEMBER as MemberId }), {
			ice_servers: [
				{ urls: ['stun:r.test'] },
				{
					urls: ['turn:r.test'],
					username: '1767225600:0f3b5c2e-8a41-4d6b-9e27-3c5d1a7f9b08',
					credential: 'o0RT3y2zH4QGup5TckXe4/F2iME='
				}
			]
		});
	});

	test('a clock reading that is not whole Unix seconds throws', () => {
		const env = env_ok({ FUZ_ICE_URLS: 'turn:r.test', SECRET_FUZ_TURN_SECRET: SECRET });
		for (const now of [Date.now(), Math.floor(Date.now() / 1000) + 0.5, -1, NaN, Infinity]) {
			assert.throws(() => ice_servers(env, MEMBER, now), /whole Unix seconds/, String(now));
		}
		assert.throws(
			() =>
				create_ice_join_extra(env, () => Date.now())({
					room_id: 'r',
					member_id: MEMBER as MemberId
				}),
			/whole Unix seconds/
		);
	});

	test('the default clock is the system clock, in seconds', () => {
		const env = env_ok({ FUZ_ICE_URLS: 'turn:r.test', SECRET_FUZ_TURN_SECRET: SECRET });
		const before = Math.floor(Date.now() / 1000);
		const value = create_ice_join_extra(env)({
			room_id: 'r',
			member_id: MEMBER as MemberId
		}) as { ice_servers: Array<{ username: string }> };
		const after = Math.floor(Date.now() / 1000);
		const expiry = Number(value.ice_servers[0]!.username.split(':')[0]);
		assert.ok(expiry >= before + 43_200 && expiry <= after + 43_200, String(expiry));
	});
});
