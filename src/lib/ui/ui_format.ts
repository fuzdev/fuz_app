import type { FuzAppTexts } from './fuz_app_texts.ts';

/**
 * Format a timestamp as a relative time string, such as "2m ago", "3w ago",
 * "2mo ago", or "in 5m" for a future one. Under a minute either way, or for a
 * date that doesn't parse, it is "just now".
 *
 * Units round down, with a month of 30 days and a year of 365. 360 to
 * 364 days read as `1y`.
 *
 * @param timestamp - epoch milliseconds when a number
 */
export const format_relative_time = (
	timestamp: string | number | Date,
	now: number = Date.now()
): string => {
	const ts =
		typeof timestamp === 'number'
			? timestamp
			: timestamp instanceof Date
				? timestamp.getTime()
				: new Date(timestamp).getTime();
	const diff_ms = now - ts;
	if (Number.isNaN(diff_ms)) return 'just now';
	const abs_ms = Math.abs(diff_ms);
	const past = diff_ms >= 0;
	const abs_mins = Math.floor(abs_ms / 60000);
	const abs_hours = Math.floor(abs_ms / 3600000);
	const abs_days = Math.floor(abs_ms / 86400000);
	const abs_weeks = Math.floor(abs_days / 7);
	const abs_months = Math.floor(abs_days / 30);
	const abs_years = Math.floor(abs_days / 365);

	if (abs_mins <= 0) return 'just now';
	const suffix = past ? ' ago' : '';
	const prefix = past ? '' : 'in ';
	if (abs_mins < 60) return `${prefix}${abs_mins}m${suffix}`;
	if (abs_hours < 24) return `${prefix}${abs_hours}h${suffix}`;
	if (abs_days < 7) return `${prefix}${abs_days}d${suffix}`;
	if (abs_weeks < 5) return `${prefix}${abs_weeks}w${suffix}`;
	if (abs_months < 12) return `${prefix}${abs_months}mo${suffix}`;
	// 12 months of 30 days fall short of a year of 365
	return `${prefix}${Math.max(1, abs_years)}y${suffix}`;
};

/**
 * Format a duration in milliseconds as its one or two largest units, rounded
 * down, such as "45s", "12m", "3h 15m", or "2d 5h".
 */
export const format_uptime = (ms: number): string => {
	if (ms < 0) return `-${format_uptime(-ms)}`;
	const seconds = Math.floor(ms / 1000);
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	const remaining_mins = minutes % 60;
	if (hours < 24) return remaining_mins > 0 ? `${hours}h ${remaining_mins}m` : `${hours}h`;
	const days = Math.floor(hours / 24);
	const remaining_hours = hours % 24;
	return remaining_hours > 0 ? `${days}d ${remaining_hours}h` : `${days}d`;
};

/**
 * Shorten a string to `max_length`, separator included, by cutting its middle.
 * One that fits is returned as it is.
 */
export const truncate_middle = (str: string, max_length: number, separator = '…'): string => {
	if (str.length <= max_length) return str;
	const available = max_length - separator.length;
	if (available <= 0) return separator.slice(0, max_length);
	const start_length = Math.ceil(available / 2);
	const end_length = Math.floor(available / 2);
	return str.slice(0, start_length) + separator + str.slice(str.length - end_length);
};

/** Truncate a UUID to 12 characters for display, like `a1b2c3…27890`. */
export const truncate_uuid = (uuid: string): string => truncate_middle(uuid, 12);

/**
 * Format an arbitrary value for table cell display: `null` as `NULL`, an object
 * as its JSON, anything else as its string.
 *
 * @throws TypeError when an object has no JSON, such as one holding a bigint or a cycle
 */
export const format_value = (value: unknown): string => {
	if (value === null) return 'NULL';
	if (value === undefined) return 'undefined';
	if (typeof value === 'object') return JSON.stringify(value);
	if (typeof value === 'string') return value;
	if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint')
		return String(value);
	if (typeof value === 'symbol') return value.toString();
	// only functions reach here, whose source text is the intended display
	// eslint-disable-next-line @typescript-eslint/no-base-to-string
	return String(value);
};

/**
 * Format a timestamp as an absolute datetime string for title attributes, in
 * UTC despite the name.
 *
 * @returns a datetime like `"2026-03-21 14:30:00 UTC"`, or `''` for a date that doesn't parse
 */
export const format_datetime_local = (timestamp: string | number | Date): string => {
	const date = timestamp instanceof Date ? timestamp : new Date(timestamp);
	if (Number.isNaN(date.getTime())) return '';
	return date
		.toISOString()
		.replace('T', ' ')
		.replace(/\.\d+Z$/, ' UTC');
};

/**
 * Count the rows of a newest-first list created at or after `window_start`,
 * for a list fetched with a row cap. The label reads `N+` when the cap may cut
 * the window off — the list is full and its oldest row is still inside the
 * window.
 *
 * @param window_start - epoch milliseconds
 */
export const count_in_window = (
	rows: ReadonlyArray<{ created_at: string }>,
	window_start: number,
	cap: number
): { count: number; label: string } => {
	let count = 0;
	for (const row of rows) if (Date.parse(row.created_at) >= window_start) count++;
	const oldest = rows.at(-1);
	const cut_off =
		rows.length >= cap && oldest !== undefined && Date.parse(oldest.created_at) >= window_start;
	return { count, label: cut_off ? `${count}+` : String(count) };
};

/**
 * Summarize an audit event's metadata by event type, worded through the texts'
 * `admin_audit_*` entries. `app_settings_update` and `db_admin_row_delete` show
 * only data, in a fixed format. Ids and a deleted row's key are truncated. An
 * event type with no summary of its own, builtin or consumer, reads as the
 * metadata's JSON.
 *
 * @returns the summary, or `''` when `metadata` is `null` or has nothing its event type's summary shows
 */
export const format_audit_metadata = (
	event_type: string,
	metadata: Record<string, unknown> | null,
	texts: FuzAppTexts
): string => {
	if (!metadata) return '';
	switch (event_type) {
		case 'login':
			return metadata.username
				? texts.admin_audit_user({ username: metadata.username as string })
				: '';
		case 'bootstrap':
			return metadata.error ? texts.admin_audit_error({ error: metadata.error as string }) : '';
		case 'signup':
			return [
				metadata.username ? texts.admin_audit_user({ username: metadata.username as string }) : '',
				metadata.invite_id ? texts.admin_audit_via_invite() : '',
				metadata.open_signup ? texts.admin_audit_open_signup() : ''
			]
				.filter(Boolean)
				.join(', ');
		case 'password_change':
			return metadata.sessions_revoked != null
				? texts.admin_audit_sessions_revoked({ count: metadata.sessions_revoked as number })
				: '';
		case 'logout':
		case 'session_revoke':
			return metadata.session_id
				? texts.admin_audit_session({ id: truncate_middle(metadata.session_id as string, 12) })
				: '';
		case 'session_revoke_all':
			return metadata.count != null
				? texts.admin_audit_session_count({ count: metadata.count as number })
				: '';
		case 'token_create':
			return metadata.name ? texts.admin_audit_token_name({ name: metadata.name as string }) : '';
		case 'token_revoke':
			return metadata.token_id
				? texts.admin_audit_token({ id: truncate_middle(metadata.token_id as string, 12) })
				: '';
		case 'token_revoke_all':
			return metadata.count != null
				? texts.admin_audit_token_count({ count: metadata.count as number })
				: '';
		case 'role_grant_create':
		case 'role_grant_revoke':
			return metadata.role ? texts.admin_audit_role({ role: metadata.role as string }) : '';
		case 'invite_create':
			return [
				metadata.email ? texts.admin_audit_email({ email: metadata.email as string }) : '',
				metadata.username ? texts.admin_audit_user({ username: metadata.username as string }) : ''
			]
				.filter(Boolean)
				.join(', ');
		case 'invite_delete':
			return metadata.invite_id
				? texts.admin_audit_invite({ id: truncate_middle(metadata.invite_id as string, 12) })
				: '';
		case 'app_settings_update':
			return metadata.setting
				? `${metadata.setting as string}: ${JSON.stringify(metadata.old_value)} → ${JSON.stringify(
						metadata.new_value
					)}`
				: '';
		case 'db_admin_row_delete':
			return metadata.table
				? `${metadata.table as string}.${metadata.pk_column as string}: ${truncate_middle(
						metadata.id as string,
						12
					)}`
				: '';
		default:
			return JSON.stringify(metadata);
	}
};
