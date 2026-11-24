// @vitest-environment jsdom
/*
 * A router's routes carried in the site's own links (API.md §5.62, a
 * router's `cookieless: "links"`): the client sends what the page address's
 * `plv_rt` carries with each `/flags` request while the visitor has not
 * answered, adds what the deployment answers to the site's own links as they
 * are followed, never another origin's, sends it once more with the request
 * that carries the visit at a yes, and forgets it at a no, the address's own
 * parameter removed. Nothing is kept on the device. A visitor kept on the
 * device sends none.
 */

import { analytics as createAnalytics } from "../src/analytics.ts";
import { createPostHog } from "../src/core.ts";
import { FeatureFlagsExtension, flags } from "../src/flags/index.ts";
import type { BrowserFetch, PostHog } from "../src/types.ts";

const HOST = "https://ingest.example.com";
const TOKEN = "ph_links";
const SEALED = "c2.sealed-links";

/** A deployment that routes router 40 by `brand` to `brand_hero`, and carries what it is sent. */
const deployment =
	(bodies: Record<string, unknown>[]): BrowserFetch =>
	async (input, init = {}) => {
		const url = new URL(String(input));
		const body =
			typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
		if (url.pathname.startsWith("/array/")) return Response.json({ supportedCompression: [] });
		if (url.pathname.startsWith("/flags")) {
			bodies.push(body);
			const links = body.links as Record<string, string> | undefined;
			return Response.json({
				flags: {},
				errorsWhileComputingFlags: false,
				...(links && body.cookieless_carry === undefined
					? { links: { "40": links["40"] ?? "brand.brand_hero" } }
					: {}),
				...(body.cookieless_carry === true ? { cookielessCarry: SEALED } : {}),
			});
		}
		return Response.json({});
	};

const clients: PostHog[] = [];

async function setup(consent: "required" | "none") {
	const bodies: Record<string, unknown>[] = [];
	const posthog = await createPostHog({
		projectToken: TOKEN,
		apiHost: HOST,
		navigator: { userAgent: "Mozilla/5.0 Chrome/141.0.0.0" },
		fetch: deployment(bodies),
		extensions: [createAnalytics({ flushAt: 1, flushInterval: 0 }), flags()],
		capturePageview: false,
		consent,
	});
	clients.push(posthog);
	return { posthog, bodies };
}

const settle = async () => {
	for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 10));
};

/** A link on the page, clicked: its address as the click left it. */
function follow(href: string): string {
	const anchor = document.createElement("a");
	anchor.href = href;
	document.body.append(anchor);
	anchor.addEventListener("click", (event) => event.preventDefault());
	anchor.click();
	const followed = anchor.href;
	anchor.remove();
	return followed;
}

const carriedOf = (href: string) => {
	const value = new URL(href).searchParams.get("plv_rt");
	return value === null ? null : Object.fromEntries(new URLSearchParams(value));
};

const clearDevice = (): void => {
	for (const cookie of document.cookie.split(";")) {
		const name = cookie.split("=")[0]?.trim();
		if (name) document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
	}
	localStorage.clear();
	sessionStorage.clear();
	history.replaceState(null, "", "/");
};

describe("a router's routes, carried in the site's own links", () => {
	beforeEach(clearDevice);
	afterEach(async () => {
		await Promise.all(clients.splice(0).map((client) => client.shutdown(0)));
		clearDevice();
	});

	it("are asked for by a cookieless visitor and carried on the site's own links, never another's", async () => {
		const { posthog, bodies } = await setup("required");
		await settle();
		expect(bodies.at(-1)?.links).toEqual({});
		expect(carriedOf(follow("/pricing?plan=pro"))).toEqual({ "40": "brand.brand_hero" });
		expect(new URL(follow("/pricing?plan=pro")).searchParams.get("plan")).toBe("pro");
		expect(carriedOf(follow("https://elsewhere.example/page"))).toBeNull();
		expect(carriedOf(follow("#top"))).toBeNull();
		// Nothing kept on the device.
		expect(document.cookie).not.toContain("plv_rt");
		expect(JSON.stringify(localStorage)).not.toContain("brand_hero");
		await posthog.getExtension(FeatureFlagsExtension)?.reloadFeatureFlags();
		expect(bodies.at(-1)?.links).toEqual({ "40": "brand.brand_hero" });
	});

	it("are read from the address the page was opened at", async () => {
		history.replaceState(null, "", "/pricing?plv_rt=40%3Dspring.~h");
		const { bodies } = await setup("required");
		await settle();
		expect(bodies[0]?.links).toEqual({ "40": "spring.~h" });
		expect(carriedOf(follow("/checkout"))).toEqual({ "40": "spring.~h" });
	});

	it("are forgotten at a no, the address's own removed, and never sent after it", async () => {
		history.replaceState(null, "", "/pricing?plv_rt=40%3Dbrand.brand_hero&plan=pro");
		const { posthog, bodies } = await setup("required");
		await settle();
		const before = bodies.length;
		posthog.optOut();
		await settle();
		expect(location.search).toBe("?plan=pro");
		expect(carriedOf(follow("/checkout"))).toBeNull();
		await posthog.getExtension(FeatureFlagsExtension)?.reloadFeatureFlags();
		for (const body of bodies.slice(before)) expect(body).not.toHaveProperty("links");
	});

	it("go with the request that carries the visit at a yes, then are done with", async () => {
		const { posthog, bodies } = await setup("required");
		await settle();
		posthog.optIn({ captureEventName: false });
		await settle();
		const carrying = bodies.find((body) => body.cookieless_carry === true);
		expect(carrying?.links).toEqual({ "40": "brand.brand_hero" });
		expect(carriedOf(follow("/checkout"))).toBeNull();
		await posthog.getExtension(FeatureFlagsExtension)?.reloadFeatureFlags();
		expect(bodies.at(-1)).not.toHaveProperty("links");
	});

	it("are never asked for by a visitor kept on the device", async () => {
		const { bodies } = await setup("none");
		await settle();
		expect(bodies.length).toBeGreaterThan(0);
		for (const body of bodies) expect(body).not.toHaveProperty("links");
		expect(carriedOf(follow("/checkout"))).toBeNull();
	});
});
