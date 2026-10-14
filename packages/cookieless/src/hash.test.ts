/**
 * The hash and its parts, held to PostHog's own tests (MIT, (c) PostHog
 * Inc., nodejs/src/ingestion/common/cookieless/cookieless-manager.test.ts at
 * d89edf9d5652f76d0145c9362afcd4e9e8a8502a): `toYYYYMMDDInTimezoneSafe`,
 * `isCalendarDateValid`, and the cases its TypeScript and Rust share,
 * `fixtures/posthog-test-cases.json`, PostHog's
 * rust/common/cookieless/src/test_cases.json, the same at that commit and at
 * e9f815a9ced9905af19d3605d86c56aa11adc54d.
 *
 * Not ported: `sessionStateToBuffer`, Redis's encoding of a session, which a
 * Durable Object keeps in columns; its UUIDv7 is checked below. Nor the
 * Redis keys' cases, `redis_identifies_key_tests`: the state is keyed in its
 * object by base hash alone.
 */

import { describe, expect, it } from "vitest";
import cases from "./fixtures/posthog-test-cases.json";
import {
	createStatelessSessionId,
	doHash,
	extractRootDomain,
	hashExtraOf,
	hashToDistinctId,
	isCalendarDateValid,
	saltWindow,
	toStartOfDayInTimezoneSafe,
	toYYYYMMDDInTimezoneSafe,
	uuidv7,
} from "./hash.ts";

const fromBase64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

describe("toYYYYMMDDInTimezoneSafe", () => {
	it("should return a string in the format YYYY-MM-DD giving the date in the given time zone", () => {
		const date = new Date("2024-12-31T10:00:00Z").getTime();
		expect(toYYYYMMDDInTimezoneSafe(date, "Europe/London", "UTC")).toEqual("2024-12-31");
	});
	it("should handle single digit months and days", () => {
		const date = new Date("2025-01-01T10:00:00Z").getTime();
		expect(toYYYYMMDDInTimezoneSafe(date, "Europe/London", "UTC")).toEqual("2025-01-01");
	});
	it("should handle the user sending a nonsense timezone", () => {
		const date = new Date("2025-01-01T10:00:00Z").getTime();
		expect(toYYYYMMDDInTimezoneSafe(date, "Not/A/Timezone", "UTC")).toEqual("2025-01-01");
	});
	it("should handle a positive time zone", () => {
		const date = new Date("2025-01-01T20:30:01Z").getTime();
		expect(toYYYYMMDDInTimezoneSafe(date, "Asia/Tehran", "Asia/Tehran")).toEqual("2025-01-02");
	});
	it("should handle a large positive time zone", () => {
		const date = new Date("2025-01-01T12:00:00Z").getTime();
		expect(toYYYYMMDDInTimezoneSafe(date, "Pacific/Tongatapu", "Pacific/Tongatapu")).toEqual(
			"2025-01-02",
		);
	});
	it("should handle a negative time zone", () => {
		const date = new Date("2025-01-01T02:59:00Z").getTime();
		expect(toYYYYMMDDInTimezoneSafe(date, "America/Sao_Paulo", "America/Sao_Paulo")).toEqual(
			"2024-12-31",
		);
	});
	it("should handle a large negative time zone", () => {
		const date = new Date("2025-01-01T10:59:00Z").getTime();
		expect(toYYYYMMDDInTimezoneSafe(date, "Pacific/Midway", "Pacific/Midway")).toEqual(
			"2024-12-31",
		);
	});
	it("should prefer the event time zone over the team time zone", () => {
		const date = new Date("2025-01-01T12:00:00Z").getTime();
		expect(toYYYYMMDDInTimezoneSafe(date, "Pacific/Tongatapu", "UTC")).toEqual("2025-01-02");
	});
	it("falls back to UTC where neither zone is one", () => {
		const date = new Date("2025-01-01T23:30:00Z").getTime();
		expect(toYYYYMMDDInTimezoneSafe(date, "Nowhere", "Mars/Olympus")).toEqual("2025-01-01");
	});
});

describe("isCalendarDateValid", () => {
	// PostHog's fixed time.
	const now = Date.parse("2025-11-13T12:00:00Z");

	it("should accept today", () => {
		expect(isCalendarDateValid("2025-11-13", now)).toBe(true);
	});
	it("should accept yesterday", () => {
		expect(isCalendarDateValid("2025-11-12", now)).toBe(true);
	});
	it("should accept 3 days ago (within 72h + timezone buffer)", () => {
		expect(isCalendarDateValid("2025-11-10", now)).toBe(true);
	});
	it("should reject 4 days ago (salt window expired)", () => {
		expect(isCalendarDateValid("2025-11-09", now)).toBe(false);
	});
	it("should reject 5 days ago (salt window expired)", () => {
		expect(isCalendarDateValid("2025-11-08", now)).toBe(false);
	});
	it("should reject tomorrow-ish dates", () => {
		expect(isCalendarDateValid("2025-11-15", now)).toBe(false);
	});
	it("should reject invalid date format", () => {
		expect(isCalendarDateValid("not-a-date", now)).toBe(false);
		expect(isCalendarDateValid("2025/01/01", now)).toBe(false);
		expect(isCalendarDateValid("2025-13-01", now)).toBe(false);
		expect(isCalendarDateValid("2025-04-31", now)).toBe(false);
	});

	// Where this window is the true one and PostHog's is not (hash.ts).
	it("opens when the day begins at UTC+14, not 12 hours before UTC's", () => {
		// 00:30 on 14 November in Kiribati's Line Islands is 10:30 on the 13th in UTC.
		const lineIslands = Date.parse("2025-11-13T10:30:00Z");
		expect(toYYYYMMDDInTimezoneSafe(lineIslands, "Pacific/Kiritimati", "UTC")).toBe("2025-11-14");
		expect(isCalendarDateValid("2025-11-14", lineIslands)).toBe(true);
		expect(isCalendarDateValid("2025-11-14", Date.parse("2025-11-13T09:59:59Z"))).toBe(false);
	});
	it("closes 72 hours after the day ends at UTC−12", () => {
		const window = saltWindow("2025-11-13");
		// The day ends at UTC−12 at 12:00 UTC on the 14th; 72 hours on is 12:00 on the 17th.
		expect(window?.until).toBe(Date.parse("2025-11-17T12:00:00Z"));
		expect(window?.from).toBe(Date.parse("2025-11-12T10:00:00Z"));
		expect(isCalendarDateValid("2025-11-13", Date.parse("2025-11-17T11:59:59Z"))).toBe(true);
		expect(isCalendarDateValid("2025-11-13", Date.parse("2025-11-17T12:00:00Z"))).toBe(false);
	});
});

describe("PostHog's shared test cases", () => {
	describe("doHash", () => {
		it.each(cases.test_cases)(
			"should hash the inputs",
			({ salt, team_id, ip, root_domain, user_agent, n, hash_extra, expected }) => {
				const hash = doHash(
					fromBase64(salt),
					String(team_id),
					ip,
					root_domain,
					user_agent,
					n,
					hash_extra,
				);
				expect(toBase64(hash)).toEqual(expected);
			},
		);
	});

	describe("hashToDistinctId", () => {
		it.each(cases.hash_to_distinct_id_tests)(
			"should correctly convert a hash to a distinct ID",
			({ hash, expected_distinct_id }) => {
				expect(hashToDistinctId(fromBase64(hash))).toEqual(expected_distinct_id);
			},
		);
	});

	describe("extractRootDomain", () => {
		it.each(cases.extract_root_domain_tests)(
			"should correctly extract the root domain from $host: $host",
			({ host, expected_root_domain }) => {
				expect(extractRootDomain(host)).toEqual(expected_root_domain);
			},
		);
	});
});

describe("the rest", () => {
	it("refuses a salt that is not 16 bytes", () => {
		expect(() => doHash(new Uint8Array(8), "1", "1.2.3.4", "a.com", "ua", 0, "")).toThrow(
			"Salt must be 16 bytes",
		);
	});

	it("caches a batch's hashes by day, as its salt is", () => {
		const salt = fromBase64("AQIDBAUGBwgJCgsMDQ4PEA==");
		const other = fromBase64("BBBBBBBBBBBBBBBBBBBBBA==");
		const hashes = new Map<string, Uint8Array>();
		const one = doHash(salt, "1", "1.2.3.4", "a.com", "ua", 0, "", { day: "2025-01-01", hashes });
		const two = doHash(other, "1", "1.2.3.4", "a.com", "ua", 0, "", { day: "2025-01-02", hashes });
		expect(toBase64(two)).not.toEqual(toBase64(one));
		expect(doHash(salt, "1", "1.2.3.4", "a.com", "ua", 0, "", { day: "2025-01-01", hashes })).toBe(
			one,
		);
	});

	it("hashes a `$cookieless_extra` that is not text as its JSON", () => {
		expect(hashExtraOf(undefined)).toBe("");
		expect(hashExtraOf(null)).toBe("");
		expect(hashExtraOf("x")).toBe("x");
		expect(hashExtraOf(42)).toBe("42");
		expect(hashExtraOf({ a: 1 })).toBe('{"a":1}');
	});

	it("makes a UUIDv7 as PostHog's UUID7 does", () => {
		// PostHog's `sessionStateToBuffer` snapshot: its first 16 bytes are this id.
		const at = new Date("2024-12-17T10:50Z").getTime();
		const random = Uint8Array.from([0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0x01, 0x23]);
		expect(uuidv7(at, random).replaceAll("-", "")).toBe("0193d43d2fc07123856789abcdef0123");
	});

	it("starts a stateless session at the start of the visitor's day", () => {
		const at = Date.parse("2025-01-01T20:30:01Z");
		// Tehran is UTC+3:30, so its day began at 20:30 UTC on the 1st.
		expect(toStartOfDayInTimezoneSafe(at, "Asia/Tehran", "UTC")).toBe(
			Date.parse("2025-01-01T20:30:00Z"),
		);
		expect(toStartOfDayInTimezoneSafe(at, undefined, "America/New_York")).toBe(
			Date.parse("2025-01-01T05:00:00Z"),
		);
		const hash = fromBase64("jZfBjkLcdjlQTVmIKIhC3Q==");
		const session = createStatelessSessionId(at, "Asia/Tehran", "UTC", hash);
		expect(session.slice(0, 13).replace("-", "")).toBe(
			Date.parse("2025-01-01T20:30:00Z").toString(16).padStart(12, "0"),
		);
		expect(createStatelessSessionId(at + 3_600_000, "Asia/Tehran", "UTC", hash)).toBe(session);
	});
});
