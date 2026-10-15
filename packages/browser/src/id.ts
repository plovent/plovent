/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser-next/src/id.ts.
 *
 * A UUIDv7 (RFC 9562), as posthog-js's main SDK and @posthog/core make their
 * session, window, anonymous and event ids (`uuidv7()`), where browser-next
 * makes version 4s: a session is the events of one UUIDv7 `$session_id`, in
 * PostHog's sessions table and plovent's, so a version 4's would be in none.
 */

let fallbackSequence = 0;

/** 16 random bytes: the browser's, else Math.random's, else a counter's; it never throws. */
const randomBytes = (): Uint8Array => {
	const bytes = new Uint8Array(16);
	try {
		const crypto = globalThis.crypto;
		if (crypto?.getRandomValues) {
			crypto.getRandomValues(bytes);
			return bytes;
		}
	} catch {
		// Fall back to Math.random when the browser blocks crypto access.
	}
	let seed = Date.now() + fallbackSequence++;
	for (let at = 0; at < bytes.length; at++) {
		let random = seed++ & 0xff;
		try {
			random = Math.floor(Math.random() * 256);
		} catch {
			// The timestamp seed keeps the no-throw fallback usable.
		}
		bytes[at] = random;
	}
	return bytes;
};

export const createId = (): string => {
	const bytes = randomBytes();
	// The first 48 bits: the time in milliseconds, big-endian.
	let now = Date.now();
	for (let at = 5; at >= 0; at--) {
		bytes[at] = now & 0xff;
		now = Math.floor(now / 256);
	}
	bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
	bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
	const hex = bytes.reduce((value, byte) => value + byte.toString(16).padStart(2, "0"), "");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};
