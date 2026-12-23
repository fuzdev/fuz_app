/**
 * Expired-session conformance cases, against the database row's expiry
 * (`query_session_get_valid`): a read (RPC `account_verify`) and a mutation
 * (REST `POST /logout`).
 *
 * The `expired_session` principal is a fresh account's session, proven live,
 * then expired through `_testing_shorten_credential_expiry` behind its
 * still-valid signed cookie, so the cookie's own expiry check passes and the
 * row's refuses it. `parse_session_from_cookies`'s unit tests hold the cookie's.
 *
 * Every `note` cites a **public** `security.md` property (the table ships
 * in a public package — no internal-planning refs).
 *
 * @module
 */

import { ERROR_AUTHENTICATION_REQUIRED } from '#lib/http/error_schemas.ts';
import type { ConformanceCase } from '#lib/testing/cross_backend/conformance_case.ts';

export const conformance_expiry_cases: ReadonlyArray<ConformanceCase> = [
	{
		name: 'expired server-side session → account_verify → 401',
		request: { method: 'account_verify', as: 'expired_session' },
		expect: { status: 401, error_reason: ERROR_AUTHENTICATION_REQUIRED },
		note: 'security.md §Session Security — sessions are server-side and DB-resident; an auth_session row past its expires_at is not authenticated, even when the signed cookie envelope itself is still valid'
	},
	{
		name: 'expired server-side session → POST /logout → 401',
		request: { method: '/logout', as: 'expired_session' },
		expect: { status: 401, error_reason: ERROR_AUTHENTICATION_REQUIRED },
		note: 'security.md §Session Security — the DB-row expiry gate refuses an expired session on a mutation route too'
	}
];
