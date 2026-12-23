/**
 * Tests for ui_format - time and value formatting utilities.
 *
 * @module
 */

import { describe, assert, test } from 'vitest';

import {
	format_relative_time,
	format_uptime,
	format_value,
	format_datetime_local,
	format_audit_metadata,
	count_in_window,
	truncate_middle,
	truncate_uuid
} from '#lib/ui/ui_format.ts';
import { FUZ_APP_TEXTS_EN, type FuzAppTexts } from '#lib/ui/fuz_app_texts.ts';

const t = (iso: string): number => new Date(iso).getTime();

describe('format_relative_time', () => {
	test('returns "just now" for timestamps less than a minute ago', () => {
		const now = Date.now();
		assert.strictEqual(format_relative_time(new Date(now).toISOString(), now), 'just now');
	});

	test('returns minutes ago', () => {
		assert.strictEqual(
			format_relative_time('2026-01-15T12:00:00Z', t('2026-01-15T12:05:00Z')),
			'5m ago'
		);
	});

	test('returns hours ago', () => {
		assert.strictEqual(
			format_relative_time('2026-01-15T12:00:00Z', t('2026-01-15T15:00:00Z')),
			'3h ago'
		);
	});

	test('returns days ago', () => {
		assert.strictEqual(
			format_relative_time('2026-01-15T12:00:00Z', t('2026-01-18T12:00:00Z')),
			'3d ago'
		);
	});

	test('returns weeks ago for 7-34 days', () => {
		assert.strictEqual(
			format_relative_time('2026-01-15T12:00:00Z', t('2026-01-22T12:00:00Z')),
			'1w ago'
		);
		assert.strictEqual(
			format_relative_time('2026-01-15T12:00:00Z', t('2026-02-01T12:00:00Z')),
			'2w ago'
		);
		assert.strictEqual(
			format_relative_time('2026-01-15T12:00:00Z', t('2026-02-15T12:00:00Z')),
			'4w ago'
		);
	});

	test('returns months ago for 5 weeks to 12 months', () => {
		assert.strictEqual(
			format_relative_time('2026-01-15T12:00:00Z', t('2026-03-15T12:00:00Z')),
			'1mo ago'
		);
		assert.strictEqual(
			format_relative_time('2026-01-15T12:00:00Z', t('2026-07-15T12:00:00Z')),
			'6mo ago'
		);
		assert.strictEqual(
			format_relative_time('2026-01-15T12:00:00Z', t('2026-12-01T12:00:00Z')),
			'10mo ago'
		);
	});

	test('returns years ago for 12 months or more', () => {
		assert.strictEqual(
			format_relative_time('2026-01-15T12:00:00Z', t('2027-01-20T12:00:00Z')),
			'1y ago'
		);
		assert.strictEqual(
			format_relative_time('2026-01-15T12:00:00Z', t('2029-06-15T12:00:00Z')),
			'3y ago'
		);
	});

	test('returns one year from 12 months, before 365 days are up', () => {
		const now = t('2027-01-15T12:00:00Z');
		const days_ago = (days: number): number => now - days * 86_400_000;
		assert.strictEqual(format_relative_time(days_ago(359), now), '11mo ago');
		assert.strictEqual(format_relative_time(days_ago(360), now), '1y ago');
		assert.strictEqual(format_relative_time(days_ago(364), now), '1y ago');
		assert.strictEqual(format_relative_time(days_ago(-360), now), 'in 1y');
	});

	test('returns "just now" for invalid date string', () => {
		assert.strictEqual(format_relative_time('garbage', Date.now()), 'just now');
	});

	test('returns "just now" for small clock skew (under 1 minute)', () => {
		assert.strictEqual(
			format_relative_time('2026-01-15T12:00:30Z', t('2026-01-15T12:00:00Z')),
			'just now'
		);
	});

	test('returns future relative time for timestamps ahead', () => {
		assert.strictEqual(
			format_relative_time('2026-01-15T12:05:00Z', t('2026-01-15T12:00:00Z')),
			'in 5m'
		);
	});

	test('returns future hours', () => {
		assert.strictEqual(
			format_relative_time('2026-01-15T15:00:00Z', t('2026-01-15T12:00:00Z')),
			'in 3h'
		);
	});

	test('returns future days', () => {
		assert.strictEqual(
			format_relative_time('2026-01-18T12:00:00Z', t('2026-01-15T12:00:00Z')),
			'in 3d'
		);
	});

	test('returns future weeks', () => {
		assert.strictEqual(
			format_relative_time('2026-01-29T12:00:00Z', t('2026-01-15T12:00:00Z')),
			'in 2w'
		);
	});

	test('returns future months', () => {
		assert.strictEqual(
			format_relative_time('2026-07-15T12:00:00Z', t('2026-01-15T12:00:00Z')),
			'in 6mo'
		);
	});

	test('returns "just now" at exactly 0 diff', () => {
		const now = t('2026-01-15T12:00:00Z');
		assert.strictEqual(format_relative_time('2026-01-15T12:00:00Z', now), 'just now');
	});

	test('returns "1m ago" at exactly 1 minute', () => {
		assert.strictEqual(
			format_relative_time('2026-01-15T12:00:00Z', t('2026-01-15T12:01:00Z')),
			'1m ago'
		);
	});

	test('accepts a number timestamp', () => {
		const now = t('2026-01-15T12:05:00Z');
		assert.strictEqual(format_relative_time(t('2026-01-15T12:00:00Z'), now), '5m ago');
	});

	test('accepts a Date timestamp', () => {
		const now = t('2026-01-15T12:05:00Z');
		assert.strictEqual(format_relative_time(new Date('2026-01-15T12:00:00Z'), now), '5m ago');
	});
});

describe('format_uptime', () => {
	test('formats seconds', () => {
		assert.strictEqual(format_uptime(0), '0s');
		assert.strictEqual(format_uptime(1000), '1s');
		assert.strictEqual(format_uptime(45000), '45s');
		assert.strictEqual(format_uptime(59999), '59s');
	});

	test('formats minutes', () => {
		assert.strictEqual(format_uptime(60000), '1m');
		assert.strictEqual(format_uptime(720000), '12m');
		assert.strictEqual(format_uptime(3599999), '59m');
	});

	test('formats hours', () => {
		assert.strictEqual(format_uptime(3600000), '1h');
		assert.strictEqual(format_uptime(7200000), '2h');
	});

	test('formats hours with remaining minutes', () => {
		assert.strictEqual(format_uptime(5400000), '1h 30m');
		assert.strictEqual(format_uptime(11700000), '3h 15m');
	});

	test('formats days', () => {
		assert.strictEqual(format_uptime(86400000), '1d');
		assert.strictEqual(format_uptime(172800000), '2d');
	});

	test('formats days with remaining hours', () => {
		assert.strictEqual(format_uptime(90000000), '1d 1h');
		assert.strictEqual(format_uptime(183600000), '2d 3h');
	});

	test('formats negative input using absolute value', () => {
		assert.strictEqual(format_uptime(-5000), '-5s');
		assert.strictEqual(format_uptime(-120000), '-2m');
		assert.strictEqual(format_uptime(-7200000), '-2h');
	});

	test('formats sub-second as 0s', () => {
		assert.strictEqual(format_uptime(500), '0s');
		assert.strictEqual(format_uptime(999), '0s');
	});
});

describe('truncate_middle', () => {
	test('returns original string when within max length', () => {
		assert.strictEqual(truncate_middle('short', 10), 'short');
	});

	test('returns original string when exactly max length', () => {
		assert.strictEqual(truncate_middle('12345', 5), '12345');
	});

	test('truncates with ellipsis in the middle', () => {
		assert.strictEqual(truncate_middle('abcdefghij', 7), 'abc…hij');
	});

	test('handles even split', () => {
		assert.strictEqual(truncate_middle('abcdefgh', 5), 'ab…gh');
	});

	test('favors start when odd available chars', () => {
		assert.strictEqual(truncate_middle('abcdefgh', 6), 'abc…gh');
	});

	test('handles UUID-length strings', () => {
		const uuid = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
		const result = truncate_middle(uuid, 12);
		assert.strictEqual(result.length, 12);
		assert.ok(result.startsWith('a1b2c'));
		assert.ok(result.endsWith('7890'));
	});

	test('custom separator', () => {
		assert.strictEqual(truncate_middle('abcdefghij', 7, '..'), 'abc..ij');
	});

	test('handles max_length smaller than separator', () => {
		assert.strictEqual(truncate_middle('abcdefgh', 0), '');
	});

	test('multi-char separator truncated to max_length', () => {
		assert.strictEqual(truncate_middle('abcdefgh', 2, '...'), '..');
		assert.strictEqual(truncate_middle('abcdefgh', 1, '...'), '.');
	});
});

describe('truncate_uuid', () => {
	test('truncates a UUID to 12 characters', () => {
		const uuid = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
		const result = truncate_uuid(uuid);
		assert.strictEqual(result.length, 12);
		assert.ok(result.includes('…'));
	});

	test('passes through short strings unchanged', () => {
		assert.strictEqual(truncate_uuid('short'), 'short');
	});
});

describe('format_datetime_local', () => {
	test('formats ISO string to readable UTC datetime', () => {
		assert.strictEqual(
			format_datetime_local('2026-03-21T14:30:00.000Z'),
			'2026-03-21 14:30:00 UTC'
		);
	});

	test('formats Date object', () => {
		assert.strictEqual(
			format_datetime_local(new Date('2026-01-15T08:00:00.000Z')),
			'2026-01-15 08:00:00 UTC'
		);
	});

	test('formats numeric timestamp', () => {
		const ms = new Date('2026-06-01T12:00:00.000Z').getTime();
		assert.strictEqual(format_datetime_local(ms), '2026-06-01 12:00:00 UTC');
	});

	test('returns empty string for invalid date', () => {
		assert.strictEqual(format_datetime_local('garbage'), '');
	});

	test('strips sub-second precision', () => {
		assert.strictEqual(
			format_datetime_local('2026-03-21T14:30:45.123Z'),
			'2026-03-21 14:30:45 UTC'
		);
	});
});

describe('format_audit_metadata', () => {
	const format_audit_metadata_en = (
		event_type: string,
		metadata: Record<string, unknown> | null
	): string => format_audit_metadata(event_type, metadata, FUZ_APP_TEXTS_EN);

	test('returns empty string for null metadata', () => {
		assert.strictEqual(format_audit_metadata_en('login', null), '');
	});

	test('login shows username', () => {
		assert.strictEqual(format_audit_metadata_en('login', { username: 'alice' }), 'user: alice');
	});

	test('login returns empty for missing username', () => {
		assert.strictEqual(format_audit_metadata_en('login', {}), '');
	});

	test('logout truncates session_id, as session_revoke does', () => {
		const metadata = { session_id: 'abcdef1234567890abcdef1234567890' };
		assert.strictEqual(format_audit_metadata_en('logout', metadata), 'session: abcdef…67890');
		assert.strictEqual(
			format_audit_metadata_en('logout', metadata),
			format_audit_metadata_en('session_revoke', metadata)
		);
	});

	test('logout returns empty without session_id', () => {
		assert.strictEqual(format_audit_metadata_en('logout', {}), '');
	});

	test('bootstrap shows error', () => {
		assert.strictEqual(
			format_audit_metadata_en('bootstrap', { error: 'db failed' }),
			'error: db failed'
		);
	});

	test('bootstrap returns empty without error', () => {
		assert.strictEqual(format_audit_metadata_en('bootstrap', {}), '');
	});

	test('signup combines fields', () => {
		assert.strictEqual(
			format_audit_metadata_en('signup', {
				username: 'bob',
				invite_id: 'inv_1',
				open_signup: false
			}),
			'user: bob, via invite'
		);
	});

	test('signup with open signup', () => {
		assert.strictEqual(
			format_audit_metadata_en('signup', { username: 'bob', open_signup: true }),
			'user: bob, open signup'
		);
	});

	test('password_change shows sessions revoked', () => {
		assert.strictEqual(
			format_audit_metadata_en('password_change', { sessions_revoked: 3 }),
			'3 sessions revoked'
		);
	});

	test('session_revoke truncates session_id', () => {
		const result = format_audit_metadata_en('session_revoke', {
			session_id: 'abcdef1234567890abcdef1234567890'
		});
		assert.strictEqual(result, 'session: abcdef…67890');
	});

	test('session_revoke_all shows count', () => {
		assert.strictEqual(format_audit_metadata_en('session_revoke_all', { count: 5 }), '5 sessions');
	});

	test('token_create shows name', () => {
		assert.strictEqual(
			format_audit_metadata_en('token_create', { name: 'My Token' }),
			'"My Token"'
		);
	});

	test('token_revoke truncates token_id', () => {
		const result = format_audit_metadata_en('token_revoke', {
			token_id: 'tok_abcdef1234567890'
		});
		assert.ok(result.startsWith('token: '));
	});

	test('token_revoke_all shows count', () => {
		assert.strictEqual(format_audit_metadata_en('token_revoke_all', { count: 2 }), '2 tokens');
	});

	test('role_grant_create shows role', () => {
		assert.strictEqual(
			format_audit_metadata_en('role_grant_create', { role: 'admin' }),
			'role: admin'
		);
	});

	test('role_grant_revoke shows role', () => {
		assert.strictEqual(
			format_audit_metadata_en('role_grant_revoke', { role: 'viewer' }),
			'role: viewer'
		);
	});

	test('invite_create combines email and username', () => {
		assert.strictEqual(
			format_audit_metadata_en('invite_create', { email: 'a@b.com', username: 'alice' }),
			'email: a@b.com, user: alice'
		);
	});

	test('invite_create with only email', () => {
		assert.strictEqual(
			format_audit_metadata_en('invite_create', { email: 'a@b.com' }),
			'email: a@b.com'
		);
	});

	test('invite_delete truncates invite_id', () => {
		assert.strictEqual(
			format_audit_metadata_en('invite_delete', {
				invite_id: 'abcdef1234567890abcdef1234567890'
			}),
			'invite: abcdef…67890'
		);
	});

	test('unknown event_type returns JSON stringified metadata', () => {
		assert.strictEqual(
			format_audit_metadata_en('custom_event' as any, { key: 'value' }),
			'{"key":"value"}'
		);
	});

	test('app_settings_update shows setting change', () => {
		assert.strictEqual(
			format_audit_metadata_en('app_settings_update', {
				setting: 'open_signup',
				old_value: false,
				new_value: true
			}),
			'open_signup: false → true'
		);
	});

	test('db_admin_row_delete shows table.pk_column and truncated id', () => {
		assert.strictEqual(
			format_audit_metadata_en('db_admin_row_delete', {
				table: 'account',
				pk_column: 'id',
				id: 'abcdef1234567890abcdef1234567890'
			}),
			'account.id: abcdef…67890'
		);
	});

	test('db_admin_row_delete returns empty for missing table', () => {
		assert.strictEqual(format_audit_metadata_en('db_admin_row_delete', {}), '');
	});

	test('a single session or token reads singular', () => {
		assert.strictEqual(
			format_audit_metadata_en('password_change', { sessions_revoked: 1 }),
			'1 session revoked'
		);
		assert.strictEqual(format_audit_metadata_en('session_revoke_all', { count: 1 }), '1 session');
		assert.strictEqual(format_audit_metadata_en('token_revoke_all', { count: 1 }), '1 token');
	});

	test('words every summary through the texts, leaving data as it is', () => {
		const texts = Object.fromEntries(
			Object.keys(FUZ_APP_TEXTS_EN).map((key) => [
				key,
				(params?: Record<string, unknown>) =>
					params ? `xx:${key}:${Object.values(params).join(',')}` : `xx:${key}`
			])
		) as unknown as FuzAppTexts;
		assert.strictEqual(
			format_audit_metadata(
				'signup',
				{ username: 'bob', invite_id: 'inv_1', open_signup: true },
				texts
			),
			'xx:admin_audit_user:bob, xx:admin_audit_via_invite, xx:admin_audit_open_signup'
		);
		assert.strictEqual(
			format_audit_metadata(
				'session_revoke',
				{ session_id: 'abcdef1234567890abcdef1234567890' },
				texts
			),
			'xx:admin_audit_session:abcdef…67890'
		);
		assert.strictEqual(
			format_audit_metadata('token_revoke_all', { count: 2 }, texts),
			'xx:admin_audit_token_count:2'
		);
		assert.strictEqual(
			format_audit_metadata(
				'app_settings_update',
				{ setting: 'open_signup', old_value: false, new_value: true },
				texts
			),
			'open_signup: false → true'
		);
	});
});

describe('format_value', () => {
	test('null returns NULL', () => {
		assert.strictEqual(format_value(null), 'NULL');
	});

	test('string passes through unchanged', () => {
		assert.strictEqual(format_value('hello'), 'hello');
	});

	test('number returns string representation', () => {
		assert.strictEqual(format_value(42), '42');
	});

	test('boolean true returns "true"', () => {
		assert.strictEqual(format_value(true), 'true');
	});

	test('boolean false returns "false"', () => {
		assert.strictEqual(format_value(false), 'false');
	});

	test('object returns JSON string', () => {
		assert.strictEqual(format_value({ a: 1 }), '{"a":1}');
	});

	test('undefined returns "undefined"', () => {
		assert.strictEqual(format_value(undefined), 'undefined');
	});

	test('array returns JSON string', () => {
		assert.strictEqual(format_value([1, 2, 3]), '[1,2,3]');
	});

	test('empty string passes through', () => {
		assert.strictEqual(format_value(''), '');
	});

	test('zero returns "0"', () => {
		assert.strictEqual(format_value(0), '0');
	});

	test('NaN returns "NaN"', () => {
		assert.strictEqual(format_value(NaN), 'NaN');
	});
});

describe('count_in_window', () => {
	const start = t('2026-03-20T12:00:00Z');
	const rows = (...isos: Array<string>): Array<{ created_at: string }> =>
		isos.map((created_at) => ({ created_at }));

	test('counts only the rows inside the window', () => {
		const result = count_in_window(
			rows('2026-03-21T00:00:00Z', '2026-03-20T12:00:00Z', '2026-03-19T00:00:00Z'),
			start,
			200
		);
		assert.deepStrictEqual(result, { count: 2, label: '2' });
	});

	test('an empty list counts zero', () => {
		assert.deepStrictEqual(count_in_window([], start, 200), { count: 0, label: '0' });
	});

	test('a full list whose oldest row is inside the window reads N+', () => {
		const result = count_in_window(rows('2026-03-21T00:00:00Z', '2026-03-20T13:00:00Z'), start, 2);
		assert.deepStrictEqual(result, { count: 2, label: '2+' });
	});

	test('a full list that reaches past the window is exact', () => {
		const result = count_in_window(rows('2026-03-21T00:00:00Z', '2026-03-19T00:00:00Z'), start, 2);
		assert.deepStrictEqual(result, { count: 1, label: '1' });
	});

	test('a short list is exact even when every row is inside the window', () => {
		const result = count_in_window(rows('2026-03-21T00:00:00Z'), start, 2);
		assert.deepStrictEqual(result, { count: 1, label: '1' });
	});
});
