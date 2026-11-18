/**
 * OpenAI Advertiser API reads against its documented shapes (v1, read
 * 2026-11-18): lists paged by `after` the last id, the insights' query,
 * spend in major units, context hints as keywords, and failures.
 */

import { describe, expect, it } from "vitest";
import { fakeFetch } from "./fakes.fixture.ts";
import {
	OPENAI_GAP_MS,
	OpenAiAdsClient,
	dayIn,
	openaiAds,
	openaiFailure,
	openaiGroups,
	openaiInsightsQuery,
	openaiMetrics,
} from "./openai.ts";

const clock = () => {
	let now = 0;
	const waits: number[] = [];
	return { now: () => now, wait: async (ms: number) => void (waits.push(ms), (now += ms)), waits };
};

describe("a list", () => {
	it("pages by `after` the last id while there is more, with the key", async () => {
		const time = clock();
		const api = fakeFetch((request) => {
			const after = new URL(request.url).searchParams.get("after");
			return after === "cmp_2"
				? {
						body: {
							object: "list",
							data: [{ id: "cmp_3" }],
							first_id: "cmp_3",
							last_id: "cmp_3",
							has_more: false,
						},
					}
				: {
						body: {
							object: "list",
							data: [{ id: "cmp_1" }, { id: "cmp_2" }],
							first_id: "cmp_1",
							last_id: "cmp_2",
							has_more: true,
						},
					};
		});
		const client = new OpenAiAdsClient("sk-ads", api.fetch, time.wait, time.now);
		const rows = await client.list("/campaigns", []);
		expect(rows.map((r) => r.id)).toEqual(["cmp_1", "cmp_2", "cmp_3"]);
		expect(api.requests[0]?.url).toBe("https://api.ads.openai.com/v1/campaigns?limit=500");
		expect(api.requests[0]?.headers.authorization).toBe("Bearer sk-ads");
		expect(time.waits).toEqual([OPENAI_GAP_MS]);
	});

	it("is refused as what to do", () => {
		expect(openaiFailure(401, { error: { message: "bad key" } }, null)?.problem.code).toBe(
			"key_invalid",
		);
		expect(openaiFailure(403, {}, null)?.problem.code).toBe("permission_denied");
		expect(openaiFailure(429, {}, "12")).toMatchObject({
			kind: "rate_limited",
			retryAfterMs: 12_000,
		});
		expect(openaiFailure(429, {}, null)?.retryAfterMs).toBe(60_000);
		expect(openaiFailure(503, {}, null)).toBeNull();
	});
});

describe("rows as the tables take them", () => {
	it("ad groups' context hints as keywords; an ad's title, body and target", () => {
		const { groups, keywords } = openaiGroups([
			[
				"cmp_1",
				[
					{
						id: "adg_1",
						name: "Runners",
						status: "active",
						context_hints: ["marathon training", "running shoes"],
					},
				],
			],
		]);
		expect(groups).toEqual([
			{
				campaign_id: "cmp_1",
				ad_group_id: "adg_1",
				kind: "ad_group",
				name: "Runners",
				status: "active",
				type: null,
			},
		]);
		expect(keywords.map((k) => [k.text, k.match_type])).toEqual([
			["marathon training", "CONTEXT_HINT"],
			["running shoes", "CONTEXT_HINT"],
		]);
		const { ads, assets } = openaiAds([
			[
				{ campaign: "cmp_1", group: "adg_1" },
				[
					{
						id: "ad_1",
						name: "A",
						status: "active",
						creative: {
							type: "chat_card",
							title: "Fast shoes",
							body: "Run more",
							target_url: "https://shop.example/run",
						},
					},
				],
			],
		]);
		expect(ads[0]).toMatchObject({
			ad_id: "ad_1",
			final_url: "https://shop.example/run",
			type: "chat_card",
		});
		expect(assets.map((a) => a.field)).toEqual(["headline", "description", "final_url"]);
	});

	it("insights at the ad level by day in the account's zone, spend in major units, each ad's group", () => {
		const query = openaiInsightsQuery("2026-11-11", "2026-11-17", "America/New_York");
		expect(query).toContainEqual(["aggregation_level", "ad"]);
		expect(query).toContainEqual(["time_granularity", "daily"]);
		expect(JSON.parse(query.find(([k]) => k === "time_ranges[]")?.[1] ?? "{}")).toEqual({
			type: "date_range",
			since: "2026-11-11",
			until: "2026-11-17",
			timezone: "America/New_York",
		});
		// 05:00 UTC on the 18th is still the 17th in New York.
		const start = Date.parse("2026-11-18T04:59:00Z") / 1000;
		expect(dayIn(start, "America/New_York")).toBe("2026-11-17");
		const [row] = openaiMetrics(
			[
				{
					start_time: start,
					campaign_id: "cmp_1",
					ad_id: "ad_1",
					impressions: 900,
					clicks: 30,
					spend: 12.5,
					conversions: 2,
					order_created_attributed_sales: "80.10",
				},
			],
			new Map([["ad_1", "adg_1"]]),
			"USD",
			"America/New_York",
		);
		expect(row).toEqual({
			date: "2026-11-17",
			level: "ad",
			campaign_id: "cmp_1",
			ad_group_id: "adg_1",
			ad_id: "ad_1",
			impressions: 900,
			clicks: 30,
			cost: 12.5,
			conversions: 2,
			conversions_value: 80.1,
			currency: "USD",
		});
	});
});
