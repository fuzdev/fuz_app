/**
 * A cryptographically random base64url string, without padding.
 *
 * @param byte_length - number of random bytes, at most 65536 (the default, 32, is 256 bits)
 * @throws QuotaExceededError when `byte_length` is over 65536
 */
export const generate_random_base64url = (byte_length = 32): string => {
	const bytes = new Uint8Array(byte_length);
	crypto.getRandomValues(bytes);
	return btoa(String.fromCharCode(...bytes))
		.replace(/\+/g, '-')
		.replace(/\//g, '_')
		.replace(/=+$/, '');
};
