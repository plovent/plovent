/**
 * A slot's images through `handle`, in workerd (API.md §5.52): an uploaded image
 * served from the site at `/_p/a/<id>`, had from the deployment once and
 * kept a year, refused where its bytes are not its name; and a slot defined
 * with `lcp` given a preload of its variant's image in the head, by
 * `HTMLRewriter`, for the visitor shown it alone.
 */

import { identityCookieName, serializeIdentityCookie } from "@plovent/browser/cookie";
import { localFeed, type StoredFlag } from "@plovent/flags";
import { describe, expect, it } from "vitest";
import { handle, type SlotManifest, settle } from "../src/index.ts";

const TOKEN = "phc_images_test";

const hex = async (bytes: Uint8Array) =>
	[...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");

/** Bytes of their own for each test, so no test is served another's kept image. */
const imageOf = async (seed: string) => {
	const bytes = new TextEncoder().encode(`RIFF....WEBPVP8 ${seed}`);
	return { bytes, id: `${await hex(bytes)}.webp` };
};

const notCalled = () => {
	throw new Error("the handler is not asked for an image");
};

describe("a slot's image, from the site", () => {
	it("is had from the deployment with the project's token once, then kept a year by the location", async () => {
		const { bytes, id } = await imageOf("kept");
		const asked: string[] = [];
		const options = {
			projectToken: TOKEN,
			host: "https://images.plovent.example.com",
			servedPages: false,
			fetch: async (input: RequestInfo | URL) => {
				const url = new URL(input instanceof Request ? input.url : input.toString());
				asked.push(`${url.pathname}${url.search}`);
				return new Response(bytes, { headers: { "content-type": "image/webp" } });
			},
		};
		const first = await handle(
			new Request(`https://site.example.com/_p/a/${id}`),
			notCalled,
			options,
		);
		expect(first.status).toBe(200);
		expect(new Uint8Array(await first.arrayBuffer())).toEqual(bytes);
		expect(first.headers.get("content-type")).toBe("image/webp");
		expect(first.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
		expect(first.headers.get("x-content-type-options")).toBe("nosniff");
		expect(asked).toEqual([`/v0/slots/assets/${id}?token=${TOKEN}`]);
		await settle();
		const second = await handle(
			new Request(`https://site.example.com/_p/a/${id}`),
			notCalled,
			options,
		);
		expect(new Uint8Array(await second.arrayBuffer())).toEqual(bytes);
		expect(asked).toHaveLength(1);
		const head = await handle(
			new Request(`https://site.example.com/_p/a/${id}`, { method: "HEAD" }),
			notCalled,
			options,
		);
		expect(head.status).toBe(200);
		expect(await head.text()).toBe("");
	});

	it("is refused where the deployment's bytes are not its name, never kept; and a name that is none, or a write, is no image", async () => {
		const { id } = await imageOf("forged");
		let asked = 0;
		const options = {
			projectToken: TOKEN,
			host: "https://images.plovent.example.com",
			servedPages: false,
			fetch: async () => {
				asked++;
				return new Response("other bytes", { headers: { "content-type": "image/webp" } });
			},
		};
		const forged = await handle(
			new Request(`https://site.example.com/_p/a/${id}`),
			notCalled,
			options,
		);
		expect(forged.status).toBe(502);
		expect(forged.headers.get("cache-control")).toBe("no-store");
		await settle();
		expect(
			(await handle(new Request(`https://site.example.com/_p/a/${id}`), notCalled, options)).status,
		).toBe(502);
		expect(asked).toBe(2);
		const none = await handle(
			new Request("https://site.example.com/_p/a/hero.svg"),
			notCalled,
			options,
		);
		expect(none.status).toBe(404);
		const posted = await handle(
			new Request(`https://site.example.com/_p/a/${id}`, { method: "POST", body: "x" }),
			notCalled,
			options,
		);
		expect(posted.status).toBe(405);
		expect(asked).toBe(2);
		// Not found at the deployment: not found here.
		const gone = await handle(
			new Request(`https://site.example.com/_p/a/${(await imageOf("gone")).id}`),
			notCalled,
			{
				...options,
				fetch: async () => new Response("{}", { status: 404 }),
			},
		);
		expect(gone.status).toBe(404);
	});
});

const ID = `${"a".repeat(64)}.webp`;
const BOLD = {
	slot: "hero",
	v: 1,
	schema: "hash",
	props: { headline: "Ship faster", image: { id: ID, w: 1200, h: 630, alt: "A desk" } },
	assets: [{ id: ID, sha256: "a".repeat(64), w: 1200, h: 630 }],
};
const CONTROL = { slot: "hero" };

/** A slot experiment on every visitor, each shown `shown`. */
const slotExperiment = (shown: string): StoredFlag => ({
	id: 1,
	key: "hero-test",
	name: "",
	active: true,
	deleted: false,
	version: 1,
	evaluation_runtime: "all",
	evaluation_contexts: [],
	created_at: 0,
	updated_at: 0,
	created_by: "admin",
	filters: {
		version: 2,
		return_type: "object",
		default_value: null,
		rules: [
			{
				id: "00000000-0000-4000-8000-000000000001",
				rule_type: "experiment",
				targeting: { properties: [] },
				experiment_id: 101,
				// Its rule names its slot, as a slot experiment's own does: what makes it one, off a route.
				metadata: { slot: "hero" },
				paused: false,
				rollout_percentage: 100,
				on_rollout_miss: "return_default",
				assignment_algorithm: "sha1_60_v1",
				seed: "seed-1",
				variants: [
					{ key: "control", weight: shown === "control" ? 100 : 0, value: CONTROL as never },
					{ key: "bold", weight: shown === "bold" ? 100 : 0, value: BOLD as never },
				],
			},
		],
	},
});

const MANIFEST: SlotManifest = {
	format: 1,
	build: "build-1",
	slots: ["hero"],
	routes: { "/": ["hero"] },
	pages: {},
	html: [],
	lcp: { hero: { widths: [640, 1280] } },
};

async function site(name: string, shown: string, slots: SlotManifest) {
	const flags = [slotExperiment(shown)];
	const feed = localFeed(
		{
			flags,
			groupTypes: {},
			cookielessExperiments: { "101": { mode: "control" as const, control: "control" } },
		},
		{
			id: name,
			timezone: "UTC",
			weekStart: "sunday",
			consent: { required: false, unknown_country: false },
		},
	);
	const options = {
		projectToken: TOKEN,
		host: `https://${name}.plovent.example.com`,
		servedPages: false,
		consent: false as const,
		flagsToken: "phx_local",
		slots,
		fetch: async (input: RequestInfo | URL) => {
			const url = new URL(input instanceof Request ? input.url : input.toString());
			if (url.pathname === "/v0/flags/local") {
				return Response.json(feed, { headers: { etag: `W/"local-${name}"` } });
			}
			return Response.json({ hasFeatureFlags: true });
		},
	};
	await (await handle(at("/warm", "warming-up"), () => new Response("ok"), options)).text();
	await settle();
	return options;
}

const at = (path: string, visitor: string) =>
	new Request(`https://site.example.com${path}`, {
		headers: {
			accept: "text/html",
			cookie: `${identityCookieName(TOKEN)}=${encodeURIComponent(
				serializeIdentityCookie({ distinctId: visitor, isIdentified: false }),
			)}`,
		},
	});

const page = () =>
	new Response(
		"<!doctype html><html><head><title>Home</title></head><body><h1>Hi</h1></body></html>",
		{
			headers: { "content-type": "text/html; charset=utf-8", "cache-control": "private" },
		},
	);

describe("an lcp slot's preload", () => {
	it("writes the variant's image into the head, with the sizes its <img> asks for", async () => {
		const options = await site("lcp-variant", "bold", MANIFEST);
		const html = await (await handle(at("/", "ada"), page, options)).text();
		const link = `<link rel="preload" as="image" href="/_p/a/${ID}" imagesrcset="/cdn-cgi/image/width=640,fit=scale-down,format=auto/_p/a/${ID} 640w" imagesizes="100vw" fetchpriority="high">`;
		expect(html).toContain(link);
		// In the head, before anything the page put there.
		expect(html.indexOf(link)).toBeLessThan(html.indexOf("<title>"));
		await settle();
	});

	it("writes none for the control's visitor, a route without the slot, or a slot not defined with lcp", async () => {
		const control = await site("lcp-control", "control", MANIFEST);
		expect(await (await handle(at("/", "ada"), page, control)).text()).not.toContain("preload");
		const elsewhere = await site("lcp-route", "bold", {
			...MANIFEST,
			routes: { "/other": ["hero"] },
		});
		expect(await (await handle(at("/", "ada"), page, elsewhere)).text()).not.toContain("preload");
		const plain = await site("lcp-none", "bold", { ...MANIFEST, lcp: undefined });
		expect(await (await handle(at("/", "ada"), page, plain)).text()).not.toContain("preload");
		await settle();
	});
});
