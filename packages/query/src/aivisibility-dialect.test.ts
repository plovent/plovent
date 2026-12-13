/**
 * AI visibility's read (API.md §5.72) in Basin SQL's subset and in DuckDB,
 * and its sums: a failed check is no answer, the citation rate is the share
 * of answers citing an own host, other domains are counted once an answer,
 * and the site's own pages are named with the engines that cite them.
 */

import { describe, expect, it } from "vitest";
import { aiVisibilityRowsSql, checkRowsOf, summarizeAiVisibility } from "./aivisibility.ts";
import { checkDialect } from "./dialect.ts";
import { duckRows, hasDuckDb } from "./engines.fixture.ts";

const cite = (url: string, position: number, own = false) => ({
	url,
	host: new URL(url).hostname,
	position,
	own,
});

const rows = [
	[
		"2026-12-13",
		"p1",
		"best analytics",
		"perplexity-api",
		true,
		2,
		true,
		[cite("https://review.example/a", 1), cite("https://example.com/pricing", 2, true)],
		null,
		0.006,
	],
	[
		"2026-12-13",
		"p1",
		"best analytics",
		"openai-web-search",
		false,
		null,
		false,
		[cite("https://review.example/b", 1), cite("https://other.example/", 2)],
		null,
		0.03,
	],
	[
		"2026-12-14",
		"p1",
		"best analytics",
		"perplexity-api",
		true,
		1,
		false,
		[cite("https://example.com/pricing", 1, true), cite("https://example.com/docs", 3, true)],
		null,
		0.006,
	],
	[
		"2026-12-14",
		"p2",
		"cookieless analytics",
		"openai-web-search",
		false,
		null,
		false,
		[],
		"timeout: no answer in time",
		0.034,
	],
	// Outside the days asked.
	["2026-12-01", "p1", "best analytics", "perplexity-api", true, 1, true, [], null, 0.006],
] as const;

const table = `(SELECT * FROM (VALUES ${rows
	.map(
		([date, id, prompt, engine, cited, position, brand, citations, error, cost], i) =>
			`('${date}', TIMESTAMPTZ '${date} 06:0${i}:00+00', '${id}', '${prompt}', '${engine}', 'm', ${cited}, ${position ?? "CAST(NULL AS BIGINT)"}, ${brand}, '${JSON.stringify(citations)}', ${error === null ? "CAST(NULL AS VARCHAR)" : `'${error}'`}, ${cost})`,
	)
	.join(
		", ",
	)}) AS t(date, checked_at, prompt_id, prompt, engine, model, cited, own_best_position, brand_named, citations, error, cost_usd))`;

const DAYS = { from: "2026-12-08", to: "2026-12-14" };

describe("AI visibility's read, as Basin SQL takes it", () => {
	it("keeps to the dialect", () => {
		expect(checkDialect(aiVisibilityRowsSql("warehouse.aiv_checks_v1_test_0", DAYS))).toEqual([]);
	});
});

describe.skipIf(!hasDuckDb())("AI visibility's read, in DuckDB", () => {
	const summary = () =>
		summarizeAiVisibility(checkRowsOf(duckRows(aiVisibilityRowsSql(table, DAYS))));

	it("reads the days asked, and leaves a failed check out of every rate", () => {
		const { totals, engines } = summary();
		expect(totals).toMatchObject({ checks: 4, answered: 3, failed: 1, cited: 2, brand_named: 1 });
		expect(totals.citation_rate).toBeCloseTo(2 / 3, 10);
		expect(totals.cost_usd).toBeCloseTo(0.076, 10);
		expect(engines.map((one) => [one.engine, one.citation_rate, one.mean_position])).toEqual([
			["perplexity-api", 1, 1.5],
			["openai-web-search", 0, null],
		]);
	});

	it("says each prompt's rate and each engine's latest answer, a failure as null", () => {
		const { prompts } = summary();
		expect(prompts.map((one) => [one.prompt_id, one.citation_rate, one.latest])).toEqual([
			["p1", 2 / 3, { "perplexity-api": true, "openai-web-search": false }],
			["p2", null, { "openai-web-search": null }],
		]);
		expect(prompts[0]?.last_checked).toBe("2026-12-14T06:02:00.000Z");
	});

	it("counts other domains once an answer, and names the site's own pages cited", () => {
		const { domains, pages, daily } = summary();
		expect(domains).toEqual([
			{ host: "review.example", answers: 2 },
			{ host: "other.example", answers: 1 },
		]);
		expect(pages).toEqual([
			{
				url: "https://example.com/pricing",
				host: "example.com",
				path: "/pricing",
				answers: 2,
				engines: ["perplexity-api"],
				best_position: 1,
			},
			{
				url: "https://example.com/docs",
				host: "example.com",
				path: "/docs",
				answers: 1,
				engines: ["perplexity-api"],
				best_position: 3,
			},
		]);
		expect(daily.map((one) => [one.date, one.engine, one.citation_rate])).toEqual([
			["2026-12-13", "openai-web-search", 0],
			["2026-12-13", "perplexity-api", 1],
			["2026-12-14", "openai-web-search", null],
			["2026-12-14", "perplexity-api", 1],
		]);
	});
});
