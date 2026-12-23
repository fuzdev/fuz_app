/**
 * IP address canonicalization: one string for every spelling of an address,
 * in RFC 5952 form for IPv6 and plain dotted form for IPv4-mapped IPv6.
 *
 * Without it, `::1`, `::0001` and `0:0:0:0:0:0:0:1` are three strings for one
 * address, as are `::ffff:127.0.0.1`, `::ffff:7f00:1` and `127.0.0.1`. An
 * attacker who can choose the spelling (behind a proxy that forwards it as
 * sent) would get a fresh rate-limit bucket for each, and pollute the audit
 * log's IPs.
 *
 * `canonicalize_ip` is the twin of the Rust spine's `fuz_http::normalize_ip`.
 *
 * The module imports nothing: the action dispatcher keys its IP limiter
 * through it, so it must not pull the optional `hono` peer.
 *
 * @module
 */

/** A dotted-quad IPv4 address: four decimal octets, 0–255, no leading zeros. */
const IPV4_REGEX =
	/^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])$/;

/** One IPv6 group: one to four hex digits. */
const IPV6_GROUP_REGEX = /^[0-9a-fA-F]{1,4}$/;

/**
 * Parse a dotted-quad IPv4 address to its 32-bit value.
 *
 * Four decimal octets, each 0–255 with no leading zeros (`01.2.3.4` is
 * refused, as Rust's `Ipv4Addr::from_str` refuses it).
 *
 * @returns the address as an unsigned 32-bit number, or `null` when `ip` isn't one
 */
export const parse_ipv4_bits = (ip: string): number | null => {
	if (!IPV4_REGEX.test(ip)) return null;
	let bits = 0;
	for (const octet of ip.split('.')) bits = bits * 256 + Number(octet);
	return bits;
};

/**
 * Parse the colon-separated groups on one side of a `::` (or the whole
 * address when there is none), `null` on a malformed one. Only the last group
 * of the address may be a dotted-quad IPv4 tail, which fills two groups.
 */
const parse_ipv6_groups = (part: string, allow_ipv4_tail: boolean): Array<number> | null => {
	if (part === '') return [];
	const pieces = part.split(':');
	const groups: Array<number> = [];
	for (let i = 0; i < pieces.length; i++) {
		const piece = pieces[i]!;
		if (allow_ipv4_tail && i === pieces.length - 1 && piece.includes('.')) {
			const ipv4 = parse_ipv4_bits(piece);
			if (ipv4 === null) return null;
			groups.push(Math.floor(ipv4 / 0x10000), ipv4 % 0x10000);
		} else if (IPV6_GROUP_REGEX.test(piece)) {
			groups.push(parseInt(piece, 16));
		} else {
			return null;
		}
	}
	return groups;
};

/**
 * Parse an IPv6 address to its 128-bit value.
 *
 * The grammar of Rust's `Ipv6Addr::from_str`: eight groups of one to four
 * hex digits (either case), or fewer around a single `::` standing for one or
 * more zero groups, the last two groups optionally written as a dotted-quad
 * IPv4 address. No zone (`%eth0`) — callers strip it first.
 *
 * @returns the address as a `bigint` in `[0, 2^128)`, or `null` when `ip` isn't one
 */
export const parse_ipv6_bits = (ip: string): bigint | null => {
	const halves = ip.split('::');
	let groups: Array<number>;
	if (halves.length === 1) {
		const all = parse_ipv6_groups(ip, true);
		if (all === null || all.length !== 8) return null;
		groups = all;
	} else if (halves.length === 2) {
		const head = parse_ipv6_groups(halves[0]!, false);
		const tail = parse_ipv6_groups(halves[1]!, true);
		if (head === null || tail === null || head.length + tail.length > 7) return null;
		groups = [...head, ...new Array<number>(8 - head.length - tail.length).fill(0), ...tail];
	} else {
		return null;
	}
	let bits = 0n;
	for (const group of groups) bits = (bits << 16n) | BigInt(group);
	return bits;
};

/**
 * Allowed character set for a bare IP literal.
 *
 * Hex digits, `.` and `:`. It refuses what a bare literal never holds, such as
 * brackets, whitespace and a zone's `%`. A match is not a valid address:
 * `999.1` and `dead` both match.
 *
 * `validate_ip_strict` (`http/proxy.ts`) filters with it too, so a looser set
 * weakens that check.
 */
export const IP_LITERAL_CHARS = /^[0-9a-fA-F.:]+$/;

/**
 * Canonicalize an IP address string.
 *
 * An IPv6 address comes back in RFC 5952 form, and an IPv4-mapped one as plain
 * IPv4. Anything that isn't a bare IP literal, one with a port, a zone or
 * brackets included, comes back lowercased and otherwise as given, for a
 * strict validator (`validate_ip_strict`) to refuse.
 *
 * Idempotent.
 *
 * @example
 * ```ts
 * canonicalize_ip('2001:0DB8::0001'); // => '2001:db8::1'
 * canonicalize_ip('0:0:0:0:0:ffff:7f00:1'); // => '127.0.0.1'
 * canonicalize_ip('::ffff:1'); // => '::ffff:1', not IPv4-mapped: that is 0:0:0:0:0:0:ffff:1
 * canonicalize_ip('127.0.0.1'); // => '127.0.0.1'
 * canonicalize_ip('203.0.113.1:8080'); // => '203.0.113.1:8080'
 * canonicalize_ip('UNKNOWN'); // => 'unknown'
 * ```
 */
export const canonicalize_ip = (ip: string): string => {
	const lowered = ip.toLowerCase();
	// Strict char-set filter — reject brackets, whitespace, control bytes,
	// letters g-z, and `%` (so a zone) before invoking the parser, so a
	// malformed form passes through for downstream `validate_ip_strict` to
	// reject
	if (!IP_LITERAL_CHARS.test(lowered)) return lowered;

	// IPv4's dotted-decimal form is already canonical — no transform needed.
	// Malformed forms (`999.999.999.999`) fail both parsers and pass through.
	if (parse_ipv4_bits(lowered) !== null) return lowered;
	const bits = parse_ipv6_bits(lowered);
	if (bits === null) return lowered;
	const canonical = ipv6_bigint_to_canonical(bits);
	// Strip `::ffff:` after the canonical emit, which writes the full-hex
	// spelling (`::ffff:7f00:1`) dotted too, and only when it is dotted IPv4-mapped
	// (`::ffff:X.X.X.X`). Pure IPv6 values that happen to start with
	// `::ffff:` (e.g. `::ffff:1` → `0:0:0:0:0:0:ffff:1`, where group[5] is 0
	// not 0xffff) emit without the dot and are preserved.
	if (canonical.startsWith('::ffff:') && canonical.substring(7).includes('.')) {
		return canonical.substring(7);
	}
	return canonical;
};

/**
 * Convert a 128-bit IPv6 binary value into its RFC 5952 canonical string form.
 *
 * - An IPv4-mapped address keeps its prefix, in the dotted form
 *   `::ffff:a.b.c.d`. `canonicalize_ip` is what strips it.
 * - Any other is lowercase hex with no leading zeros in a group. `::` replaces
 *   the longest run of two or more zero groups, the first of equal runs.
 *
 * @throws RangeError when `bits` is negative or exceeds 128 bits
 */
export const ipv6_bigint_to_canonical = (bits: bigint): string => {
	if (bits < 0n || bits >= 1n << 128n) {
		throw new RangeError(`ipv6_bigint_to_canonical: bits out of [0, 2^128) range: ${bits}`);
	}
	// Split into 8 16-bit groups, big-endian (group[0] is the high-order group).
	const groups: Array<number> = new Array(8);
	let remaining = bits;
	for (let i = 7; i >= 0; i--) {
		groups[i] = Number(remaining & 0xffffn);
		remaining >>= 16n;
	}

	// IPv4-mapped detection: leading 80 bits zero, next 16 bits 0xffff.
	if (
		groups[0] === 0 &&
		groups[1] === 0 &&
		groups[2] === 0 &&
		groups[3] === 0 &&
		groups[4] === 0 &&
		groups[5] === 0xffff
	) {
		const high = groups[6]!;
		const low = groups[7]!;
		const a = (high >> 8) & 0xff;
		const b = high & 0xff;
		const c = (low >> 8) & 0xff;
		const d = low & 0xff;
		return `::ffff:${a}.${b}.${c}.${d}`;
	}

	// Find longest run of consecutive zero groups for `::` compression.
	// On ties, compress the first run.
	let best_start = -1;
	let best_len = 0;
	let cur_start = -1;
	let cur_len = 0;
	for (let i = 0; i < 8; i++) {
		if (groups[i] === 0) {
			if (cur_start === -1) cur_start = i;
			cur_len++;
			if (cur_len > best_len) {
				best_start = cur_start;
				best_len = cur_len;
			}
		} else {
			cur_start = -1;
			cur_len = 0;
		}
	}

	const to_hex = (g: number): string => g.toString(16);

	// RFC 5952 never compresses a single zero group.
	if (best_len < 2) {
		return groups.map(to_hex).join(':');
	}

	const before = groups.slice(0, best_start).map(to_hex).join(':');
	const after = groups
		.slice(best_start + best_len)
		.map(to_hex)
		.join(':');
	return before + '::' + after;
};

/** The high 64 bits of an IPv6 address — its `/64` network prefix. */
const IPV6_PREFIX_64_MASK = ((1n << 64n) - 1n) << 64n;

/**
 * The bucket key an IP-keyed rate limiter uses for client IP `ip`.
 *
 * An IPv6 address keys its `/64`: the low 64 bits masked off, rendered in
 * RFC 5952 canonical form with a `/64` suffix (`2001:db8:1:2::/64`; the
 * all-zero prefix is `::/64`). That is the smallest block a host is commonly
 * assigned, so rotating through one's own subnet buys no fresh budget. A zone
 * (a `%` and what follows) is dropped first. An IPv4 address — an IPv4-mapped
 * IPv6 one included — keys its canonical form, with no suffix. Anything that
 * doesn't parse (`'unknown'` among them) is returned unchanged. Twin of
 * the Rust spine's `fuz_http::rate_limit_ip_key`.
 *
 * For limiter keys only: audit rows and every other record of the client
 * keep the full address.
 *
 * @example
 * ```ts
 * rate_limit_ip_key('2001:db8:1:2::1'); // => '2001:db8:1:2::/64'
 * rate_limit_ip_key('2001:db8:1:2:8000::'); // => '2001:db8:1:2::/64'
 * rate_limit_ip_key('fe80::1%eth0'); // => 'fe80::/64'
 * rate_limit_ip_key('203.0.113.7'); // => '203.0.113.7'
 * rate_limit_ip_key('unknown'); // => 'unknown'
 * ```
 */
export const rate_limit_ip_key = (ip: string): string => {
	const zone_at = ip.indexOf('%');
	const canonical = canonicalize_ip(zone_at === -1 ? ip : ip.slice(0, zone_at));
	if (!IP_LITERAL_CHARS.test(canonical)) return ip;
	if (parse_ipv4_bits(canonical) !== null) return canonical;
	const bits = parse_ipv6_bits(canonical);
	if (bits === null) return ip;
	return `${ipv6_bigint_to_canonical(bits & IPV6_PREFIX_64_MASK)}/64`;
};
