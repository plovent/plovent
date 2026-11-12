/**
 * Pages served (API.md §5.46), read from the deployment's Analytics Engine
 * dataset: counted by sampling, by day in the project's zone, by page and by
 * country, for the project alone; and said where it cannot be read.
 */

import { describe, expect, it } from "vitest";
import { servedReaderOf } from "./account-analytics.ts";
import type { Answering } from "./question.ts";
import { askWebServed } from "./webserved.ts";

const ACCOUNT = "00000000000000000000000000000000";
const ENV = {
	ACCOUNT_ANALYTICS_TOKEN: "t0ken",
	R2_SQL_ACCOUNT_ID: ACCOUNT,
	PAGE_TALLIES_DATASET: "plovent_test_page_tallies",
};
const WINDOW = { from: new Date("2026-11-05T00:00:00Z"), to: new Date("2026-11-12T00:00:00Z") };
const NOW = () => Date.parse("2026-11-12T00:00:00Z");

/** Analytics Engine's SQL API, answering each of the three questions; what it was asked. */
function engine() {
	const asked: string[] = [];
	const fetch = async (url: string, init: RequestInit) => {
		expect(url).toBe(
			`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/analytics_engine/sql`,
		);
		expect(new Headers(init.headers).get("authorization")).toBe("Bearer t0ken");
		const sql = String(init.body);
		asked.push(sql);
		const data = sql.includes("AS day")
			? [
					{ day: "2026-11-10 00:00:00", pages: "12" },
					{ day: "2026-11-11 00:00:00", pages: 30 },
				]
			: sql.includes("AS path")
				? [{ host: "shop.example.com", path: "/pricing", pages: "25" }]
				: [
						{ country: "DE", pages: 20 },
						{ country: "", pages: 2 },
					];
		return Response.json({ meta: [], data, rows: data.length });
	};
	return { asked, fetch };
}

describe("pages served, read from Analytics Engine", () => {
	it("are counted by sampling, by day in the project's zone, by page and by country, for the project alone", async () => {
		const { asked, fetch } = engine();
		const read = await servedReaderOf(ENV, { fetch }, NOW, "shop")(WINDOW, "Europe/Berlin");
		expect(read).toEqual({
			status: "ok",
			detail: null,
			pages: 42,
			days: [
				{ day: "2026-11-10", pages: 12 },
				{ day: "2026-11-11", pages: 30 },
			],
			paths: [{ host: "shop.example.com", path: "/pricing", pages: 25 }],
			countries: [
				{ country: "DE", pages: 20 },
				{ country: null, pages: 2 },
			],
		});
		expect(asked).toHaveLength(3);
		for (const sql of asked) {
			expect(sql).toContain("FROM plovent_test_page_tallies WHERE index1 = 'shop'");
			expect(sql).toContain(
				"timestamp >= toDateTime('2026-11-05 00:00:00') AND timestamp < toDateTime('2026-11-12 00:00:00')",
			);
			expect(sql).toContain("SUM(_sample_interval)");
		}
		expect(asked.find((sql) => sql.includes("AS day"))).toContain(
			"INTERVAL '1' DAY, 'Europe/Berlin'",
		);
	});

	it("say what to set where the deployment reads none, and why where Analytics Engine refused", async () => {
		expect(await servedReaderOf({}, {}, NOW, "shop")(WINDOW, "UTC")).toMatchObject({
			status: "not_configured",
			pages: 0,
		});
		expect(
			await servedReaderOf(
				{ ...ENV, PAGE_TALLIES_DATASET: "a; DROP" },
				{},
				NOW,
				"shop",
			)(WINDOW, "UTC"),
		).toMatchObject({ status: "not_configured" });
		const refused = servedReaderOf(
			ENV,
			{ fetch: async () => new Response("no", { status: 403 }) },
			NOW,
			"shop",
		);
		expect(await refused(WINDOW, "UTC")).toMatchObject({
			status: "unavailable",
			detail: "Analytics Engine was not read (Analytics Engine answered 403)",
		});
	});
});

describe("the web_served question", () => {
	const answering = (served?: Answering["served"]) =>
		({
			zone: "UTC",
			now: NOW,
			weekStart: 0,
			...(served ? { served } : {}),
		}) as unknown as Answering;

	it("answers the window's pages served, and nothing where the deployment counts none", async () => {
		const { fetch } = engine();
		const answer = (await askWebServed(
			{ kind: "web_served", window: { from: "2026-11-05", to: "2026-11-12" } },
			answering(servedReaderOf(ENV, { fetch }, NOW, "shop")),
		)) as { results: { pages: number; status: string }; meta: { timezone: string } };
		expect(answer.results).toMatchObject({ status: "ok", pages: 42 });
		expect(answer.meta.timezone).toBe("UTC");
		const none = (await askWebServed({ kind: "web_served" }, answering())) as {
			results: { status: string };
		};
		expect(none.results.status).toBe("not_configured");
	});
});
