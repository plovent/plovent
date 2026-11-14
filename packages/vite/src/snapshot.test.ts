/**
 * A request's snapshot, as `@plovent/worker` writes the page's head: had
 * through the Worker's own functions, read back from its script, once a
 * request, and none for no one.
 */

import { identityCookieName, serializeIdentityCookie } from "@plovent/browser/cookie";
import { bootstrapScript, type FlagsResponse } from "@plovent/browser/flags";
import type { WorkerOptions } from "@plovent/worker";
import { describe, expect, it } from "vitest";
import { bootstrapValue, pageSnapshot, requestSnapshot, snapshotOf } from "./snapshot.ts";

const TOKEN = "phc_snapshot_test";

const answer: FlagsResponse = {
	flags: {
		"hero-test": {
			key: "hero-test",
			value: "bold",
			reason: { code: "experiment_split", condition_index: 0 },
			metadata: { id: 1, version: 2, config_version: 2, variant_key: "bold" },
		},
	},
	errorsWhileComputingFlags: false,
};

/** A deployment answering `/flags` with `answer`, and its remote config; what it was asked. */
function deployment() {
	const asked: string[] = [];
	const fetch = (async (input: RequestInfo | URL) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		asked.push(url.pathname);
		if (url.pathname.endsWith("/config")) return Response.json({ hasFeatureFlags: true });
		if (url.pathname === "/posthog/flags/") return Response.json(answer);
		return new Response(null, { status: 404 });
	}) as typeof globalThis.fetch;
	return { asked, fetch };
}

const options = (
	fetch: typeof globalThis.fetch,
	more: Partial<WorkerOptions> = {},
): WorkerOptions => ({
	projectToken: TOKEN,
	host: "https://plovent.example.com",
	fetch,
	env: {},
	tracing: null,
	consent: false,
	...more,
});

const returning = (headers: Record<string, string> = {}) =>
	new Request("https://site.example/", {
		headers: {
			accept: "text/html",
			cookie: `${identityCookieName(TOKEN)}=${encodeURIComponent(
				serializeIdentityCookie({ distinctId: "visitor-7", isIdentified: false }),
			)}`,
			...headers,
		},
	});

describe("bootstrapValue", () => {
	it("reads back what `bootstrapScript` writes, escapes and all", () => {
		const value = { distinctId: "a</script> b", response: answer };
		expect(bootstrapValue(bootstrapScript(value))).toEqual(value);
	});

	it("is none for anything else", () => {
		for (const script of [
			"",
			"window.other={};",
			"window.__PLOVENT_BOOTSTRAP__=[1];",
			"window.__PLOVENT_BOOTSTRAP__={",
		]) {
			expect(bootstrapValue(script)).toBeUndefined();
		}
	});
});

describe("snapshotOf", () => {
	it("is the returning visitor's flags, as the page's head has them", async () => {
		const { fetch } = deployment();
		expect(await snapshotOf(returning(), options(fetch))).toEqual({
			distinctId: "visitor-7",
			isIdentified: false,
			response: answer,
		});
	});

	it("is none for no one, nor where the bootstrap is off or there is no deployment", async () => {
		const { fetch, asked } = deployment();
		const stranger = new Request("https://site.example/", { headers: { accept: "text/html" } });
		expect(await snapshotOf(stranger, options(fetch))).toBeUndefined();
		expect(await snapshotOf(returning(), options(fetch, { bootstrap: false }))).toBeUndefined();
		expect(await snapshotOf(returning(), options(fetch, { host: undefined }))).toBeUndefined();
		expect(asked.filter((path) => path.includes("flags"))).toEqual([]);
	});

	it("names no one whose browser says no", async () => {
		const { fetch } = deployment();
		const snapshot = await snapshotOf(
			returning({ "sec-gpc": "1" }),
			options(fetch, { consent: { ask: "none" } }),
		);
		expect(snapshot?.response).toBeUndefined();
		expect(snapshot?.distinctId).toBeUndefined();
	});
});

describe("requestSnapshot", () => {
	it("has the snapshot once, the first time it is asked, and not before", async () => {
		const { fetch, asked } = deployment();
		const context = requestSnapshot(returning(), options(fetch));
		expect(asked).toEqual([]);
		const [first, second] = await Promise.all([context.snapshot(), context.snapshot()]);
		expect(first).toBe(second);
		expect(asked.filter((path) => path === "/posthog/flags/")).toHaveLength(1);
	});
});

describe("pageSnapshot", () => {
	it("is the snapshot `handle` gives its handler, where it gives one, else had here", async () => {
		const { fetch, asked } = deployment();
		const page = { snapshot: async () => ({ distinctId: "from-the-head" }) };
		expect(await pageSnapshot(page, returning(), options(fetch)).snapshot()).toEqual({
			distinctId: "from-the-head",
		});
		expect(asked).toEqual([]);
		expect(await pageSnapshot(undefined, returning(), options(fetch)).snapshot()).toMatchObject({
			distinctId: "visitor-7",
		});
	});

	it("is the view `handle` gives, read without its snapshot; else the view of the snapshot had here", async () => {
		const { fetch } = deployment();
		const read: string[] = [];
		const page = {
			snapshot: async () => {
				read.push("snapshot");
				return { distinctId: "from-the-head" };
			},
			view: async () => {
				read.push("view");
				return { experiments: { "hero-test": { variant: "bold", value: "bold" } } };
			},
		};
		expect(await pageSnapshot(page, returning(), options(fetch)).view()).toEqual({
			experiments: { "hero-test": { variant: "bold", value: "bold" } },
		});
		expect(read).toEqual(["view"]);
		// Had here: the experiments that split the visitor, and no one.
		const had = await pageSnapshot(undefined, returning(), options(fetch)).view();
		expect(had).toEqual({ experiments: { "hero-test": { variant: "bold", value: "bold" } } });
		expect(JSON.stringify(had)).not.toContain("visitor-7");
	});
});
