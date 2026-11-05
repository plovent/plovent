/**
 * PostHog's cookieless hash: what goes into it, how it is written out, the
 * days a salt is good for, and the root domain a host counts as.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.),
 * nodejs/src/ingestion/common/cookieless/cookieless-manager.ts at
 * d89edf9d5652f76d0145c9362afcd4e9e8a8502a, and held to the test cases its
 * TypeScript and Rust share (rust/common/cookieless/src/test_cases.json).
 * Three differences, each a fix:
 *
 * - **A salt's window is the true one.** PostHog's opens 12 hours before its
 *   UTC day and closes 86 after, the two time zone limits swapped: it turns
 *   away an event from UTC+13 or +14 in the first hours of its day, as New
 *   Zealand is all summer, and keeps 50 hours of lag at UTC−12, not 72.
 *   Here it opens when the day starts at UTC+14 and closes 72 hours after it
 *   ends at UTC−12.
 * - **A hash cached within a batch is cached by its day**, as its salt is:
 *   PostHog's cache key leaves the salt out, so a visitor's batch that spans
 *   their midnight would take the first day's hash for both.
 * - **`$cookieless_extra` that is not text is hashed as its JSON**, where
 *   PostHog's `.slice` throws on it and fails the batch.
 *
 * The address and user agent it is given are PostHog's exact ones only
 * under a salt made before schemes were kept: `identity.ts` says how they
 * are read under the others, and why.
 */

import { getDomain } from "tldts";

/** What a site adds to the hash, to tell more visitors apart. */
export const COOKIELESS_EXTRA_PROPERTY = "$cookieless_extra";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** How far behind UTC any time zone is: UTC−12. */
const MAX_NEGATIVE_TIMEZONE_HOURS = 12;
/** How far ahead: UTC+14. */
const MAX_POSITIVE_TIMEZONE_HOURS = 14;
/** How late an event may arrive and still be hashed with its day's salt: PostHog's. */
const MAX_SUPPORTED_INGESTION_LAG_HOURS = 72;
/** The time zone a day is read in when neither the event's nor the project's can be. */
const TIMEZONE_FALLBACK = "UTC";
/** How much of `$cookieless_extra` is hashed: PostHog's 100 characters. */
const MAX_EXTRA_LENGTH = 100;

/**
 * When a day's salt may be used, epoch ms: from the moment the day begins
 * anywhere, at UTC+14, until 72 hours after it ends everywhere, at UTC−12.
 * Null for a string that is no `YYYY-MM-DD` date.
 */
export function saltWindow(day: string): { from: number; until: number } | null {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
	if (!match) return null;
	const [year, month, date] = [Number(match[1]), Number(match[2]), Number(match[3])];
	const start = Date.UTC(year, month - 1, date);
	// A date that is none, the 13th month or the 31st of April, comes back as another.
	const read = new Date(start);
	if (
		read.getUTCFullYear() !== year ||
		read.getUTCMonth() !== month - 1 ||
		read.getUTCDate() !== date
	) {
		return null;
	}
	return {
		from: start - MAX_POSITIVE_TIMEZONE_HOURS * HOUR_MS,
		until:
			start + DAY_MS + (MAX_NEGATIVE_TIMEZONE_HOURS + MAX_SUPPORTED_INGESTION_LAG_HOURS) * HOUR_MS,
	};
}

/** Whether a day's salt may be used at `now`: somewhere it is that day, or was, within the lag. */
export function isCalendarDateValid(day: string, now: number): boolean {
	const window = saltWindow(day);
	return window !== null && now >= window.from && now < window.until;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** The wall clock in a time zone; throws for a zone `Intl` does not know. */
function wallClock(timestamp: number, zone: string) {
	let format = formatters.get(zone);
	if (!format) {
		format = new Intl.DateTimeFormat("en-US", {
			timeZone: zone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
			hourCycle: "h23",
		});
		// Zones are few, but an event names its own: bounded all the same.
		if (formatters.size >= 1_000) formatters.clear();
		formatters.set(zone, format);
	}
	const parts: Record<string, number> = {};
	for (const part of format.formatToParts(new Date(timestamp))) {
		if (part.type !== "literal") parts[part.type] = Number(part.value);
	}
	const { year, month, day, hour, minute, second } = parts;
	if (year === undefined || month === undefined || day === undefined) {
		throw new Error(`no date for ${timestamp} in ${zone}`);
	}
	return { year, month, day, hour: hour ?? 0, minute: minute ?? 0, second: second ?? 0 };
}

/** The first zone of the two that `Intl` knows, else UTC: PostHog's fallback, as it logs it. */
function zoneOf(eventTimeZone: string | undefined, teamTimeZone: string): string {
	for (const zone of [eventTimeZone, teamTimeZone]) {
		if (!zone) continue;
		try {
			wallClock(0, zone);
			return zone;
		} catch {
			// Not a zone: the next.
		}
	}
	return TIMEZONE_FALLBACK;
}

/** The calendar day of `timestamp` in the event's time zone, else the project's, else UTC. */
export function toYYYYMMDDInTimezoneSafe(
	timestamp: number,
	eventTimeZone: string | undefined,
	teamTimeZone: string,
): string {
	const { year, month, day } = wallClock(timestamp, zoneOf(eventTimeZone, teamTimeZone));
	return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** When that day began, epoch ms: midnight in the same zone. */
export function toStartOfDayInTimezoneSafe(
	timestamp: number,
	eventTimeZone: string | undefined,
	teamTimeZone: string,
): number {
	const zone = zoneOf(eventTimeZone, teamTimeZone);
	const { year, month, day } = wallClock(timestamp, zone);
	const midnight = Date.UTC(year, month - 1, day);
	// The zone's offset at a moment: its wall clock read as if it were UTC.
	const offset = (at: number) => {
		const wall = wallClock(at, zone);
		const asUtc = Date.UTC(
			wall.year,
			wall.month - 1,
			wall.day,
			wall.hour,
			wall.minute,
			wall.second,
		);
		return asUtc - (at - (((at % 1000) + 1000) % 1000));
	};
	// Twice: once from a guess, once more where the offset changed between it and midnight.
	const first = midnight - offset(midnight);
	return midnight - offset(first);
}

/**
 * SipHash-2-4 with 128 bits of output, keyed with the salt, as PostHog's
 * `@posthog/siphash` computes it, and its words in PostHog's order: the
 * second half first, each 32-bit word little-endian, high word first
 * (`uint32ArrayLEToBuffer` of `siphashDouble.hash`'s array).
 */
function sipHash128(key: Uint8Array, message: Uint8Array): Uint8Array {
	const word = (bytes: Uint8Array, at: number) =>
		((bytes[at] ?? 0) |
			((bytes[at + 1] ?? 0) << 8) |
			((bytes[at + 2] ?? 0) << 16) |
			((bytes[at + 3] ?? 0) << 24)) >>>
		0;
	// v0..v3 as high and low halves: v0 is [0] and [1], v1 [2] and [3], and so on.
	const v = new Uint32Array(8);
	const k0h = word(key, 4);
	const k0l = word(key, 0);
	const k1h = word(key, 12);
	const k1l = word(key, 8);
	v[0] = k0h ^ 0x736f6d65;
	v[1] = k0l ^ 0x70736575;
	// 0x6d ^ 0xee: the 128-bit variant's change to v1.
	v[2] = k1h ^ 0x646f7261;
	v[3] = k1l ^ 0x6e646f83;
	v[4] = k0h ^ 0x6c796765;
	v[5] = k0l ^ 0x6e657261;
	v[6] = k1h ^ 0x74656462;
	v[7] = k1l ^ 0x79746573;

	const add = (a: number, b: number) => {
		const low = (v[a + 1] as number) + (v[b + 1] as number);
		v[a] = (v[a] as number) + (v[b] as number) + (low > 0xffffffff ? 1 : 0);
		v[a + 1] = low;
	};
	const xor = (a: number, b: number) => {
		v[a] = (v[a] as number) ^ (v[b] as number);
		v[a + 1] = (v[a + 1] as number) ^ (v[b + 1] as number);
	};
	const rotl = (a: number, bits: number) => {
		const high = v[a] as number;
		const low = v[a + 1] as number;
		if (bits === 32) {
			v[a] = low;
			v[a + 1] = high;
			return;
		}
		v[a] = (high << bits) | (low >>> (32 - bits));
		v[a + 1] = (low << bits) | (high >>> (32 - bits));
	};
	const round = () => {
		add(0, 2);
		rotl(2, 13);
		xor(2, 0);
		rotl(0, 32);
		add(4, 6);
		rotl(6, 16);
		xor(6, 4);
		add(0, 6);
		rotl(6, 21);
		xor(6, 0);
		add(4, 2);
		rotl(2, 17);
		xor(2, 4);
		rotl(4, 32);
	};
	const absorb = (high: number, low: number) => {
		v[6] = (v[6] as number) ^ high;
		v[7] = (v[7] as number) ^ low;
		round();
		round();
		v[0] = (v[0] as number) ^ high;
		v[1] = (v[1] as number) ^ low;
	};

	const whole = message.length - (message.length % 8);
	for (let at = 0; at < whole; at += 8) absorb(word(message, at + 4), word(message, at));
	// The last block: what is left, and the length's low byte at the top.
	const last = new Uint8Array(8);
	last.set(message.subarray(whole));
	last[7] = message.length & 0xff;
	absorb(word(last, 4), word(last, 0));

	const output = () => [
		((v[0] as number) ^ (v[2] as number) ^ (v[4] as number) ^ (v[6] as number)) >>> 0,
		((v[1] as number) ^ (v[3] as number) ^ (v[5] as number) ^ (v[7] as number)) >>> 0,
	];
	v[5] = (v[5] as number) ^ 0xee;
	for (let i = 0; i < 4; i++) round();
	const [firstHigh, firstLow] = output() as [number, number];
	v[3] = (v[3] as number) ^ 0xdd;
	for (let i = 0; i < 4; i++) round();
	const [secondHigh, secondLow] = output() as [number, number];

	const out = new Uint8Array(16);
	const view = new DataView(out.buffer);
	view.setUint32(0, secondHigh, true);
	view.setUint32(4, secondLow, true);
	view.setUint32(8, firstHigh, true);
	view.setUint32(12, firstLow, true);
	return out;
}

const encoder = new TextEncoder();

/**
 * The hash: of the project, the visitor's address, the site's root domain,
 * their user agent, how many identifies came before (`n`, stateful mode's)
 * and the first 100 characters of `$cookieless_extra`, keyed with the day's
 * salt. `cache`, a batch's own, is keyed by `day` and the input. PostHog's,
 * of whatever it is given: capture and `/flags` give it the address and
 * user agent as `identity.ts` reads them by the scheme of the day's salt.
 */
export function doHash(
	salt: Uint8Array,
	project: string,
	ip: string,
	rootDomain: string,
	userAgent: string,
	n: number,
	hashExtra: string,
	cache?: { day: string; hashes: Map<string, Uint8Array> },
): Uint8Array {
	if (salt.length !== 16) throw new Error("Salt must be 16 bytes");
	const input = `${project}-${ip}-${rootDomain}-${userAgent}-${n}-${hashExtra.slice(0, MAX_EXTRA_LENGTH)}`;
	const key = cache ? `${cache.day}\u0000${input}` : "";
	const cached = cache?.hashes.get(key);
	if (cached) return cached;
	const hash = sipHash128(salt, encoder.encode(input));
	cache?.hashes.set(key, hash);
	return hash;
}

/** Base64 without its padding, as PostHog writes a hash into an id. */
export function unpadded(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/=+$/, "");
}

/** The distinct id a hash stands for, prefixed so that one is recognised in the wild. */
export function hashToDistinctId(hash: Uint8Array): string {
	return `cookieless_${unpadded(hash)}`;
}

/** The device id: the day's base hash, the same before and after any identify. */
export function baseHashToDeviceId(baseHash: Uint8Array): string {
	return `cookielessd_${unpadded(baseHash)}`;
}

/** `$cookieless_extra` as hashed: text as it is, anything else its JSON, none empty. */
export function hashExtraOf(value: unknown): string {
	if (value === undefined || value === null) return "";
	return typeof value === "string" ? value : JSON.stringify(value);
}

/**
 * A UUIDv7 (RFC 9562): the time in its first 48 bits, then the 10 bytes
 * given, with the version and variant set over them, as PostHog's `UUID7`.
 */
export function uuidv7(timestamp: number, random: Uint8Array): string {
	const bytes = new Uint8Array(16);
	let time = Math.max(0, Math.floor(timestamp));
	for (let i = 5; i >= 0; i--) {
		bytes[i] = time % 256;
		time = Math.floor(time / 256);
	}
	bytes.set(random.subarray(0, 10), 6);
	bytes[6] = 0x70 | ((bytes[6] as number) & 0x0f);
	bytes[8] = 0x80 | ((bytes[8] as number) & 0x3f);
	const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Stateless mode's session: one a visitor a day, with no state to keep it
 * in — a UUIDv7 of the start of their day, its random part the hash's first
 * 10 bytes.
 */
export function createStatelessSessionId(
	timestamp: number,
	eventTimeZone: string | undefined,
	teamTimeZone: string,
	hash: Uint8Array,
): string {
	return uuidv7(
		toStartOfDayInTimezoneSafe(timestamp, eventTimeZone, teamTimeZone),
		hash.subarray(0, 10),
	);
}

/** A raw IPv6 address, written as a URL writes one: compressed, in brackets. Null for anything else. */
function bracketedIPv6(input: string): string | null {
	if (input.startsWith("[") || input.indexOf(":") === input.lastIndexOf(":")) return null;
	try {
		const { hostname } = new URL(`http://[${input}]`);
		return hostname.startsWith("[") ? hostname : null;
	} catch {
		return null;
	}
}

/**
 * The root domain a host counts as, its registrable domain (eTLD+1) with
 * any port: `https://app.example.co.uk:8080/x` is `example.co.uk:8080`. An
 * address stays an address, IPv6 in brackets; `localhost` is `127.0.0.1`,
 * so that local development hashes as one site; anything unreadable stays
 * as it was.
 */
export function extractRootDomain(input: string): string {
	if (!input) return input;
	const ipv6 = bracketedIPv6(input);
	if (ipv6) return ipv6;
	let hostname: string;
	let port: string;
	try {
		const url = new URL(input.includes("://") ? input : `http://${input}`);
		hostname = url.hostname;
		port = url.port;
	} catch {
		return input;
	}
	let domain = getDomain(hostname) ?? hostname;
	if (domain === "localhost") domain = "127.0.0.1";
	return port ? `${domain}:${port}` : domain;
}
