/** PostHog's time-ordered model ids. */

/** Web Crypto, which Workers, Node and browsers all have; this package names no runtime's types. */
const webCrypto = (
	globalThis as unknown as { crypto: { getRandomValues<T extends Uint8Array>(bytes: T): T } }
).crypto;

/** Milliseconds' series so far (`UUIDT.current_series_per_ms`). */
const seriesPerMs = new Map<number, number>();

/**
 * A new id as PostHog's `UUIDTModel` makes one (`posthog/uuidt.py`): six
 * bytes of Unix milliseconds, two counting the ids made in that millisecond,
 * eight random. Ids made by one isolate sort as they were made, which is how
 * PostHog's hog functions, batch exports and their runs alike in age list.
 */
export function uuidT(now: number): string {
	const ms = Math.floor(now);
	const series = seriesPerMs.get(ms) ?? 0;
	if (seriesPerMs.size > 10_000) seriesPerMs.clear();
	seriesPerMs.set(ms, (series + 1) % 65_536);
	const bytes = new Uint8Array(16);
	let rest = ms;
	for (let i = 5; i >= 0; i--) {
		bytes[i] = rest % 256;
		rest = Math.floor(rest / 256);
	}
	bytes[6] = series >> 8;
	bytes[7] = series & 0xff;
	webCrypto.getRandomValues(bytes.subarray(8));
	const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
