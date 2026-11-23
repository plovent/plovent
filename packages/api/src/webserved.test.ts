/**
 * Pages served (API.md §5.46), read from the deployment's Analytics Engine
 * dataset: counted by sampling, by day in the project's zone, by page and by
 * country, for the project alone; and said where it cannot be read.
 */

import { describe, expect, it } from "vitest";
import { servedReaderOf } from "./account-analytics.ts";
import type { Answering } from "./question.ts";
import { askWebServed } from "./webserved.ts";

const ACCOUNT = "0123456789abcdef0123456789abcdef";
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
					{ host: "shop.example.com", day: "2026-11-10 00:00:00", pages: "12" },
					{ host: "shop.example.com", day: "2026-11-11 00:00:00", pages: 30 },
				]
			: sql.includes("AS path")
				? [{ host: "shop.example.com", path: "/pricing", pages: "25" }]
				: [
						{ host: "shop.example.com", country: "DE", pages: 20 },
						{ host: "shop.example.com", country: "", pages: 2 },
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
			sources: [{ host: "shop.example.com", source: "worker", pages: 42 }],
			cloudflare: null,
		});
		expect(asked).toHaveLength(3);
		for (const sql of asked) {
			// A page served's own rows: an agent's request names its kind in `blob4`.
			expect(sql).toContain("FROM plovent_test_page_tallies WHERE index1 = 'shop' AND blob4 = ''");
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

/**
 * Cloudflare's GraphQL Analytics API at the account, beside Analytics
 * Engine: its dataset's settings, the hosts' user agents, and their pages
 * by host and hour, by path and by country, as a static site's are read.
 */
function cloudflare(options: { keeps?: number; refuse?: boolean } = {}) {
	const asked: string[] = [];
	const ae = engine();
	const fetch = async (url: string, init: RequestInit) => {
		if (!url.endsWith("/graphql")) return ae.fetch(url, init);
		expect(new Headers(init.headers).get("authorization")).toBe("Bearer t0ken");
		const query = (JSON.parse(String(init.body)) as { query: string }).query;
		asked.push(query);
		if (options.refuse) {
			return Response.json({
				data: null,
				errors: [{ message: "not authorized for that account" }],
			});
		}
		const account: Record<string, unknown> = {};
		if (query.includes("settings")) {
			const keeps = options.keeps ?? 2_764_800;
			account.settings = {
				httpRequestsAdaptiveGroups: {
					enabled: true,
					maxDuration: 2_764_800,
					notOlderThan: keeps,
					maxPageSize: 10_000,
				},
			};
		}
		if (query.includes("a0:")) {
			account.a0 = [
				{ count: 9, dimensions: { userAgent: "Mozilla/5.0 Chrome/150.0" } },
				{ count: 3, dimensions: { userAgent: "curl/8.7.1" } },
			];
		}
		if (query.includes("d0:")) {
			// A page of the Worker's own host too: Cloudflare sees every host, and is read for the rest alone.
			account.d0 = [
				{
					count: 4,
					dimensions: {
						clientRequestHTTPHost: "blog.example.com",
						datetimeHour: "2026-11-10T23:00:00Z",
					},
				},
				{
					count: 5,
					dimensions: {
						clientRequestHTTPHost: "blog.example.com",
						datetimeHour: "2026-11-10T12:00:00Z",
					},
				},
				{
					count: 7,
					dimensions: {
						clientRequestHTTPHost: "shop.example.com",
						datetimeHour: "2026-11-10T12:00:00Z",
					},
				},
			];
			account.p0 = [
				{
					count: 9,
					dimensions: { clientRequestHTTPHost: "blog.example.com", clientRequestPath: "/hello/" },
				},
				{
					count: 7,
					dimensions: { clientRequestHTTPHost: "shop.example.com", clientRequestPath: "/pricing" },
				},
			];
			account.c0 = [
				{
					count: 6,
					dimensions: { clientRequestHTTPHost: "blog.example.com", clientCountryName: "FR" },
				},
				{
					count: 3,
					dimensions: { clientRequestHTTPHost: "blog.example.com", clientCountryName: "XX" },
				},
				{
					count: 7,
					dimensions: { clientRequestHTTPHost: "shop.example.com", clientCountryName: "DE" },
				},
			];
		}
		return Response.json({ data: { viewer: { accounts: [account] } }, errors: null });
	};
	return { asked, sql: ae.asked, fetch };
}

describe("pages served of a host no Worker counted, read of Cloudflare", () => {
	const HOSTS = { ...ENV, CLOUDFLARE_HOSTS: "shop.example.com, Blog.Example.com" };
	const isBotAgent = (agent: string) => agent.startsWith("curl/");

	it("are Cloudflare's count of the project's other hosts, its bots left out, beside its Worker's", async () => {
		const { asked, fetch } = cloudflare();
		const put: string[] = [];
		const cache = {
			get: async () => null,
			put: async (key: string) => {
				put.push(key);
			},
			drop: async () => {},
		};
		const read = await servedReaderOf(
			HOSTS,
			{ fetch, isBotAgent, cache },
			NOW,
			"shop",
		)(WINDOW, "Europe/Berlin");
		expect(read).toEqual({
			status: "ok",
			detail: null,
			pages: 51,
			// 23:00 UTC on the 10th is the 11th in Berlin.
			days: [
				{ day: "2026-11-10", pages: 17 },
				{ day: "2026-11-11", pages: 34 },
			],
			paths: [
				{ host: "shop.example.com", path: "/pricing", pages: 25 },
				{ host: "blog.example.com", path: "/hello/", pages: 9 },
			],
			countries: [
				{ country: "DE", pages: 20 },
				{ country: "FR", pages: 6 },
				{ country: null, pages: 5 },
			],
			sources: [
				{ host: "shop.example.com", source: "worker", pages: 42 },
				{ host: "blog.example.com", source: "cloudflare", pages: 9 },
			],
			cloudflare: {
				status: "ok",
				detail: null,
				hosts: ["blog.example.com"],
				read: { from: WINDOW.from.getTime(), to: WINDOW.to.getTime() },
				truncated: false,
			},
		});
		expect(put).toHaveLength(1);
		const [, agents, pages] = asked;
		expect(agents).toContain(
			'accounts(filter: { accountTag: "0123456789abcdef0123456789abcdef" })',
		);
		expect(agents).toContain("dimensions { userAgent }");
		for (const query of [agents, pages]) {
			expect(query).toContain('requestSource: "eyeball"');
			expect(query).toContain('verifiedBotCategory: ""');
			expect(query).toContain('clientRequestHTTPMethodName: "GET"');
			expect(query).toContain("edgeResponseStatus: 200");
			expect(query).toContain('edgeResponseContentTypeName: "html"');
			expect(query).toContain('clientRequestHTTPProtocol_in: ["HTTP/2", "HTTP/3"]');
			expect(query).toContain('clientRequestHTTPHost_in: ["shop.example.com", "blog.example.com"]');
			expect(query).toContain(
				'datetime_geq: "2026-11-05T00:00:00Z", datetime_leq: "2026-11-11T23:59:59Z"',
			);
		}
		// The bots the deployment's filter names are left out by their user agents.
		expect(agents).not.toContain("userAgent_notin");
		expect(pages).toContain('userAgent_notin: ["curl/8.7.1"]');
	});

	it("are Cloudflare's alone where no Worker counts, and only its verified bots left out without a filter", async () => {
		const { asked, fetch } = cloudflare();
		const { PAGE_TALLIES_DATASET: _, ...staticSite } = HOSTS;
		const read = await servedReaderOf(staticSite, { fetch }, NOW, "shop")(WINDOW, "UTC");
		expect(read).toMatchObject({
			status: "ok",
			pages: 16,
			days: [{ day: "2026-11-10", pages: 16 }],
			sources: [
				{ host: "blog.example.com", source: "cloudflare", pages: 9 },
				{ host: "shop.example.com", source: "cloudflare", pages: 7 },
			],
			countries: [
				{ country: "DE", pages: 7 },
				{ country: "FR", pages: 6 },
				{ country: null, pages: 3 },
			],
		});
		expect(asked.some((query) => query.includes("a0:"))).toBe(false);
		expect(asked.some((query) => query.includes("userAgent_notin"))).toBe(false);
	});

	it("say how far back Cloudflare keeps, and why it was not read, the Worker's count kept", async () => {
		const cut = await servedReaderOf(
			HOSTS,
			{ fetch: cloudflare({ keeps: 3 * 86_400 }).fetch, isBotAgent },
			NOW,
			"shop",
		)(WINDOW, "UTC");
		expect(cut.status).toBe("partial");
		expect(cut.detail).toMatch(
			/^Cloudflare keeps 3 days of the account's requests on its plan: its count is from 2026-11-09T00:01:00.000Z on$/,
		);
		expect(cut.cloudflare?.read?.from).toBe(Date.parse("2026-11-09T00:01:00Z"));

		const put: string[] = [];
		const cache = {
			get: async () => null,
			put: async (key: string) => {
				put.push(key);
			},
			drop: async () => {},
		};
		const refused = await servedReaderOf(
			HOSTS,
			{ fetch: cloudflare({ refuse: true }).fetch, isBotAgent, cache },
			NOW,
			"shop",
		)(WINDOW, "UTC");
		expect(refused).toMatchObject({
			status: "partial",
			pages: 42,
			sources: [{ host: "shop.example.com", source: "worker", pages: 42 }],
			cloudflare: { status: "unavailable", hosts: ["blog.example.com"], read: null },
		});
		expect(refused.detail).toContain("not authorized for that account");
		// A refusal is asked again next time: a token fixed is read at once.
		expect(put).toHaveLength(0);
	});

	it("are not read of Cloudflare where the Worker counted every host the project names", async () => {
		const { asked, fetch } = cloudflare();
		const read = await servedReaderOf(
			{ ...ENV, CLOUDFLARE_HOSTS: "shop.example.com" },
			{ fetch, isBotAgent },
			NOW,
			"shop",
		)(WINDOW, "UTC");
		expect(read).toMatchObject({ status: "ok", pages: 42, cloudflare: null });
		expect(read.sources).toEqual([{ host: "shop.example.com", source: "worker", pages: 42 }]);
		expect(asked.length).toBeGreaterThan(0);
	});

	it("say what to set where neither counter is", async () => {
		const { PAGE_TALLIES_DATASET: _, ...bare } = ENV;
		expect(await servedReaderOf(bare, {}, NOW, "shop")(WINDOW, "UTC")).toMatchObject({
			status: "not_configured",
			detail: expect.stringContaining("`cloudflare_hosts`"),
			sources: [],
			cloudflare: null,
		});
	});
});
