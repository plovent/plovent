/**
 * `/flags`' id for a cookieless visitor (API.md §5.46), held to PostHog's
 * `compute_cookieless_distinct_id` (rust/common/cookieless/src/manager.rs at
 * e9f815a9ced9905af19d3605d86c56aa11adc54d), and to ingest: for one visitor
 * on one day, the id `/flags` evaluates is the id ingest stores.
 */

import { COOKIELESS_SENTINEL, type WireEvent } from "@plovent/wire-posthog";
import { beforeEach, describe, expect, it } from "vitest";
import { type CookielessFlagsInput, cookielessDistinctId } from "./flags.ts";
import { POSTHOG_SCHEME } from "./identity.ts";
import { MemoryCookielessStore } from "./memory.ts";
import { applyCookieless, type CookielessMode, type CookielessStore } from "./step.ts";

const NOW = Date.parse("2026-10-14T09:00:00Z");
const PROJECT = "site";
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15";

let store: MemoryCookielessStore;
beforeEach(() => {
	store = new MemoryCookielessStore();
});

function asked(overrides: Partial<CookielessFlagsInput> = {}): CookielessFlagsInput {
	return {
		distinctId: COOKIELESS_SENTINEL,
		project: PROJECT,
		mode: 2,
		timezone: "UTC",
		ip: "203.0.113.7",
		origin: "https://www.example.com",
		userAgent: UA,
		sentAt: null,
		now: NOW,
		...overrides,
	};
}

/** What ingest stores for this visitor's event: its distinct id. */
async function ingested(
	wire: Partial<WireEvent> & { properties?: Record<string, unknown> },
	mode: CookielessMode = 2,
	ip = "203.0.113.7",
	using: CookielessStore = store,
): Promise<WireEvent> {
	const [outcome] = await applyCookieless(
		[
			{
				event: "$pageview",
				distinct_id: COOKIELESS_SENTINEL,
				timestamp: new Date(NOW).toISOString(),
				uuid: crypto.randomUUID(),
				...wire,
				properties: {
					$cookieless_mode: true,
					$host: "www.example.com",
					$raw_user_agent: UA,
					...wire.properties,
				},
			},
		],
		{ project: PROJECT, mode, timezone: "UTC", ip, userAgent: null, sentAt: null, now: NOW },
		using,
	);
	if (outcome?.kind !== "kept") throw new Error(`not kept: ${JSON.stringify(outcome)}`);
	return outcome.event;
}

const idOf = async (input: CookielessFlagsInput) => {
	const answer = await cookielessDistinctId(input, store);
	if (!("distinctId" in answer)) throw new Error(`refused: ${answer.message}`);
	return answer.distinctId;
};

describe("the id /flags evaluates a cookieless visitor with", () => {
	it("is the distinct id ingest stores for them that day, in either mode", async () => {
		for (const mode of [1, 2] as const) {
			const event = await ingested({}, mode);
			expect(await idOf(asked({ mode }))).toBe(event.distinct_id);
		}
	});

	it("reads the address and user agent as ingest does: a relay's block, no versions", async () => {
		const relay = { asn: 13335, asOrganization: "Cloudflare, Inc." };
		const chrome = (version: number) =>
			`Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version}.0.0.0 Safari/537.36`;
		const [outcome] = await applyCookieless(
			[
				{
					event: "$pageview",
					distinct_id: COOKIELESS_SENTINEL,
					timestamp: new Date(NOW).toISOString(),
					uuid: crypto.randomUUID(),
					properties: {
						$cookieless_mode: true,
						$host: "www.example.com",
						$raw_user_agent: chrome(130),
					},
				},
			],
			{
				project: PROJECT,
				mode: 2,
				timezone: "UTC",
				ip: "104.28.0.10",
				network: relay,
				userAgent: null,
				sentAt: null,
				now: NOW,
			},
			store,
		);
		if (outcome?.kind !== "kept") throw new Error("not kept");
		// The visitor's next request leaves from another address of the block, their browser updated.
		const moved = asked({ ip: "104.28.0.77", network: relay, userAgent: chrome(131) });
		expect(await idOf(moved)).toBe(outcome.event.distinct_id);
		// Without the network, the address is a home's, exact: someone else.
		expect(await idOf({ ...moved, network: null })).not.toBe(outcome.event.distinct_id);
	});

	it("reads them exact under a day's salt made before schemes, as ingest does under it", async () => {
		store.salts.set("2026-10-14", {
			salt: crypto.getRandomValues(new Uint8Array(16)),
			scheme: POSTHOG_SCHEME,
		});
		const relay = { asn: 13335, asOrganization: "Cloudflare, Inc." };
		const chrome = (version: number) =>
			`Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version}.0.0.0 Safari/537.36`;
		for (const mode of [1, 2] as const) {
			const event = await ingested({ properties: { $raw_user_agent: chrome(130) } }, mode);
			const same = asked({ mode, userAgent: chrome(130), network: relay });
			expect(await idOf(same)).toBe(event.distinct_id);
			// Exact: another address of the block, or another version, is someone else that day.
			expect(await idOf({ ...same, ip: "203.0.113.8" })).not.toBe(event.distinct_id);
			expect(await idOf({ ...same, userAgent: chrome(131) })).not.toBe(event.distinct_id);
		}
	});

	it("is their events' where their user agent is longer than a page sends of one", async () => {
		// The page cut it at 1,000 characters, as posthog-js and Plovent's client do: the request's is whole.
		const long = `${UA} ${"Extension/1.0 ".repeat(20_000)}`;
		const cut = `${long.substring(0, 997)}...`;
		for (const mode of [1, 2] as const) {
			const event = await ingested({ properties: { $raw_user_agent: cut } }, mode);
			expect(await idOf(asked({ mode, userAgent: long }))).toBe(event.distinct_id);
			// An event that carries the whole of it is hashed from no more.
			const whole = await ingested({ properties: { $raw_user_agent: long } }, mode);
			expect(whole.distinct_id).toBe(event.distinct_id);
		}
	});

	it("is a different visitor's for a different address or user agent", async () => {
		const one = await idOf(asked());
		const otherAddress = await idOf(asked({ ip: "198.51.100.4" }));
		const otherBrowser = await idOf(
			asked({ userAgent: "Mozilla/5.0 (X11; Linux x86_64) Firefox/131.0" }),
		);
		expect(new Set([one, otherAddress, otherBrowser]).size).toBe(3);
	});

	it("follows the visitor's identifies in stateful mode, as their next anonymous event does", async () => {
		const before = await ingested({});
		await ingested({
			event: "$identify",
			distinct_id: "user@example.com",
			properties: { $anon_distinct_id: COOKIELESS_SENTINEL },
		});
		// Logged out on the same device: someone new, as ingest counts them.
		const after = await ingested({});
		expect(after.distinct_id).not.toBe(before.distinct_id);
		expect(await idOf(asked())).toBe(after.distinct_id);
		// Stateless mode keeps no identifies: the day's one id.
		expect(await idOf(asked({ mode: 1 }))).toBe(before.distinct_id);
	});

	it("reads the visitor's day by the body's `timezone`, as ingest reads `$timezone`", async () => {
		// 10:30 UTC is 00:30 the next day at UTC+14.
		const at = Date.parse("2026-10-14T10:30:00Z");
		const [kept] = await applyCookieless(
			[
				{
					event: "$pageview",
					distinct_id: COOKIELESS_SENTINEL,
					timestamp: new Date(at).toISOString(),
					properties: {
						$cookieless_mode: true,
						$host: "www.example.com",
						$raw_user_agent: UA,
						$timezone: "Pacific/Kiritimati",
					},
				},
			],
			{
				project: PROJECT,
				mode: 2,
				timezone: "UTC",
				ip: "203.0.113.7",
				userAgent: null,
				sentAt: null,
				now: at,
			},
			store,
		);
		const stored = kept?.kind === "kept" ? kept.event.distinct_id : null;
		expect(await idOf(asked({ now: at, eventTimeZone: "Pacific/Kiritimati" }))).toBe(stored);
		expect(await idOf(asked({ now: at }))).not.toBe(stored);
	});

	it("takes `cookieless_hash_extra` as ingest takes `$cookieless_extra`", async () => {
		const event = await ingested({ properties: { $cookieless_extra: "tenant-4" } });
		expect(await idOf(asked({ hashExtra: "tenant-4" }))).toBe(event.distinct_id);
		expect(await idOf(asked())).not.toBe(event.distinct_id);
	});

	it("dates the visitor's day by the body's `sent_at` where it says", async () => {
		const yesterday = Date.parse("2026-10-13T09:00:00Z");
		const [kept] = await applyCookieless(
			[
				{
					event: "$pageview",
					distinct_id: COOKIELESS_SENTINEL,
					timestamp: new Date(yesterday).toISOString(),
					properties: { $cookieless_mode: true, $host: "www.example.com", $raw_user_agent: UA },
				},
			],
			{
				project: PROJECT,
				mode: 2,
				timezone: "UTC",
				ip: "203.0.113.7",
				userAgent: null,
				sentAt: null,
				now: NOW,
			},
			store,
		);
		expect(await idOf(asked({ sentAt: yesterday }))).toBe(
			kept?.kind === "kept" ? kept.event.distinct_id : null,
		);
	});
});

describe("as PostHog's flags service answers", () => {
	it("leaves any id but the sentinel as it is", async () => {
		expect(await idOf(asked({ distinctId: "user@example.com" }))).toBe("user@example.com");
		expect(await idOf(asked({ distinctId: "cookieless_abc" }))).toBe("cookieless_abc");
	});

	it("evaluates the sentinel itself where the project's mode is 0, as PostHog does", async () => {
		expect(await idOf(asked({ mode: 0 }))).toBe(COOKIELESS_SENTINEL);
		expect(await idOf(asked({ mode: 0, ip: null, origin: null, userAgent: null }))).toBe(
			COOKIELESS_SENTINEL,
		);
	});

	it("refuses a request missing what the hash needs, 400, naming it", async () => {
		expect(await cookielessDistinctId(asked({ ip: null }), store)).toEqual({
			status: 400,
			message: "Missing required property: ip",
		});
		expect(await cookielessDistinctId(asked({ origin: null }), store)).toEqual({
			status: 400,
			message: "Missing required property: host",
		});
		expect(await cookielessDistinctId(asked({ userAgent: null }), store)).toEqual({
			status: 400,
			message: "Missing required property: user_agent",
		});
	});

	it("refuses a `sent_at` whose day's salt may not be used, 400", async () => {
		const answer = await cookielessDistinctId(asked({ sentAt: NOW - 10 * 86_400_000 }), store);
		expect(answer).toEqual({
			status: 400,
			message:
				"Invalid sent_at: timestamp resolves to a date outside the accepted ingestion window",
		});
	});

	it("answers 500 where the salt or the state cannot be read", async () => {
		const failing: CookielessStore = {
			salt: (day, now) => store.salt(day, now),
			track: () => Promise.reject(new Error("unreachable")),
			identifies: () => Promise.reject(new Error("unreachable")),
		};
		expect(await cookielessDistinctId(asked(), failing)).toEqual({
			status: 500,
			message: "An internal error occurred while processing your request.",
		});
	});
});

describe("by how the visitor is counted before they answer", () => {
	const COUNT_ID = "dGhpcyBpcyBhIGNvdW50IGlk";

	it("is ingest's id by the count cookie's, whatever the address", async () => {
		const [outcome] = await applyCookieless(
			[
				{
					event: "$pageview",
					distinct_id: COOKIELESS_SENTINEL,
					timestamp: new Date(NOW).toISOString(),
					uuid: crypto.randomUUID(),
					properties: { $cookieless_mode: true, $host: "www.example.com", $count_id: COUNT_ID },
				},
			],
			{
				project: PROJECT,
				mode: 2,
				timezone: "UTC",
				ip: "198.51.100.1",
				userAgent: null,
				sentAt: null,
				now: NOW,
				cookie: true,
			},
			store,
		);
		if (outcome?.kind !== "kept") throw new Error("not kept");
		expect(await idOf(asked({ counting: "cookie", countId: COUNT_ID }))).toBe(
			outcome.event.distinct_id,
		);
		// Not even an address or user agent is needed.
		expect(
			await idOf(asked({ counting: "cookie", countId: COUNT_ID, ip: null, userAgent: null })),
		).toBe(outcome.event.distinct_id);
	});

	it("reads a count id only where the cookie counts the visitor: elsewhere as if none were sent", async () => {
		// The browser sends one it holds in memory before it hears how the visitor is counted.
		for (const truncate of [false, true]) {
			expect(await idOf(asked({ counting: "hash", truncate, countId: COUNT_ID }))).toBe(
				await idOf(asked({ counting: "hash", truncate })),
			);
		}
		for (const counting of ["pages", "none"] as const) {
			expect(await idOf(asked({ counting, countId: COUNT_ID }))).toBe(COOKIELESS_SENTINEL);
		}
	});

	it("is the sentinel, as asked, where no visitor is made of the request", async () => {
		for (const input of [
			asked({ counting: "pages" }),
			asked({ counting: "none" }),
			asked({ counting: "cookie" }),
			asked({ counting: "cookie", countId: "short" }),
		]) {
			expect(await idOf(input)).toBe(COOKIELESS_SENTINEL);
		}
	});

	it("is ingest's id by the cut address where the address is cut", async () => {
		const [outcome] = await applyCookieless(
			[
				{
					event: "$pageview",
					distinct_id: COOKIELESS_SENTINEL,
					timestamp: new Date(NOW).toISOString(),
					uuid: crypto.randomUUID(),
					properties: { $cookieless_mode: true, $host: "www.example.com", $raw_user_agent: UA },
				},
			],
			{
				project: PROJECT,
				mode: 2,
				timezone: "UTC",
				ip: "203.0.113.200",
				userAgent: null,
				sentAt: null,
				now: NOW,
				truncate: true,
			},
			store,
		);
		if (outcome?.kind !== "kept") throw new Error("not kept");
		expect(await idOf(asked({ truncate: true }))).toBe(outcome.event.distinct_id);
		expect(await idOf(asked())).not.toBe(outcome.event.distinct_id);
	});
});
