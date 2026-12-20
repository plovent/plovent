/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser-next/src/id.ts.
 *
 * A UUIDv7 (RFC 9562), as posthog-js's main SDK and @posthog/core make their
 * session, window, anonymous and event ids (`uuidv7()`), where browser-next
 * makes version 4s: a session is the events of one UUIDv7 `$session_id`, in
 * PostHog's sessions table and Plovent's, so a version 4's would be in none.
 *
 * Made in order, as posthog-js's are (its vendored `uuidv7`, (c) LiosK,
 * Apache-2.0): the ids a page makes in one millisecond count up a counter of
 * 42 bits (RFC 9562 §6.2, method 1), where each was random and two of one
 * millisecond fell in either order. The server orders a cookieless event
 * against an identify of the same millisecond by them, so a flag read just
 * before `identify`, sent after it, stays the visitor's who read it.
 */

/** The counter's bits: 12 in `rand_a`, 30 at the head of `rand_b`; 32 random bits follow. */
const COUNTER_MAX = 2 ** 42 - 1;

/** How far back the clock may step with ids still after the last: posthog-js's 10 s. */
const ROLLBACK_MS = 10_000;

/** The last id's millisecond and counter, this page's. */
let lastMs = -1;
let counter = 0;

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

/** A millisecond's first counter: 41 random bits, the top one clear, so it can count on. */
const counterStart = (bytes: Uint8Array): number => {
	let start = (bytes[0] as number) & 1;
	for (let at = 1; at < 6; at++) start = start * 256 + (bytes[at] as number);
	return start;
};

export const createId = (): string => {
	const bytes = randomBytes();
	const now = Date.now();
	if (now > lastMs || now + ROLLBACK_MS <= lastMs) {
		lastMs = now;
		counter = counterStart(bytes);
	} else if (++counter > COUNTER_MAX) {
		// The millisecond's counter spent: the next millisecond's, a step ahead of the clock.
		lastMs++;
		counter = counterStart(bytes);
	}
	// The first 48 bits: the time in milliseconds, big-endian, each byte kept modulo 256.
	let time = lastMs;
	for (let at = 5; at >= 0; at--) {
		bytes[at] = time;
		time = Math.floor(time / 256);
	}
	// Then the version, the counter's top 12 bits, the variant and its other 30.
	const high = Math.floor(counter / 2 ** 30);
	const low = counter % 2 ** 30;
	bytes[6] = 0x70 | (high >> 8);
	bytes[7] = high;
	bytes[8] = 0x80 | (low >> 24);
	bytes[9] = low >> 16;
	bytes[10] = low >> 8;
	bytes[11] = low;
	const hex = bytes.reduce((value, byte) => value + byte.toString(16).padStart(2, "0"), "");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};
