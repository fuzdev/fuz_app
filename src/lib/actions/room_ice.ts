/**
 * ICE servers for a room's peers: the env that lists them, the TURN REST
 * credential each seat gets, and a `RoomJoinExtra` answering them as the
 * join's `extra` — the TS twin of the Rust spine's `fuz_actions::room` ICE
 * module (`IceEnv`).
 *
 * A mesh room's peers connect to each other directly; the server relays only
 * their signals. To find a path across NATs a browser needs STUN servers, and
 * where no direct path exists, a TURN relay. The join answers both as
 * `extra: {ice_servers: [...]}`, an `RTCIceServer` list the client passes
 * straight to `RTCPeerConnection` (`RtcMeshOptions.ice_servers`, as a
 * function of the seat). A seat's credentials are minted at its join, so a
 * rejoin gets fresh ones.
 *
 * ## The env (`IceEnvVars`, `parse_ice_env`)
 *
 * - `FUZ_ICE_URLS` — comma-separated `stun:`, `turn:`, or `turns:` URLs.
 *   Unset is no ICE servers (`ice_servers: []`, host candidates only). A blank
 *   value, a blank entry (`a,,b`, a trailing comma), any other scheme, and an
 *   entry `RTCPeerConnection` would throw on are refused: whitespace or a
 *   control character inside, a `/`, `@`, or `#` after the scheme, no host
 *   (`turn:?transport=udp`), any query on a `stun:` URL, and a `turn:` or
 *   `turns:` query other than exactly `transport=udp` or `transport=tcp`. A
 *   refused entry is quoted with `quote_entry`'s escapes, the Rust twin's to
 *   the character.
 * - `SECRET_FUZ_TURN_SECRET` — the relay's shared secret (coturn's
 *   `static-auth-secret`, under `use-auth-secret`). Required when any URL is
 *   `turn:` or `turns:`, refused when none is, so a secret never sits unused
 *   and a relay is never listed without credentials. At least
 *   `TURN_SECRET_MIN_BYTES` UTF-8 bytes, without whitespace at either end (a
 *   templating slip the relay's config would not share).
 * - `FUZ_TURN_TTL_SECONDS` — how long a credential lives, default
 *   `DEFAULT_TURN_TTL_SECONDS`, from `TURN_TTL_SECONDS_MIN` to
 *   `TURN_TTL_SECONDS_MAX`. Refused when set without a TURN URL, as the
 *   secret is.
 *
 * Each refusal's message names the var; none quotes the secret.
 *
 * ## The credential (`turn_credential`)
 *
 * The TURN REST scheme coturn's `use-auth-secret` checks: the username is
 * `<expiry>:<user>`, the expiry in Unix seconds, and the credential is
 * `base64(HMAC-SHA1(secret, username))`, standard alphabet, padded. The relay
 * recomputes it and refuses a username whose expiry has passed. The room's
 * `<user>` is the member's id in the room (by default one per seat), opaque,
 * so the relay's logs name no account. Synchronous (`node:crypto`'s
 * `createHmac`), since the `join_extra` hook is.
 *
 * ## The answer (`ice_servers`)
 *
 * At most two entries: every STUN URL in one, without credentials, then every
 * TURN URL in one, with the seat's username and credential. One entry per kind
 * because `RTCIceServer.urls` is a list for exactly this — the URLs of one
 * relay share a credential — so a seat mints one, however many transports the
 * operator lists. The entries keep the env's URL order within each kind.
 *
 * @module
 */

import { createHmac } from 'node:crypto';
import { meta } from '@fuzdev/fuz_schema/meta.ts';
import { object, optional, parse, string, type Infer } from '@fuzdev/fuz_schema/schema.ts';
import type { Result } from '@fuzdev/fuz_util/result.ts';

import { env_integer, env_value_is_blank } from '../env/env_schemas.ts';
import type { RoomJoinExtra } from './room_actions.ts';
import { utf8_length } from './transports.ts';
// declares `sensitivity` on fuz_schema's `SchemaMeta`, for the secret's field
import '../sensitivity.ts';

/** The env var listing the ICE servers' URLs. */
export const ICE_URLS_VAR = 'FUZ_ICE_URLS';
/** The env var holding the TURN relay's shared secret. */
export const TURN_SECRET_VAR = 'SECRET_FUZ_TURN_SECRET';
/** The env var bounding a TURN credential's life. */
export const TURN_TTL_SECONDS_VAR = 'FUZ_TURN_TTL_SECONDS';

/**
 * The shortest secret `SECRET_FUZ_TURN_SECRET` admits, in UTF-8 bytes: the
 * floor the spine sets for its cookie keys (`SECRET_FUZ_COOKIE_KEYS`), since
 * this secret is as strong a key — anyone holding it mints relay credentials.
 */
export const TURN_SECRET_MIN_BYTES = 32;

/**
 * A credential's life when `FUZ_TURN_TTL_SECONDS` is unset: 12 hours, longer
 * than a call, so a seat's relay outlives the conversation it carries (the
 * relay re-checks the credential when the client refreshes its allocation, so
 * an expired one ends the relay mid-call).
 */
export const DEFAULT_TURN_TTL_SECONDS = 12 * 60 * 60;
/** The shortest life admitted: 10 minutes, coturn's default allocation lifetime. */
export const TURN_TTL_SECONDS_MIN = 10 * 60;
/**
 * The longest life admitted: 7 days. A leaked credential relays until it
 * expires, so the bound keeps that finite while leaving room for a room held
 * open for days.
 */
export const TURN_TTL_SECONDS_MAX = 7 * 24 * 60 * 60;

/**
 * The ICE env vars, as read, for a consumer's env schema
 * (`object({...BaseServerEnv.def, ...IceEnvVars.def})`); `parse_ice_env`
 * validates them, the URLs and the rules between the vars included.
 */
export const IceEnvVars = object({
	FUZ_ICE_URLS: meta(optional(string), {
		description:
			'Comma-separated stun:, turn:, or turns: URLs the room joins answer as ICE servers; unset lists none'
	}),
	SECRET_FUZ_TURN_SECRET: meta(optional(string), {
		description: `The TURN relay's shared secret (coturn's static-auth-secret), at least ${TURN_SECRET_MIN_BYTES} bytes; required when FUZ_ICE_URLS lists a turn: or turns: URL, refused otherwise`,
		sensitivity: 'secret'
	}),
	FUZ_TURN_TTL_SECONDS: meta(optional(string), {
		description: `A TURN credential's life in seconds, ${TURN_TTL_SECONDS_MIN} to ${TURN_TTL_SECONDS_MAX} (default ${DEFAULT_TURN_TTL_SECONDS}); refused without a TURN URL`
	})
});
export type IceEnvVars = Infer<typeof IceEnvVars>;

/**
 * A TURN relay's shared secret, held in a private field so logging, inspecting,
 * or serializing the object that carries it never shows it.
 */
export class TurnSecret {
	readonly #value: string;

	constructor(value: string) {
		this.#value = value;
	}

	/** The secret itself, for minting a credential. */
	expose(): string {
		return this.#value;
	}

	toString(): string {
		return 'TurnSecret(<redacted>)';
	}

	toJSON(): string {
		return this.toString();
	}
}

/** A TURN REST credential, as `RTCIceServer` takes it. */
export interface TurnCredential {
	/** `<expiry>:<user>`, the expiry in Unix seconds. */
	readonly username: string;
	/** `base64(HMAC-SHA1(secret, username))`. */
	readonly credential: string;
}

/**
 * The TURN REST credential for `user`, valid until `expires_at`: coturn's
 * `use-auth-secret` scheme (module doc).
 *
 * @param secret - the relay's shared secret
 * @param expires_at - the expiry, in Unix seconds
 * @param user - the name the relay sees (a member's id in the room)
 * @returns the username and credential
 */
export const turn_credential = (
	secret: TurnSecret,
	expires_at: number,
	user: string
): TurnCredential => {
	const username = `${expires_at}:${user}`;
	const credential = createHmac('sha1', secret.expose()).update(username).digest('base64');
	return { username, credential };
};

/** The TURN half of `IceEnv`: its URLs, the secret, and a credential's life. */
export interface TurnRelay {
	/** The `turn:` and `turns:` URLs, in the env's order, never empty. */
	readonly urls: ReadonlyArray<string>;
	readonly secret: TurnSecret;
	/** How long a credential minted at a join lives. */
	readonly ttl_seconds: number;
}

/** The ICE servers a room's joins answer (module doc). */
export interface IceEnv {
	/** The `stun:` URLs, in the env's order. */
	readonly stun_urls: ReadonlyArray<string>;
	/** The relay, when any URL is `turn:` or `turns:`. */
	readonly turn: TurnRelay | null;
}

/** One `RTCIceServer`, as the join's `extra` carries it. */
export interface IceServerJson {
	urls: Array<string>;
	username?: string;
	credential?: string;
}

// The latest `now` admitted, in Unix seconds (about the year 5138): a
// millisecond reading is above it for every date after March 1973
const UNIX_SECONDS_MAX = 10 ** 11;

// Unicode `White_Space` and control characters (`Cc`), the sets the Rust twin
// checks with `char::is_whitespace` and `char::is_control`
const WHITE_SPACE_OR_CONTROL = /[\p{White_Space}\p{Cc}]/u;
const WHITE_SPACE_EDGES = /^\p{White_Space}+|\p{White_Space}+$/gu;
const trim_white_space = (value: string): string => value.replace(WHITE_SPACE_EDGES, '');

/**
 * `entry` in double quotes, for a refusal: `"` and `\` backslash-escaped, and
 * every whitespace or control character but the space as `\u{<hex>}`, so an
 * operator sees what the value holds. The Rust twin's `quote_entry`, to the
 * character (not `JSON.stringify`, whose escapes Rust's `{:?}` doesn't match).
 */
const quote_entry = (entry: string): string => {
	let quoted = '"';
	for (const c of entry) {
		if (c === '"') quoted += '\\"';
		else if (c === '\\') quoted += '\\\\';
		else if (c !== ' ' && WHITE_SPACE_OR_CONTROL.test(c)) {
			quoted += `\\u{${c.codePointAt(0)!.toString(16)}}`;
		} else quoted += c;
	}
	return quoted + '"';
};

// each URL scheme `FUZ_ICE_URLS` takes, and the kind of server it names
const ICE_URL_SCHEMES: ReadonlyArray<readonly [prefix: string, kind: 'stun' | 'turn']> = [
	['stun:', 'stun'],
	['turn:', 'turn'],
	['turns:', 'turn']
];

/** One trimmed `FUZ_ICE_URLS` entry, or why it's refused. */
const parse_ice_url = (
	entry: string
): Result<{ kind: 'stun' | 'turn'; url: string }, { reason: string }> => {
	if (entry === '') {
		return { ok: false, reason: 'blank entry: list URLs separated by single commas' };
	}
	const quoted = quote_entry(entry);
	if (WHITE_SPACE_OR_CONTROL.test(entry)) {
		return { ok: false, reason: `${quoted}: has whitespace or a control character` };
	}
	const scheme = ICE_URL_SCHEMES.find(([prefix]) => entry.startsWith(prefix));
	if (!scheme) {
		return { ok: false, reason: `${quoted}: must start with stun:, turn:, or turns:` };
	}
	const [prefix, kind] = scheme;
	const rest = entry.slice(prefix.length);
	// the shape `RTCPeerConnection` validates, refused here so a URL every
	// browser would throw on fails the boot instead of every call
	if (/[/@#]/.test(rest)) return { ok: false, reason: `${quoted}: has a '/', '@', or '#'` };
	const query_start = rest.indexOf('?');
	const host = query_start === -1 ? rest : rest.slice(0, query_start);
	const query = query_start === -1 ? null : rest.slice(query_start + 1);
	if (host === '') return { ok: false, reason: `${quoted}: names no host` };
	if (query !== null) {
		if (kind === 'stun') return { ok: false, reason: `${quoted}: a stun: URL takes no query` };
		if (query !== 'transport=udp' && query !== 'transport=tcp') {
			return {
				ok: false,
				reason: `${quoted}: a turn: or turns: URL's only query is transport=udp or transport=tcp`
			};
		}
	}
	return { ok: true, kind, url: entry };
};

/**
 * Validate the ICE env vars (module doc): the twin of the Rust
 * `IceEnv::from_vars`, rule for rule.
 *
 * @param vars - the vars as read, `IceEnvVars` or a consumer's env holding them
 * @returns `{ok: true, value}`, or `{ok: false, message}` naming the var
 */
export const parse_ice_env = (vars: IceEnvVars): Result<{ value: IceEnv }, { message: string }> => {
	const refuse = (var_name: string, reason: string) =>
		({ ok: false, message: `${var_name}: ${reason}` }) as const;
	const stun_urls: Array<string> = [];
	const turn_urls: Array<string> = [];
	const urls = vars.FUZ_ICE_URLS;
	if (urls !== undefined) {
		if (env_value_is_blank(urls)) {
			return refuse(ICE_URLS_VAR, 'blank: set a value or leave it unset');
		}
		for (const entry of urls.split(',')) {
			const parsed = parse_ice_url(trim_white_space(entry));
			if (!parsed.ok) return refuse(ICE_URLS_VAR, parsed.reason);
			(parsed.kind === 'stun' ? stun_urls : turn_urls).push(parsed.url);
		}
	}
	const secret = vars.SECRET_FUZ_TURN_SECRET;
	const ttl = vars.FUZ_TURN_TTL_SECONDS;
	if (turn_urls.length === 0) {
		for (const [var_name, value] of [
			[TURN_SECRET_VAR, secret],
			[TURN_TTL_SECONDS_VAR, ttl]
		] as const) {
			if (value !== undefined) {
				return refuse(var_name, `set, but ${ICE_URLS_VAR} lists no turn: or turns: URL to use it`);
			}
		}
		return { ok: true, value: { stun_urls, turn: null } };
	}
	if (secret === undefined) {
		return refuse(
			TURN_SECRET_VAR,
			`required: ${ICE_URLS_VAR} lists a turn: or turns: URL, whose credentials are minted from the relay's shared secret`
		);
	}
	if (trim_white_space(secret) !== secret) {
		return refuse(TURN_SECRET_VAR, 'has whitespace at its start or end');
	}
	const secret_length = utf8_length(secret);
	if (secret_length < TURN_SECRET_MIN_BYTES) {
		return refuse(
			TURN_SECRET_VAR,
			`must be at least ${TURN_SECRET_MIN_BYTES} bytes, got ${secret_length}`
		);
	}
	let ttl_seconds = DEFAULT_TURN_TTL_SECONDS;
	if (ttl !== undefined) {
		const parsed = parse(
			env_integer({ min: TURN_TTL_SECONDS_MIN, max: TURN_TTL_SECONDS_MAX }),
			ttl
		);
		if (!parsed.ok) {
			return refuse(
				TURN_TTL_SECONDS_VAR,
				`must be a whole number of seconds between ${TURN_TTL_SECONDS_MIN} and ${TURN_TTL_SECONDS_MAX}`
			);
		}
		ttl_seconds = parsed.value;
	}
	return {
		ok: true,
		value: {
			stun_urls,
			turn: { urls: turn_urls, secret: new TurnSecret(secret), ttl_seconds }
		}
	};
};

/**
 * The `ice_servers` list for `user` at `now`: the STUN entry, then the TURN
 * entry with a credential expiring at `now` plus the relay's TTL; a kind with
 * no URLs has no entry.
 *
 * @param env - the parsed env
 * @param user - the name the relay sees (a member's id in the room)
 * @param now - the time, in whole Unix seconds
 * @returns the `RTCIceServer` list
 * @throws Error when `now` isn't whole Unix seconds — a fraction
 *   (`Date.now() / 1000` unfloored) or a millisecond reading (`Date.now()`),
 *   which would mint credentials living for millennia
 */
export const ice_servers = (env: IceEnv, user: string, now: number): Array<IceServerJson> => {
	if (!Number.isSafeInteger(now) || now < 0 || now > UNIX_SECONDS_MAX) {
		throw new Error(`ice_servers: now must be whole Unix seconds, got ${now}`);
	}
	const servers: Array<IceServerJson> = [];
	if (env.stun_urls.length > 0) servers.push({ urls: [...env.stun_urls] });
	if (env.turn) {
		const { username, credential } = turn_credential(
			env.turn.secret,
			now + env.turn.ttl_seconds,
			user
		);
		servers.push({ urls: [...env.turn.urls], username, credential });
	}
	return servers;
};

/**
 * The join's `extra` for each admitted seat: `{ice_servers}`, the member's id
 * in the room as the TURN user. An env with no URLs answers
 * `{ice_servers: []}`.
 *
 * @param env - the parsed env
 * @param now - the clock, in whole Unix seconds; default the system clock
 * @returns the `join_extra` hook for `create_room_actions`, which throws as
 *   `ice_servers` does for a clock reading that isn't whole Unix seconds
 */
export const create_ice_join_extra =
	(env: IceEnv, now: () => number = () => Math.floor(Date.now() / 1000)): RoomJoinExtra =>
	({ member_id }) => ({ ice_servers: ice_servers(env, member_id, now()) });
