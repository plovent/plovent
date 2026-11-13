/**
 * Clock-skew correction, matching PostHog's `parse_event_timestamp`.
 *
 * Client clocks are wrong, sometimes by years. The SDKs send enough to correct
 * for it: `sent_at` is when the client believed it sent the request, so
 * `sent_at - now` is the client's error, and subtracting that from `timestamp`
 * puts the event back in server-clock terms.
 *
 * The precedence:
 *
 *   1. `timestamp` + `sent_at` → `timestamp - (sent_at - now)`.
 *   2. `timestamp` alone → as sent.
 *   3. nothing → now.
 *
 * `$ignore_sent_at` in the event's properties opts a client out of step 1.
 * PostHog also honours an `offset` field ("this happened N ms ago") that only
 * old SDKs send; no current one does, so it is not read here.
 */

/** Events more than this far in the future are a wrong clock, not a prediction. */
const FUTURE_CUTOFF_MS = 23 * 60 * 60 * 1000;

/**
 * Timestamps below this are almost certainly seconds that someone sent as
 * milliseconds. Matches PostHog's rule for the `?sent_at=` query parameter.
 */
const SECONDS_LOOKING_CUTOFF_MS = Date.UTC(2020, 0, 1);

export function parseWireTime(value: string | number | null | undefined): number | null {
	if (value === null || value === undefined) return null;
	if (typeof value === "number") {
		if (!Number.isFinite(value)) return null;
		// Below this, the number is seconds rather than milliseconds.
		return value < 1e11 ? value * 1000 : value;
	}
	// Whatever else JSON held there is no time: never parsed as its text, which
	// an object whose own `toString` is no function throws on being asked for.
	if (typeof value !== "string" || value === "") return null;
	const parsed = Date.parse(value);
	return Number.isNaN(parsed) ? null : parsed;
}

/**
 * `?sent_at=` is epoch **milliseconds**, and a value that resolves to 2020 or
 * earlier is discarded rather than trusted — it means the client sent seconds,
 * and using it would push every event in the request decades into the past.
 */
export function parseSentAtQueryParam(value: string | null | undefined): number | null {
	if (!value) return null;
	const asNumber = Number(value);
	if (!Number.isFinite(asNumber)) return null;
	return asNumber <= SECONDS_LOOKING_CUTOFF_MS ? null : asNumber;
}

export interface SkewInput {
	timestamp: string | number | null | undefined;
	sent_at: string | number | null | undefined;
	now: number;
	/** From `properties.$ignore_sent_at`. Suppresses skew correction. */
	ignore_sent_at?: boolean;
}

export function correctTimestamp(input: SkewInput): number {
	const { now } = input;
	const sentAt = input.ignore_sent_at ? null : parseWireTime(input.sent_at);
	const timestamp = parseWireTime(input.timestamp);

	let ts = now;
	if (timestamp !== null) {
		if (sentAt !== null) {
			const skew = sentAt - now;
			ts = timestamp - skew;
		} else {
			ts = timestamp;
		}
	}

	// Only the future is clamped. Events far in the past are legitimate —
	// backfills and historical migrations both look like that — and rewriting
	// them to "now" would corrupt exactly the data someone took care to import.
	if (ts - now > FUTURE_CUTOFF_MS) return now;
	if (!Number.isFinite(ts) || ts < -62_135_596_800_000 || ts > 253_402_300_799_999) return 0;
	return ts;
}
