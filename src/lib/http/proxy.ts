/**
 * Trusted proxy configuration and middleware.
 *
 * Resolves the client IP from `X-Forwarded-For` only when the TCP connection
 * originates from a configured trusted proxy. Without this middleware,
 * `get_client_ip` returns `'unknown'`.
 *
 * @module
 */

import type { Context, MiddlewareHandler } from 'hono';
import { convertIPv4ToBinary, convertIPv6ToBinary, distinctRemoteAddr } from 'hono/utils/ipaddr';
import type { Logger } from '@fuzdev/fuz_util/log.ts';

import type { MiddlewareSpec } from './middleware_spec.ts';
import { canonicalize_ip, IP_LITERAL_CHARS } from './ip_canonical.ts';
import { CONNECTION_IP_KEY } from '../hono_context.ts';

/**
 * Normalize an IP address for matching and storage: IPv6 in RFC 5952 form, an
 * IPv4-mapped address as plain IPv4 (`canonicalize_ip`). A malformed input comes
 * back lowercased and otherwise as given, so `validate_ip_strict` still refuses it.
 */
export const normalize_ip = (ip: string): string => canonicalize_ip(ip);

export interface ProxyOptions {
	/** Trusted proxy IPs or CIDR ranges (e.g. `'127.0.0.1'`, `'10.0.0.0/8'`, `'::1'`). */
	trusted_proxies: ReadonlyArray<string>;
	/**
	 * Extract the raw TCP connection IP from the Hono context. When it answers
	 * `undefined`, `client_ip` is `'unknown'`.
	 */
	get_connection_ip: (c: Context) => string | undefined;
	/**
	 * Warned when there is no connection IP, and when every forwarded entry is a
	 * trusted proxy. An `X-Forwarded-For` from an untrusted connection logs at
	 * debug. One discarded for a malformed entry logs nothing.
	 */
	log?: Logger;
}

/**
 * A parsed proxy entry, from `parse_proxy_entry`. One built by hand needs an
 * `address` in `normalize_ip`'s form, or it matches nothing.
 */
export type ParsedProxy =
	| { type: 'ip'; address: string }
	| { type: 'cidr'; network: bigint; prefix: number; address_type: 'IPv4' | 'IPv6' };

/**
 * Parse a trusted proxy entry: a plain IP (`'127.0.0.1'`, `'::1'`), which is
 * normalized, or a CIDR range (`'10.0.0.0/8'`, `'fe80::/10'`).
 *
 * Anything else is refused, a port, brackets, or a zone included, and so are
 * three kinds of range:
 *
 * - one with host bits set (`10.0.0.5/8`)
 * - one of IPv4-mapped addresses (`::ffff:10.0.0.0/104`): write it as IPv4
 * - a `/0` of either family. It trusts every client as a proxy, so the client's
 *   own `X-Forwarded-For` would choose the IP every per-IP limiter keys on
 *
 * @throws Error naming the entry, when it is refused
 */
export const parse_proxy_entry = (entry: string): ParsedProxy => {
	const slash_index = entry.indexOf('/');
	if (slash_index === -1) {
		const normalized = normalize_ip(entry);
		if (!validate_ip_strict(normalized)) {
			throw new Error(`Invalid proxy IP: ${entry}`);
		}
		return { type: 'ip', address: normalized };
	}
	const network_str = entry.substring(0, slash_index);
	const prefix_str = entry.substring(slash_index + 1);
	const prefix = parseInt(prefix_str, 10);
	if (Number.isNaN(prefix)) {
		throw new Error(`Invalid CIDR prefix (not a number): ${entry}`);
	}
	if (prefix < 0) {
		throw new Error(`Invalid CIDR prefix (negative): ${entry}`);
	}
	if (String(prefix) !== prefix_str) {
		throw new Error(`Invalid CIDR prefix (not an integer): ${entry}`);
	}
	const address_type = validate_ip_strict(network_str);
	if (!address_type) {
		throw new Error(`Invalid proxy CIDR: ${entry}`);
	}
	if (prefix === 0) {
		throw new Error(`CIDR prefix 0 trusts every address as a proxy: ${entry}`);
	}
	if (address_type === 'IPv4') {
		if (prefix > 32) {
			throw new Error(`Invalid CIDR prefix for IPv4 (max 32): ${entry}`);
		}
		const network = convertIPv4ToBinary(network_str);
		const host_mask = prefix === 32 ? 0n : (1n << BigInt(32 - prefix)) - 1n;
		if ((network & host_mask) !== 0n) {
			throw new Error(`Non-network-aligned CIDR (host bits set): ${entry}`);
		}
		return { type: 'cidr', network, prefix, address_type };
	}
	if (prefix > 128) {
		throw new Error(`Invalid CIDR prefix for IPv6 (max 128): ${entry}`);
	}
	// an IPv4-mapped address is matched as IPv4, so a mapped range would match nothing
	if (prefix > 32 && validate_ip_strict(normalize_ip(network_str)) === 'IPv4') {
		throw new Error(`Invalid CIDR prefix for IPv4 (max 32): ${entry}`);
	}
	const network = convertIPv6ToBinary(network_str);
	const host_mask = prefix === 128 ? 0n : (1n << BigInt(128 - prefix)) - 1n;
	if ((network & host_mask) !== 0n) {
		throw new Error(`Non-network-aligned CIDR (host bits set): ${entry}`);
	}
	return { type: 'cidr', network, prefix, address_type };
};

const cidr_contains = (
	ip_binary: bigint,
	network: bigint,
	prefix: number,
	total_bits: number
): boolean => {
	const shift = BigInt(total_bits - prefix);
	return ip_binary >> shift === network >> shift;
};

/**
 * The address family of a bare IP address, or `undefined` for anything else: a
 * port, brackets, a zone, whitespace. An IPv4-mapped address is `'IPv6'` unless
 * `normalize_ip` ran first.
 *
 * Check an IP string from an untrusted source with it before using the string
 * as a key (rate limiting, audit rows) or passing it to Hono's
 * `convertIPv4ToBinary` or `convertIPv6ToBinary`, which can throw on a malformed one.
 */
export const validate_ip_strict = (ip: string): 'IPv4' | 'IPv6' | undefined => {
	// both checks are needed: this one refuses a zone, which the conversion accepts
	// on a link-local address, and the conversion refuses text such as `dead:beef`
	if (!IP_LITERAL_CHARS.test(ip)) return undefined;
	const type = distinctRemoteAddr(ip);
	if (!type) return undefined;
	try {
		if (type === 'IPv4') convertIPv4ToBinary(ip);
		else convertIPv6ToBinary(ip);
		return type;
	} catch {
		return undefined;
	}
};

/**
 * Whether `ip`, normalized, matches any entry in the trusted proxy list.
 * A malformed `ip` matches nothing.
 */
export const is_trusted_ip = (ip: string, proxies: Array<ParsedProxy>): boolean => {
	const normalized = normalize_ip(ip);
	const address_type = validate_ip_strict(normalized);
	if (!address_type) return false;

	for (const proxy of proxies) {
		if (proxy.type === 'ip') {
			if (proxy.address === normalized) return true;
			continue;
		}
		// CIDR match — skip mismatched address families
		if (proxy.address_type !== address_type) continue;
		if (address_type === 'IPv4') {
			if (cidr_contains(convertIPv4ToBinary(normalized), proxy.network, proxy.prefix, 32))
				return true;
		} else {
			if (cidr_contains(convertIPv6ToBinary(normalized), proxy.network, proxy.prefix, 128))
				return true;
		}
	}
	return false;
};

/**
 * Resolve the real client IP from an `X-Forwarded-For` header value.
 *
 * Walks right-to-left past trusted proxies, and returns the first untrusted
 * entry, normalized. If every entry is trusted, returns the leftmost one, which
 * is likely a misconfiguration. Empty entries are dropped first.
 *
 * The walk **stops** at a malformed entry (`validate_ip_strict`), such as
 * `ip:port` or `unknown`: no trusted hop vouched for what is left of it, so
 * skipping it could let a client pick its own rate-limit key. The clients behind
 * a trusted proxy that appends such an entry then share one bucket, the
 * connection IP's, so have the proxy append a bare IP (`docs/security.md`
 * §Trusted Proxy / Client IP).
 *
 * @param forwarded_for - the `X-Forwarded-For` header value
 * @param proxies - parsed trusted proxy entries
 * @returns the client IP, or `undefined` if the header holds no entry or the walk met a malformed one
 */
export const resolve_client_ip = (
	forwarded_for: string,
	proxies: Array<ParsedProxy>
): string | undefined => {
	const entries: Array<string> = [];
	for (const raw of forwarded_for.split(',')) {
		const trimmed = raw.trim();
		if (trimmed) entries.push(normalize_ip(trimmed));
	}
	if (entries.length === 0) return undefined;

	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i]!;
		if (!validate_ip_strict(entry)) return undefined;
		if (!is_trusted_ip(entry, proxies)) {
			return entry;
		}
	}
	// Every entry was valid and trusted — the leftmost one; the
	// misconfiguration warn in the middleware fires on it.
	return entries[0];
};

/**
 * Create a Hono middleware that resolves the client IP from trusted proxies.
 *
 * Sets `client_ip` on the Hono context, normalized, for `get_client_ip`:
 *
 * 1. No `X-Forwarded-For`: the connection IP.
 * 2. The connection is not from a trusted proxy: the connection IP. The header
 *    is ignored, since a direct client can write anything in it.
 * 3. The connection is from a trusted proxy: what `resolve_client_ip` reads from
 *    the header, or the connection IP when it reads none.
 *
 * @mutates `c.var.client_ip` - set to the resolved (or `'unknown'`) client IP per request
 * @mutates `c.var.connection_ip` - set to the connection's peer address, `null` when the runtime gave none (`CONNECTION_IP_KEY`)
 * @throws Error if any entry in `options.trusted_proxies` is invalid (`parse_proxy_entry`), when the middleware is created
 */
export const create_proxy_middleware = (options: ProxyOptions): MiddlewareHandler => {
	const parsed_proxies = options.trusted_proxies.map(parse_proxy_entry);
	const { log } = options;

	return async (c, next) => {
		const connection_ip = options.get_connection_ip(c);
		const forwarded_for = c.req.header('x-forwarded-for');

		let client_ip: string;

		if (!forwarded_for) {
			// No proxy header — use connection IP directly
			client_ip = connection_ip ? normalize_ip(connection_ip) : 'unknown';
			if (!connection_ip) {
				log?.warn('Connection IP is undefined — client_ip set to unknown');
			}
		} else if (!connection_ip || !is_trusted_ip(connection_ip, parsed_proxies)) {
			// Header present but connection is untrusted — ignore spoofed header
			client_ip = connection_ip ? normalize_ip(connection_ip) : 'unknown';
			if (connection_ip) {
				log?.debug('XFF ignored — connection from untrusted IP:', connection_ip);
			} else {
				log?.warn('Connection IP is undefined with XFF present — client_ip set to unknown');
			}
		} else {
			// Connection from a trusted proxy — resolve from header
			const resolved = resolve_client_ip(forwarded_for, parsed_proxies);
			if (!resolved) {
				client_ip = normalize_ip(connection_ip);
			} else {
				client_ip = resolved;
				// all XFF entries were trusted — likely misconfiguration
				if (is_trusted_ip(resolved, parsed_proxies)) {
					log?.warn('All XFF entries are trusted — possible misconfiguration:', forwarded_for);
				}
			}
		}

		c.set('client_ip', client_ip);
		c.set(CONNECTION_IP_KEY, connection_ip ?? null);
		await next();
	};
};

/**
 * Create a middleware spec for trusted proxy resolution, on every path.
 *
 * Apply before auth middleware so `client_ip` is available for rate limiting.
 *
 * @throws Error if any entry in `options.trusted_proxies` is invalid (`parse_proxy_entry`)
 */
export const create_proxy_middleware_spec = (options: ProxyOptions): MiddlewareSpec => ({
	name: 'trusted_proxy',
	path: '*',
	handler: create_proxy_middleware(options)
});
