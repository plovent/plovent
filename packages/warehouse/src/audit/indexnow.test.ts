/**
 * IndexNow from the daily site audit (API.md §5.72), as its Workflow runs
 * it: the audit's state over `node:sqlite`, a site whose sitemap changes
 * from day to day stood in for, and IndexNow's endpoint stood in for. The
 * first run with it on posts nothing; after it, only the URLs new or whose
 * `lastmod` moved, one post a host, on the project's own hosts; each answer
 * kept, a 403 said as the key file not reachable yet, its URLs posted again
 * next run.
 */

import { describe, expect, it } from "vitest";
import { RestCatalog } from "@plovent/iceberg";
import { MemoryCatalog, MemoryStore } from "../../../iceberg/src/testing.ts";
import { nodeSql } from "../../../destinations/src/sql.fixture.ts";
import type { AdSteps } from "../ads/read.ts";
import {
	INDEXNOW_ENDPOINT,
	indexNowOutcomeOf,
	isIndexNowKey,
	lastmodMoved,
	newIndexNowKey,
} from "./indexnow.ts";
import { SiteAudits } from "./object.ts";
import { type AuditReadDeps, runSiteAudit } from "./read.ts";
import type { AuditConfig, AuditReadParams } from "./types.ts";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-13T06:15:00Z");
const KEY = "0123456789abcdef0123456789abcdef";
const ON: AuditConfig = {
	hosts: ["example.com", "blog.example.com"],
	source: "site_hosts",
	pages_per_day: 1,
	inspect_per_day: 0,
	indexnow: { key: KEY },
};

function steps(): AdSteps {
	const kept = new Map<string, unknown>();
	return {
		do: async <T>(name: string, run: () => Promise<T>) => {
			if (kept.has(name)) return kept.get(name) as T;
			const value = await run();
			kept.set(name, value);
			return value;
		},
		sleep: async () => {},
	};
}

/** The site's sitemaps, by host: each path and its `lastmod`, changed between runs. */
type Listing = Record<string, Record<string, string | null>>;

function setup(answer: (body: Record<string, unknown>) => number = () => 200) {
	const store = new MemoryStore();
	const catalog = new RestCatalog({
		endpoint: "https://catalog.example/a/b",
		warehouse: "a_b",
		token: "t",
		fetch: new MemoryCatalog({}, store).fetch,
	});
	let now = NOW;
	const started: AuditReadParams[] = [];
	const audits = new SiteAudits(
		nodeSql(),
		"proj-1",
		{ start: async (params) => void started.push(params) },
		() => now,
	);
	const listing: Listing = { "example.com": {}, "blog.example.com": {} };
	const posts: Array<Record<string, unknown>> = [];
	const fetch: AuditReadDeps["fetch"] = async (url, init) => {
		if (url === INDEXNOW_ENDPOINT) {
			const body = JSON.parse(init.body as string) as Record<string, unknown>;
			posts.push({ ...body, contentType: new Headers(init.headers).get("content-type") });
			return new Response(null, { status: answer(body) });
		}
		const { hostname, pathname } = new URL(url);
		if (pathname === "/robots.txt") return new Response("User-agent: *\nAllow: /\n");
		if (pathname === "/sitemap.xml") {
			const entries = Object.entries(listing[hostname] ?? {})
				.map(
					([path, lastmod]) =>
						`<url><loc>https://${hostname}${path}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ""}</url>`,
				)
				.join("");
			return new Response(
				`<urlset>${entries}<url><loc>https://elsewhere.example.net/x</loc></url></urlset>`,
				{ headers: { "content-type": "application/xml" } },
			);
		}
		return new Response("<!doctype html><title>t</title>", {
			headers: { "content-type": "text/html" },
		});
	};
	const deps: AuditReadDeps = {
		object: {
			startRun: async (run) => audits.startRun(run),
			active: async (run) => audits.active(run),
			listed: async (run, listed) => audits.listed(run, listed),
			fetched: async (run, step, urls, requests, findings) =>
				audits.fetched(run, step, urls, requests, findings),
			inspectPlan: async (run) => audits.inspectPlan(run),
			inspected: async (run, step, urls, requests, problems) =>
				audits.inspected(run, step, urls, requests, problems),
			finishRun: async (run, outcome) => audits.finishRun(run, outcome),
			tablesMade: async (kinds) => audits.tablesMade(kinds),
			indexNowPlan: async (run) => audits.indexNowPlan(run),
			indexNowPosted: async (run, post) => audits.indexNowPosted(run, post),
		},
		fetch,
		now: () => now,
		target: () => ({ catalog, store, namespace: "warehouse", project: "proj-1" }),
	};
	let day = 0;
	/** The next day's run, its sitemaps as `listing` says. */
	const runDay = async (config: AuditConfig = ON) => {
		now = NOW + day++ * DAY;
		const ticked = await audits.tick(config);
		if (!ticked.started) throw new Error(`not started: ${ticked.reason}`);
		await runSiteAudit(steps(), deps, started.at(-1) as AuditReadParams);
		return audits.state.run(ticked.started.id);
	};
	return { audits, listing, posts, runDay };
}

describe("IndexNow from the site audit", () => {
	it("takes the first run with it on as the baseline, then posts only what is new or whose lastmod moved, a post a host", async () => {
		const { listing, posts, runDay, audits } = setup();
		listing["example.com"] = { "/": "2026-12-01", "/a": "2026-12-01", "/b": null };
		listing["blog.example.com"] = { "/post": "2026-12-01T10:00:00Z" };
		const first = await runDay();
		expect(first?.indexnow).toEqual({ baseline: true, changed: 0, posted: 0, posts: [] });
		expect(posts).toEqual([]);

		// The next day: /a moved, /c is new, /b says a lastmod for the first time, / the same time written otherwise.
		listing["example.com"] = {
			"/": "2026-12-01T00:00:00Z",
			"/a": "2026-12-12",
			"/b": "2026-12-12",
			"/c": null,
		};
		listing["blog.example.com"] = { "/post": "2026-12-01T10:00:00Z", "/new": null };
		const second = await runDay();
		expect(posts).toEqual([
			{
				host: "blog.example.com",
				key: KEY,
				keyLocation: `https://blog.example.com/${KEY}.txt`,
				urlList: ["https://blog.example.com/new"],
				contentType: "application/json; charset=utf-8",
			},
			{
				host: "example.com",
				key: KEY,
				keyLocation: `https://example.com/${KEY}.txt`,
				urlList: ["https://example.com/a", "https://example.com/c"],
				contentType: "application/json; charset=utf-8",
			},
		]);
		expect(second?.indexnow).toMatchObject({
			baseline: false,
			changed: 3,
			posted: 3,
			posts: [
				{ host: "blog.example.com", count: 1, status: 200, outcome: "accepted" },
				{ host: "example.com", count: 2, status: 200, outcome: "accepted" },
			],
		});
		expect(audits.indexNow()).toMatchObject({ baseline_day: "2026-12-13", pending: 0 });
		expect(audits.indexNow().posts[0]).toMatchObject({
			day: "2026-12-14",
			host: "example.com",
			count: 2,
			status: 200,
		});

		// Nothing changed: nothing posted.
		await runDay();
		expect(posts).toHaveLength(2);
	});

	it("says a 403 as the key file not reachable yet, with the URL to check, and posts its URLs again next run", async () => {
		let status = 403;
		const { listing, posts, runDay, audits } = setup(() => status);
		listing["example.com"] = { "/": null };
		await runDay();
		listing["example.com"] = { "/": null, "/a": null };
		const refused = await runDay();
		expect(refused?.indexnow?.posts).toEqual([
			{ host: "example.com", count: 1, status: 403, outcome: "key_not_valid" },
		]);
		const last = audits.indexNow().posts[0];
		expect(last).toMatchObject({
			outcome: "key_not_valid",
			key_location: `https://example.com/${KEY}.txt`,
			retried: true,
		});
		expect(last?.message).toMatch(
			/^The key file isn't reachable yet: https:\/\/example\.com\/0123/u,
		);
		expect(audits.indexNow().pending).toBe(1);

		// The key file served now: the URL still waiting is posted beside the day's new one.
		status = 202;
		listing["example.com"] = { "/": null, "/a": null, "/b": null };
		await runDay();
		expect(posts.at(-1)?.urlList).toEqual(["https://example.com/a", "https://example.com/b"]);
		expect(audits.indexNow().pending).toBe(0);
		expect(audits.indexNow().posts[0]?.outcome).toBe("pending_key");
	});

	it("drops URLs IndexNow refuses for good, and keeps those it asks to wait", async () => {
		let status = 422;
		const { listing, posts, runDay, audits } = setup(() => status);
		listing["example.com"] = {};
		await runDay();
		listing["example.com"] = { "/a": null };
		await runDay();
		expect(audits.indexNow().pending).toBe(0);
		status = 429;
		listing["example.com"] = { "/a": null, "/b": null };
		await runDay();
		expect(audits.indexNow().pending).toBe(1);
		expect(audits.indexNow().posts[0]?.outcome).toBe("too_many");
		status = 200;
		await runDay();
		expect(posts.at(-1)?.urlList).toEqual(["https://example.com/b"]);
		expect(audits.indexNow().pending).toBe(0);
	});

	it("posts nothing while it is off, and starts over from a new baseline once it is on again", async () => {
		const { listing, posts, runDay, audits } = setup();
		listing["example.com"] = { "/": null };
		await runDay();
		listing["example.com"] = { "/": null, "/a": null };
		const off = await runDay({ ...ON, indexnow: null });
		expect(off?.indexnow).toBeNull();
		expect(audits.indexNow().baseline_day).toBeNull();
		listing["example.com"] = { "/": null, "/a": null, "/b": null };
		const again = await runDay();
		expect(again?.indexnow).toMatchObject({ baseline: true });
		expect(posts).toEqual([]);
		// A new key is a new start too.
		listing["example.com"] = { "/": null, "/a": null, "/b": null, "/c": null };
		const rekeyed = await runDay({ ...ON, indexnow: { key: "f".repeat(32) } });
		expect(rekeyed?.indexnow).toMatchObject({ baseline: true });
		expect(posts).toEqual([]);
	});
});

describe("IndexNow's pieces", () => {
	it("makes keys of 32 lowercase hex characters, each its own", () => {
		const a = newIndexNowKey();
		expect(isIndexNowKey(a)).toBe(true);
		expect(a).not.toBe(newIndexNowKey());
		expect(isIndexNowKey("ABCDEF0123456789abcdef0123456789")).toBe(false);
		expect(isIndexNowKey("abc")).toBe(false);
	});

	it("reads a lastmod as moved only where both say a different time", () => {
		expect(lastmodMoved("2026-12-01", "2026-12-02")).toBe(true);
		expect(lastmodMoved("2026-12-01", "2026-12-01T00:00:00Z")).toBe(false);
		expect(lastmodMoved(null, "2026-12-01")).toBe(false);
		expect(lastmodMoved("2026-12-01", null)).toBe(false);
		expect(lastmodMoved("someday", "another day")).toBe(true);
	});

	it("reads each status IndexNow documents", () => {
		const at = `https://example.com/${KEY}.txt`;
		expect(
			[200, 202, 400, 403, 422, 429, 500, null].map((status) => {
				const said = indexNowOutcomeOf(status, at);
				return [status, said.outcome, said.retried];
			}),
		).toEqual([
			[200, "accepted", false],
			[202, "pending_key", false],
			[400, "bad_request", false],
			[403, "key_not_valid", true],
			[422, "unprocessable", false],
			[429, "too_many", true],
			[500, "failed", true],
			[null, "failed", true],
		]);
		expect(indexNowOutcomeOf(403, at).message).toContain(at);
	});
});
