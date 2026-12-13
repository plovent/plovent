/**
 * IndexNow's key file (API.md §5.72): `/<key>.txt` answered with the
 * project's key from the local flags feed, where it sets `indexnow`, by
 * `handle` and by the fetch handler's wrapper alike; waited for on a cold
 * isolate; and anything else (another path, another key, IndexNow off, a
 * feed the Worker may not read) left to the site's own handler.
 */

import { localFeed } from "@plovent/flags";
import { beforeEach, describe, expect, it } from "vitest";
import { forgetConsentRequirements, handle, serveForAgents, type WorkerOptions } from "./index.ts";

const TOKEN = "phc_indexnow";
const HOST = "https://plovent.example";
const KEY = "0123456789abcdef0123456789abcdef";

/** The deployment, its feed carrying the key where given: what it was asked. */
function deployment(key: string | undefined) {
	const asked: string[] = [];
	const fetch = (async (input: RequestInfo | URL) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		asked.push(url.pathname);
		if (url.pathname === "/v0/flags/local") {
			await new Promise((resolve) => setTimeout(resolve, 5));
			return Response.json(
				localFeed(
					{
						flags: [],
						groupTypes: {},
						cookielessExperiments: {},
						...(key ? { indexNowKey: key } : {}),
					},
					{
						id: "default",
						timezone: "UTC",
						weekStart: "sunday",
						consent: { required: false, unknown_country: true },
					},
				),
			);
		}
		return Response.json({ hasFeatureFlags: false, consent: {} });
	}) as typeof globalThis.fetch;
	return { asked, fetch };
}

const options = (
	fetch: typeof globalThis.fetch,
	more: Partial<WorkerOptions> = {},
): WorkerOptions => ({
	projectToken: TOKEN,
	host: HOST,
	fetch,
	flagsToken: "phx_local",
	localFlags: false,
	pageviews: false,
	servedPages: false,
	crawls: false,
	consent: false,
	...more,
});

const site = async () => new Response("the site's own", { status: 404 });

beforeEach(() => forgetConsentRequirements());

describe("IndexNow's key file", () => {
	it("answers /<key>.txt with the key as plain text, waiting for the feed on a cold isolate, local flags off or not", async () => {
		const { fetch, asked } = deployment(KEY);
		const answer = await handle(
			new Request(`https://www.example.com/${KEY}.txt`),
			site,
			options(fetch),
		);
		expect(answer.status).toBe(200);
		expect(await answer.text()).toBe(KEY);
		expect(answer.headers.get("content-type")).toBe("text/plain; charset=utf-8");
		expect(asked).toContain("/v0/flags/local");
		const head = await handle(
			new Request(`https://www.example.com/${KEY}.txt`, { method: "HEAD" }),
			site,
			options(fetch),
		);
		expect(head.status).toBe(200);
		expect(await head.text()).toBe("");
	});

	it("answers it in the fetch handler's wrapper too, before the handler", async () => {
		const { fetch } = deployment(KEY);
		const answer = await serveForAgents(
			new Request(`https://blog.example.com/${KEY}.txt`),
			site,
			options(fetch),
		);
		expect(await answer.text()).toBe(KEY);
	});

	it("leaves every other request to the site: another key, another path, IndexNow off, no feed", async () => {
		const on = deployment(KEY);
		for (const path of [
			`/${"f".repeat(32)}.txt`,
			`/${KEY}.txt/`,
			`/a/${KEY}.txt`,
			`/${KEY.toUpperCase()}.txt`,
			"/robots.txt",
		]) {
			const answer = await handle(
				new Request(`https://www.example.com${path}`),
				site,
				options(on.fetch),
			);
			expect([path, await answer.text()]).toEqual([path, "the site's own"]);
		}
		const post = await handle(
			new Request(`https://www.example.com/${KEY}.txt`, { method: "POST" }),
			site,
			options(on.fetch),
		);
		expect(await post.text()).toBe("the site's own");
		// A page never asks the feed for it.
		const quiet = deployment(KEY);
		forgetConsentRequirements();
		await handle(new Request("https://www.example.com/about"), site, options(quiet.fetch));
		expect(quiet.asked).not.toContain("/v0/flags/local");

		forgetConsentRequirements();
		const off = deployment(undefined);
		const answer = await handle(
			new Request(`https://www.example.com/${KEY}.txt`),
			site,
			options(off.fetch),
		);
		expect(await answer.text()).toBe("the site's own");

		forgetConsentRequirements();
		const unread = deployment(KEY);
		const none = await handle(
			new Request(`https://www.example.com/${KEY}.txt`),
			site,
			options(unread.fetch, { flagsToken: undefined }),
		);
		expect(await none.text()).toBe("the site's own");
		expect(unread.asked).not.toContain("/v0/flags/local");
	});
});
