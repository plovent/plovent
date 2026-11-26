/**
 * Meta reads against Graph v27.0's documented shapes (read 2026-11-18):
 * calls paced for the Limited tier, slowed and stopped by the usage
 * headers, throttling codes as waits, setup codes as what to do, pages
 * followed, creatives' text and links a row each, actions summed.
 */

import { describe, expect, it } from "vitest";
import { fakeFetch } from "./fakes.fixture.ts";
import {
	META_BLOCK_MS,
	META_MIN_GAP_MS,
	META_SLOW_GAP_MS,
	MetaClient,
	metaAccountIdOf,
	metaAds,
	metaFailure,
	metaMetrics,
	metaUsage,
} from "./meta.ts";
import { AdReadError } from "./types.ts";

function clock() {
	let now = 1_000_000;
	const waits: number[] = [];
	return {
		now: () => now,
		wait: async (ms: number) => {
			waits.push(ms);
			now += ms;
		},
		waits,
	};
}

describe("Meta's usage headers", () => {
	it("read the most used share and the time to regain access", () => {
		const headers = new Headers({
			"x-business-use-case-usage": JSON.stringify({
				"123": [
					{
						type: "ads_insights",
						call_count: 12,
						total_cputime: 40,
						total_time: 5,
						estimated_time_to_regain_access: 0,
					},
				],
			}),
			"x-fb-ads-insights-throttle": JSON.stringify({ app_id_util_pct: 3, acc_id_util_pct: 55 }),
		});
		expect(metaUsage(headers)).toEqual({ pct: 55, regainMs: 0 });
		const blocked = new Headers({
			"x-business-use-case-usage": JSON.stringify({
				"123": [{ type: "ads_management", call_count: 100, estimated_time_to_regain_access: 7 }],
			}),
		});
		expect(metaUsage(blocked)).toEqual({ pct: 100, regainMs: 7 * 60_000 });
		expect(metaUsage(new Headers({ "x-ad-account-usage": "not json" }))).toEqual({
			pct: 0,
			regainMs: 0,
		});
	});
});

describe("a read's calls", () => {
	it("are paced, slowed past half the account's usage, and stopped near its end for as long as Meta says", async () => {
		const time = clock();
		let pct = 10;
		const meta = fakeFetch(() => ({
			body: { data: [] },
			headers: { "x-fb-ads-insights-throttle": JSON.stringify({ acc_id_util_pct: pct }) },
		}));
		const client = new MetaClient("42", "tok", meta.fetch, time.wait, time.now);
		await client.call("act_42", {});
		await client.call("act_42", {});
		expect(time.waits).toEqual([META_MIN_GAP_MS]);
		pct = 60;
		await client.call("act_42", {});
		await client.call("act_42", {});
		expect(time.waits.at(-1)).toBe(META_SLOW_GAP_MS);
		// An answer that says the account is nearly used up is kept: what it asked was done.
		pct = 95;
		expect(client.pauseMs).toBe(0);
		expect(await client.call("act_42", {})).toEqual({ data: [] });
		expect(client.pauseMs).toBe(META_BLOCK_MS);
		// The next call is the one stopped, and is not made.
		const made = meta.requests.length;
		const stopped = await client.call("act_42", {}).catch((e: unknown) => e);
		expect(stopped).toMatchObject({ kind: "rate_limited", retryAfterMs: META_BLOCK_MS });
		expect(meta.requests).toHaveLength(made);
		expect(client.calls).toBe(made);
		expect(meta.requests[0]?.headers.authorization).toBe("Bearer tok");
		expect(meta.requests[0]?.url).toBe("https://graph.facebook.com/v27.0/act_42");
	});

	it("follow every page, the params on the first alone", async () => {
		const time = clock();
		const meta = fakeFetch((request) =>
			request.url.includes("after=c2")
				? { body: { data: [{ id: "3" }] } }
				: {
						body: {
							data: [{ id: "1" }, { id: "2" }],
							paging: {
								cursors: { after: "c2" },
								next: "https://graph.facebook.com/v27.0/act_42/campaigns?after=c2",
							},
						},
					},
		);
		const client = new MetaClient("42", "tok", meta.fetch, time.wait, time.now);
		const rows = await client.all("act_42/campaigns", { fields: "id", limit: "200" });
		expect(rows.map((r) => r.id)).toEqual(["1", "2", "3"]);
		expect(meta.requests[0]?.url).toContain("fields=id");
		expect(client.calls).toBe(2);
	});

	it("post an insights job's form", async () => {
		const time = clock();
		const meta = fakeFetch(() => ({ body: { report_run_id: "6000" } }));
		const client = new MetaClient("42", "tok", meta.fetch, time.wait, time.now);
		await client.call("act_42/insights", { level: "ad", time_increment: "1" }, "POST");
		expect(meta.requests[0]?.method).toBe("POST");
		expect(new URLSearchParams(meta.requests[0]?.body).get("level")).toBe("ad");
	});
});

describe("a failure, told as what to do", () => {
	const fail = (code: number, subcode?: number, message = "m") =>
		metaFailure(
			400,
			{ error: { code, ...(subcode ? { error_subcode: subcode } : {}), message } },
			"42",
		);

	it("throttling is a wait of Limited access's block", () => {
		for (const [code, subcode] of [
			[4, undefined],
			[17, 2446079],
			[613, 1487742],
			[80000, 2446079],
			[80004, undefined],
		] as const) {
			const error = fail(code, subcode);
			expect(error?.kind).toBe("rate_limited");
			expect(error?.retryAfterMs).toBe(META_BLOCK_MS);
			expect(error?.problem.fix).toMatch(/Full access/);
		}
	});

	it("a token, a permission, the access level and the account each a setup problem of its own", () => {
		expect(fail(190, 463)?.problem.code).toBe("token_invalid");
		expect(fail(190)?.problem.fix).toMatch(/ads_read/);
		expect(fail(10)?.problem.code).toBe("permission_denied");
		expect(fail(200)?.problem.fix).toContain("act_42");
		expect(fail(100, 3191001)?.problem.code).toBe("permission_denied");
		expect(fail(270)?.problem.code).toBe("development_access");
		expect(fail(100, 33, "Object with ID 'act_42' does not exist")?.problem.code).toBe(
			"account_not_found",
		);
		expect(fail(100, 1504041, "Invalid breakdowns")?.kind).toBe("invalid");
		expect(metaFailure(500, { error: { code: 1, message: "unknown" } }, "42")).toBeNull();
		expect(fail(190)).toBeInstanceOf(AdReadError);
		expect(metaAccountIdOf("act_123456")).toBe("123456");
		expect(metaAccountIdOf("abc")).toBeNull();
	});
});

describe("rows as the tables take them", () => {
	it("a creative's text and links a row each: its own, its link ad's and its asset feed's", () => {
		const { ads, assets } = metaAds([
			{
				id: "a1",
				name: "Spring",
				effective_status: "ACTIVE",
				adset_id: "s1",
				campaign_id: "c1",
				creative: {
					object_story_spec: {
						link_data: {
							link: "https://shop.example/spring",
							message: "Spring is here",
							name: "New shoes",
							description: "Free returns",
						},
					},
				},
			},
			{
				id: "a2",
				adset_id: "s1",
				campaign_id: "c1",
				status: "PAUSED",
				creative: {
					asset_feed_spec: {
						titles: [{ text: "One" }, { text: "Two" }],
						bodies: [{ text: "Body" }],
						link_urls: [{ website_url: "https://shop.example/dc" }],
					},
				},
			},
		]);
		expect(ads).toEqual([
			{
				campaign_id: "c1",
				ad_group_id: "s1",
				ad_id: "a1",
				name: "Spring",
				status: "ACTIVE",
				type: null,
				final_url: "https://shop.example/spring",
			},
			{
				campaign_id: "c1",
				ad_group_id: "s1",
				ad_id: "a2",
				name: null,
				status: "PAUSED",
				type: "DYNAMIC_CREATIVE",
				final_url: "https://shop.example/dc",
			},
		]);
		expect(
			assets.filter((a) => a.ad_id === "a2").map((a) => [a.field, a.position, a.text]),
		).toEqual([
			["headline", 0, "One"],
			["headline", 1, "Two"],
			["primary_text", 0, "Body"],
			["final_url", 0, "https://shop.example/dc"],
		]);
	});

	it("conversions the counted actions' sum, their value the same types'", () => {
		const [row] = metaMetrics(
			[
				{
					date_start: "2026-11-17",
					campaign_id: "c1",
					adset_id: "s1",
					ad_id: "a1",
					spend: "12.34",
					impressions: "1000",
					clicks: "40",
					account_currency: "EUR",
					actions: [
						{ action_type: "offsite_conversion.fb_pixel_purchase", value: "3" },
						{ action_type: "link_click", value: "40" },
					],
					action_values: [{ action_type: "offsite_conversion.fb_pixel_purchase", value: "150.5" }],
				},
			],
			["offsite_conversion.fb_pixel_purchase"],
		);
		expect(row).toEqual({
			date: "2026-11-17",
			level: "ad",
			campaign_id: "c1",
			ad_group_id: "s1",
			ad_id: "a1",
			impressions: 1000,
			clicks: 40,
			cost: 12.34,
			conversions: 3,
			conversions_value: 150.5,
			currency: "EUR",
		});
	});
});
