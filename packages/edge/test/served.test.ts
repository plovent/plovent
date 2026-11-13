/**
 * A page a site's own server served, counted as a number (API.md §5.46):
 * `/posthog/served`, passed on by the site's server, never from the
 * internet; a bot's page left out; each counted by project, host, path and
 * the visitor's country, and nothing else.
 */

import { MemorySink, NoopMeter, StaticTenantResolver } from "@plovent/adapters";
import type { IngestDeps } from "@plovent/ingest";
import { describe, expect, it } from "vitest";
import type { IngestLimits } from "../src/limits.ts";
import { handleRequest } from "../src/router.ts";
import type { ServedPage } from "../src/served.ts";

const TOKEN = "phc_served_test";
const DEPLOYMENT = "https://ingest.example.test/posthog";
const CHROME =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

function deployment(
	options: { passedOn?: boolean; proxiedFor?: string; limits?: IngestLimits } = { passedOn: true },
) {
	const counted: ServedPage[] = [];
	const deps: IngestDeps = {
		tenants: new StaticTenantResolver(TOKEN, "shop"),
		people: {
			touches: 0,
			process: async () => ({ results: [], cached: true }),
			lookup: async () => null,
		},
		sink: new MemorySink(),
		meter: new NoopMeter(),
		clock: { now: () => Date.now() },
		geo: { country: "DE", region: null, city: null },
	};
	const call = (request: Request) =>
		handleRequest(request, {
			deps,
			...options,
			served: { count: (page) => counted.push(page) },
			bots: { visitor: true },
		});
	return { call, counted };
}

const served = (body: unknown, userAgent = CHROME) =>
	new Request(`${DEPLOYMENT}/served`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"user-agent": userAgent,
			"accept-language": "de-DE,de;q=0.9",
			"sec-fetch-mode": "navigate",
		},
		body: JSON.stringify(body),
	});

const page = { api_key: TOKEN, host: "Shop.Example.com", path: "/pricing" };

describe("a page a site's own server served", () => {
	it("is counted by project, host, path and the visitor's country, and nothing else", async () => {
		const { call, counted } = deployment();
		const answered = await call(served(page));
		expect(answered.status).toBe(204);
		expect(counted).toEqual([
			{ project: "shop", host: "shop.example.com", path: "/pricing", country: "DE" },
		]);
	});

	it("is taken only from a site's own server, and for the project its proxy secret is", async () => {
		const internet = deployment({});
		expect((await internet.call(served(page))).status).toBe(403);
		expect(internet.counted).toHaveLength(0);
		// A proxy secret holds every request to its own project: another's token is no one's there.
		const other = deployment({ passedOn: true, proxiedFor: "another" });
		expect((await other.call(served(page))).status).toBe(401);
		expect(other.counted).toHaveLength(0);
	});

	it("leaves out a bot's page, answered all the same", async () => {
		const { call, counted } = deployment();
		const crawler = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
		expect((await call(served(page, crawler))).status).toBe(204);
		expect(counted).toHaveLength(0);
	});

	it("is held to the project's rate limits and its visitor's, as their capture is: 429, and not counted", async () => {
		const asked: Array<[project: string, events: number]> = [];
		let over = false;
		const { call, counted } = deployment({
			passedOn: true,
			limits: {
				admit: async (tenant, _request, events) => {
					asked.push([tenant.project_id, events]);
					return over ? { scope: "client", retryAfter: 30 } : null;
				},
			},
		});
		expect((await call(served(page))).status).toBe(204);
		over = true;
		const refused = await call(served(page));
		expect(refused.status).toBe(429);
		expect(refused.headers.get("retry-after")).toBe("30");
		expect(counted).toHaveLength(1);
		// Each asked as one event of its project; what is no count asks nothing.
		expect(asked).toEqual([
			["shop", 1],
			["shop", 1],
		]);
		await call(served({ ...page, path: "pricing" }));
		await call(served({ ...page, api_key: "phc_unknown" }));
		expect(asked).toHaveLength(2);
	});

	it("refuses what is no count, a token no project has, and anything but a POST", async () => {
		const { call, counted } = deployment();
		for (const body of [
			{ ...page, path: "pricing" },
			{ ...page, path: "/pricing?utm_source=mail" },
			{ ...page, host: "shop example" },
			{ host: "shop.example.com", path: "/" },
			"not an object",
		]) {
			expect((await call(served(body))).status).toBe(400);
		}
		expect((await call(served({ ...page, api_key: "phc_unknown" }))).status).toBe(401);
		expect((await call(new Request(`${DEPLOYMENT}/served`))).status).toBe(405);
		expect(counted).toHaveLength(0);
	});
});
