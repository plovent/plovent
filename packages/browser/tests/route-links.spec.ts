// @vitest-environment jsdom
/*
 * A router's routes carried in the site's own links (API.md §5.62, a
 * router's `cookieless: "links"`): the client sends what the page address's
 * `plv_rt` carries with each `/flags` request while the visitor has not
 * answered, adds what the deployment answers to the site's own links as they
 * are followed, never another origin's, sends it once more with the request
 * that carries the visit at a yes, and forgets it at a no, the address's own
 * parameter removed. After a client-side navigation the page's own address
 * carries them too, so a reload does. Nothing is kept on the device. A
 * visitor kept on the device sends none.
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
		// What follows links (links-follow.ts) is loaded on demand: the first answer waits for it.
		await vi.waitFor(() =>
			expect(carriedOf(follow("/pricing?plan=pro"))).toEqual({ "40": "brand.brand_hero" }),
		);
		expect(new URL(follow("/pricing?plan=pro")).searchParams.get("plan")).toBe("pro");
		expect(carriedOf(follow("https://elsewhere.example/page"))).toBeNull();
		// A link within the page is left as it is.
		expect(follow("#top")).toBe(new URL("#top", location.href).href);
		// Nothing kept on the device.
		expect(document.cookie).not.toContain("plv_rt");
		expect(JSON.stringify(localStorage)).not.toContain("brand_hero");
		await posthog.getExtension(FeatureFlagsExtension)?.reloadFeatureFlags();
		expect(bodies.at(-1)?.links).toEqual({ "40": "brand.brand_hero" });
	});

	it("are in a link only while it is followed: as the page wrote it once the click is done", async () => {
		await setup("required");
		await settle();
		const anchor = document.createElement("a");
		anchor.setAttribute("href", "/pricing?plan=pro");
		document.body.append(anchor);
		const read: string[] = [];
		anchor.addEventListener("click", (event) => {
			event.preventDefault();
			read.push(anchor.href);
		});
		anchor.click();
		// What the page's own handlers, and the browser, read as the click is dispatched.
		expect(carriedOf(read[0] ?? "")).toEqual({ "40": "brand.brand_hero" });
		await settle();
		expect(anchor.getAttribute("href")).toBe("/pricing?plan=pro");
		// Followed again, it carries them again.
		anchor.click();
		expect(carriedOf(read[1] ?? "")).toEqual({ "40": "brand.brand_hero" });
		// A link the page wrote again during the click is the page's.
		anchor.addEventListener("click", () => anchor.setAttribute("href", "/elsewhere"), {
			once: true,
		});
		anchor.click();
		await settle();
		expect(anchor.getAttribute("href")).toBe("/elsewhere");
		anchor.remove();
	});

	it("are carried by an SVG link too, whose `href` is no string, with nothing thrown", async () => {
		await setup("required");
		await settle();
		const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
		const anchor = document.createElementNS("http://www.w3.org/2000/svg", "a");
		const shape = document.createElementNS("http://www.w3.org/2000/svg", "circle");
		anchor.setAttribute("href", "/pricing?plan=pro");
		// As a browser has it: an `SVGAnimatedString`, which cannot be assigned to.
		Object.defineProperty(anchor, "href", {
			configurable: true,
			get: () => ({ baseVal: anchor.getAttribute("href"), animVal: anchor.getAttribute("href") }),
		});
		anchor.append(shape);
		svg.append(anchor);
		document.body.append(svg);
		const read: string[] = [];
		anchor.addEventListener("click", (event) => {
			event.preventDefault();
			read.push(anchor.getAttribute("href") ?? "");
		});
		const errors: unknown[] = [];
		const onError = (event: ErrorEvent): void => {
			errors.push(event.error);
			event.preventDefault();
		};
		window.addEventListener("error", onError);
		shape.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
		window.removeEventListener("error", onError);
		expect(errors).toEqual([]);
		expect(carriedOf(new URL(read[0] ?? "", location.href).href)).toEqual({
			"40": "brand.brand_hero",
		});
		expect(new URL(read[0] ?? "", location.href).searchParams.get("plan")).toBe("pro");
		await settle();
		expect(anchor.getAttribute("href")).toBe("/pricing?plan=pro");
		svg.remove();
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

	it("stay in the page's own address after a client-side navigation, its state and the rest kept", async () => {
		const { bodies } = await setup("required");
		await settle();
		// The landing page's own address carries what was drawn for it.
		expect(carriedOf(location.href)).toEqual({ "40": "brand.brand_hero" });
		// A router that handles the click itself, pushing its own address, not the link's; its own
		// wrapper of replaceState never called by the address kept, which the router never hears.
		const routerHeard = vi.fn();
		const replace = history.replaceState;
		history.replaceState = function (this: History, ...args: Parameters<History["replaceState"]>) {
			routerHeard(args[2]);
			replace.apply(this, args);
		};
		try {
			history.pushState({ key: "r1", idx: 1 }, "", "/pricing?plan=pro&utm_source=a%20b#faq");
			await settle();
			expect(location.pathname).toBe("/pricing");
			expect(location.search).toBe("?plan=pro&utm_source=a%20b&plv_rt=40%3Dbrand.brand_hero");
			expect(location.hash).toBe("#faq");
			expect(history.state).toEqual({ key: "r1", idx: 1 });
			// A router's replace dropping it gets it back; nothing written where it is there already.
			history.replaceState({ key: "r2", idx: 1 }, "", "/pricing?plan=team");
			await settle();
			expect(location.search).toBe("?plan=team&plv_rt=40%3Dbrand.brand_hero");
			expect(history.state).toEqual({ key: "r2", idx: 1 });
			expect(routerHeard.mock.calls.map(([url]) => String(url))).toEqual(["/pricing?plan=team"]);
		} finally {
			history.replaceState = replace;
		}
		// Nothing kept on the device.
		expect(document.cookie).not.toContain("plv_rt");
		expect(JSON.stringify(localStorage) + JSON.stringify(sessionStorage)).not.toContain(
			"brand_hero",
		);
		expect(bodies.length).toBeGreaterThan(0);
	});

	it("carry on after a reload of an address a client-side navigation reached", async () => {
		history.replaceState(null, "", "/landing?plv_rt=40%3Dspring.~h");
		const first = await setup("required");
		await settle();
		// The address it was opened at, which carries them, as it was.
		expect(location.search).toBe("?plv_rt=40%3Dspring.~h");
		history.pushState(null, "", "/checkout");
		await settle();
		expect(carriedOf(location.href)).toEqual({ "40": "spring.~h" });
		// The page reloaded: a new client, reading the address it was opened at.
		await clients.splice(0).at(0)?.shutdown(0);
		expect(first.bodies[0]?.links).toEqual({ "40": "spring.~h" });
		const { bodies } = await setup("required");
		await settle();
		expect(bodies[0]?.links).toEqual({ "40": "spring.~h" });
	});

	it("are never written into the address after a no", async () => {
		const { posthog } = await setup("required");
		await settle();
		history.pushState(null, "", "/pricing");
		await settle();
		expect(carriedOf(location.href)).toEqual({ "40": "brand.brand_hero" });
		posthog.optOut();
		history.pushState(null, "", "/checkout?plan=pro");
		await settle();
		expect(location.search).toBe("?plan=pro");
		history.back();
		await settle();
		expect(location.pathname).toBe("/pricing");
		expect(location.search).toBe("");
	});

	it("follow the Navigation API's entry changes where the browser has it, wrapping nothing", async () => {
		const navigation = new EventTarget();
		Object.assign(globalThis, { navigation });
		try {
			await setup("required");
			await settle();
			expect(history.pushState).toBe(History.prototype.pushState);
			expect(history.replaceState).toBe(History.prototype.replaceState);
			history.pushState({ idx: 2 }, "", "/pricing");
			navigation.dispatchEvent(new Event("currententrychange"));
			await settle();
			expect(location.search).toBe("?plv_rt=40%3Dbrand.brand_hero");
			expect(history.state).toEqual({ idx: 2 });
		} finally {
			delete (globalThis as { navigation?: unknown }).navigation;
		}
	});
});
