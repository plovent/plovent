// @vitest-environment jsdom
/*
 * A router's routes carried in the site's own links (API.md §5.62), where
 * what keeps the page's links and address carrying them (flags/links-follow.ts,
 * a chunk loaded only once a visit carries routes) never loads: flags and
 * events go on as before, `/flags` still sent the routes and carrying what it
 * answered, and the page's links and address are left as they are.
 */

import { analytics as createAnalytics } from "../src/analytics.ts";
import { createPostHog } from "../src/core.ts";
import { FeatureFlagsExtension, flags } from "../src/flags/index.ts";
import type { BrowserFetch } from "../src/types.ts";
import { answer } from "./flags/helpers.ts";

vi.mock("../src/flags/links-follow.ts", () => {
	throw new Error("The chunk did not load");
});

it("leaves flags and events as they were where the links' chunk does not load", async () => {
	history.replaceState(null, "", "/landing?plv_rt=40%3Dspring.~h");
	const bodies: Record<string, unknown>[] = [];
	const events: unknown[] = [];
	const fetch: BrowserFetch = async (input, init = {}) => {
		const url = new URL(String(input));
		const body =
			typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
		if (url.pathname.startsWith("/flags")) {
			bodies.push(body);
			return Response.json({
				...answer({ beta: true }),
				links: { "40": "spring.~h", "41": "brand.brand_hero" },
			});
		}
		if (url.pathname.startsWith("/i/") || url.pathname.startsWith("/e")) events.push(body);
		return Response.json({});
	};
	const posthog = await createPostHog({
		projectToken: "ph_unloaded",
		apiHost: "https://ingest.example.com",
		navigator: { userAgent: "Mozilla/5.0 Chrome/141.0.0.0" },
		fetch,
		extensions: [createAnalytics({ flushAt: 1, flushInterval: 0 }), flags()],
		capturePageview: false,
		consent: "required",
	});
	try {
		for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 10));
		const extension = posthog.getExtension(FeatureFlagsExtension);
		expect(extension?.isFeatureEnabled("beta")).toBe(true);
		posthog.capture("signed_up");
		for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 10));
		expect(JSON.stringify(events)).toContain("signed_up");
		expect(bodies[0]?.links).toEqual({ "40": "spring.~h" });
		await extension?.reloadFeatureFlags();
		expect(bodies.at(-1)?.links).toEqual({ "40": "spring.~h", "41": "brand.brand_hero" });
		// Neither the page's links nor its address carry what was answered.
		history.pushState(null, "", "/checkout");
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(location.search).toBe("");
		const anchor = document.createElement("a");
		anchor.href = "/pricing";
		document.body.append(anchor);
		anchor.addEventListener("click", (event) => event.preventDefault());
		anchor.click();
		expect(new URL(anchor.href).search).toBe("");
	} finally {
		await posthog.shutdown(0);
		history.replaceState(null, "", "/");
	}
});
