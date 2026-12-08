/**
 * Tests for `format_request_error` — each kind, each category, a call site's
 * reasons, and that the server's prose never shows.
 *
 * @module
 */

import { describe, assert, test } from 'vitest';

import { format_request_error, type RequestError } from '#lib/ui/request_error.ts';
import { FUZ_APP_LABELS_EN, type FuzAppLabels } from '#lib/ui/fuz_app_labels.ts';
import type { JsonrpcErrorName } from '#lib/http/jsonrpc_errors.ts';
import {
	JSONRPC_ERROR_CODES,
	jsonrpc_error_code_to_http_status
} from '#lib/http/jsonrpc_errors.ts';

const en = FUZ_APP_LABELS_EN;

const response = (
	status: number,
	code: string | null,
	message: string | null = null
): RequestError => ({
	kind: 'response',
	status,
	code,
	message
});

/** Labels that name their key and values, so a test sees which label rendered. */
const LABELS_XX = Object.fromEntries(
	Object.keys(FUZ_APP_LABELS_EN).map((key) => [
		key,
		(params?: Record<string, unknown>) =>
			params ? `xx:${key}:${Object.values(params).join(',')}` : `xx:${key}`
	])
) as unknown as FuzAppLabels;

describe('format_request_error kinds', () => {
	const cases: Array<[label: string, error: RequestError, expected: string]> = [
		[
			'an in-flight wait',
			{ kind: 'rate_limited', retry_after: 1 },
			'Too many attempts. Try again in a moment.'
		],
		[
			'five seconds',
			{ kind: 'rate_limited', retry_after: 5 },
			'Too many attempts. Try again in a moment.'
		],
		[
			'under a minute',
			{ kind: 'rate_limited', retry_after: 42 },
			'Too many attempts. Try again in 42 seconds.'
		],
		[
			'a fraction, rounded up',
			{ kind: 'rate_limited', retry_after: 5.5 },
			'Too many attempts. Try again in 6 seconds.'
		],
		[
			'one second short of a minute',
			{ kind: 'rate_limited', retry_after: 59 },
			'Too many attempts. Try again in 59 seconds.'
		],
		[
			'a minute',
			{ kind: 'rate_limited', retry_after: 60 },
			'Too many attempts. Try again in 1 minute.'
		],
		[
			'minutes, rounded up',
			{ kind: 'rate_limited', retry_after: 121 },
			'Too many attempts. Try again in 3 minutes.'
		],
		[
			'an unknown wait',
			{ kind: 'rate_limited', retry_after: null },
			'Too many attempts. Try again later.'
		],
		['no answer', { kind: 'connection', message: 'Failed to fetch' }, 'Connection failed'],
		['no answer, no cause', { kind: 'connection', message: null }, 'Connection failed'],
		['a client-side failure', { kind: 'unexpected', message: 'a bug' }, 'Something went wrong.']
	];
	test.each(cases)('%s', (_label, error, expected) => {
		assert.strictEqual(format_request_error(error, en), expected);
	});
});

describe('format_request_error categories', () => {
	const category_cases: Array<[name: JsonrpcErrorName, expected: string]> = [
		['parse_error', 'The request was not accepted.'],
		['invalid_request', 'The request was not accepted.'],
		['method_not_found', 'Not found.'],
		['invalid_params', 'The request was not accepted.'],
		['internal_error', 'Something went wrong.'],
		['unauthenticated', 'You need to log in.'],
		['forbidden', 'You are not allowed to do that.'],
		['not_found', 'Not found.'],
		['conflict', 'That conflicts with what already exists.'],
		['validation_error', 'The request was not accepted.'],
		['rate_limited', 'Too many attempts. Try again later.'],
		['service_unavailable', 'The service is unavailable. Try again later.'],
		['timeout', 'The request took too long. Try again.'],
		['queue_overflow', 'The service is unavailable. Try again later.'],
		['request_cancelled', 'The request was cancelled.']
	];

	test('every code name has a case here', () => {
		assert.sameMembers(
			category_cases.map(([name]) => name),
			Object.keys(JSONRPC_ERROR_CODES)
		);
	});

	test('names that share a status share a wording, as a reason reads its status', () => {
		for (const [name, expected] of category_cases) {
			// the client makes it, never with a reason, so it keeps a wording of its own
			if (name === 'queue_overflow') continue;
			const status = jsonrpc_error_code_to_http_status(JSONRPC_ERROR_CODES[name]);
			assert.strictEqual(
				format_request_error(response(status, 'some_reason'), en),
				`${expected} (some_reason)`,
				name
			);
		}
	});

	test.each(category_cases)('%s alone reads as its category', (name, expected) => {
		const status = jsonrpc_error_code_to_http_status(JSONRPC_ERROR_CODES[name]);
		assert.strictEqual(format_request_error(response(status, name), en), expected);
	});

	test('a reason reads as its category, then the code', () => {
		assert.strictEqual(
			format_request_error(response(404, 'role_grant_not_found'), en),
			'Not found. (role_grant_not_found)'
		);
		assert.strictEqual(
			format_request_error(response(403, 'role_not_web_grantable'), en),
			'You are not allowed to do that. (role_not_web_grantable)'
		);
	});

	test('a code that is a category name reads as that category, whatever the status', () => {
		assert.strictEqual(
			format_request_error(response(500, 'service_unavailable'), en),
			'The service is unavailable. Try again later.'
		);
	});

	test('no code reads as the category its status answers', () => {
		assert.strictEqual(
			format_request_error(response(403, null), en),
			'You are not allowed to do that.'
		);
		assert.strictEqual(
			format_request_error(response(400, null), en),
			'The request was not accepted.'
		);
		assert.strictEqual(format_request_error(response(500, null), en), 'Something went wrong.');
	});

	test('a status no category answers reads as the status and code', () => {
		assert.strictEqual(format_request_error(response(502, null), en), 'Error: 502');
		assert.strictEqual(
			format_request_error(response(413, 'payload_too_large'), en),
			'Error 413: payload_too_large'
		);
	});

	test('the composition goes through error_with_code', () => {
		assert.strictEqual(
			format_request_error(response(404, 'role_grant_not_found'), LABELS_XX),
			'xx:error_with_code:xx:request_not_found,role_grant_not_found'
		);
		assert.strictEqual(
			format_request_error(response(404, 'not_found'), LABELS_XX),
			'xx:request_not_found'
		);
	});
});

describe('format_request_error reasons', () => {
	const reasons = {
		role_grant_offer_self_target: () => 'You cannot offer a role to yourself.',
		not_found: () => 'That offer is gone.'
	};

	test('a reason the call site names reads as its label', () => {
		assert.strictEqual(
			format_request_error(response(403, 'role_grant_offer_self_target'), en, reasons),
			'You cannot offer a role to yourself.'
		);
	});

	test('a category name in the reasons overrides the category', () => {
		assert.strictEqual(
			format_request_error(response(404, 'not_found'), en, reasons),
			'That offer is gone.'
		);
	});

	test('a reason not in the map reads as its category', () => {
		assert.strictEqual(
			format_request_error(response(403, 'role_grant_offer_not_authorized'), en, reasons),
			'You are not allowed to do that. (role_grant_offer_not_authorized)'
		);
	});

	test('a code naming an Object.prototype member is no reason', () => {
		for (const code of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
			const shown = format_request_error(response(403, code), en, reasons);
			assert.strictEqual(shown, `You are not allowed to do that. (${code})`);
		}
		// and no category either
		assert.strictEqual(
			format_request_error(response(418, 'constructor'), en),
			'Error 418: constructor'
		);
	});

	test('reasons never reach the other kinds', () => {
		assert.strictEqual(
			format_request_error({ kind: 'connection', message: 'x' }, en, { connection: () => 'no' }),
			'Connection failed'
		);
	});
});

describe('format_request_error never shows the message', () => {
	test('prose in any kind stays off the page', () => {
		const prose = 'SECRET server prose';
		const errors: Array<RequestError> = [
			response(403, 'forbidden', prose),
			response(404, 'role_grant_not_found', prose),
			response(502, null, prose),
			response(413, 'payload_too_large', prose),
			{ kind: 'connection', message: prose },
			{ kind: 'unexpected', message: prose }
		];
		for (const error of errors) {
			assert.notInclude(format_request_error(error, en), prose);
		}
	});
});
