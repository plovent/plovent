// @vitest-environment jsdom
/*
 * The first `/flags` request of a visitor the client has not placed yet
 * (API.md §5.46): where Plovent handles consent and the deployment has
 * still to say whether this visitor must be asked, and how they are counted
 * before they answer, the request waits for that word, a few seconds at
 * most. So it is made once, as who the visitor then is: a cookieless one
 * with what their visit kept (`visit`), what their links carry (`links`)
 * and their count cookie's id; or the visitor the device keeps, where no
 * one need be asked, never the cookieless sentinel first and themselves
 * after.
 */

import { analytics as createAnalytics } from "../src/analytics.ts";
import { readCountCookie } from "../src/cookie/count.ts";
import { parseVisitCookie, visitCookieName } from "../src/cookie/visit.ts";
import { createPostHog } from "../src/core.ts";
import { FeatureFlagsExtension, flags } from "../src/flags/index.ts";
import type { BrowserFetch, CorePostHogOptions, PostHog } from "../src/types.ts";

const HOST = "https://ingest.example.com";
const TOKEN = "ph_first";
const SENTINEL = "$posthog_cookieless";

interface Seen {
	/** Every request, in order: `config`, `flags`, or `events`. */
	order: string[];
	flags: Record<string, unknown>[];
	events: Record<string, unknown>[];
}

const record = (variant: string) => ({
	key: "exp",
	value: variant,
	reason: { code: "experiment_split", condition_index: 0, description: "split" },
	metadata: {
		id: 1,
		version: 1,
		config_version: 2,
		description: null,
		payload: null,
		has_experiment: true,
		variant_key: variant,
	},
});

/**
 * A deployment whose remote config says `consent` after a round trip, which
 * holds the cookieless sentinel in an experiment's control and splits the
 * visitor a device keeps into `test`, keeps a visit's variants, and carries
 * a router's route.
 */
const deployment =
	(seen: Seen, consent: Record<string, unknown>): BrowserFetch =>
	async (input, init = {}) => {
		const url = new URL(String(input));
		const text = typeof init.body === "string" ? init.body : "";
		if (url.pathname.startsWith("/array/")) {
			seen.order.push("config");
			await new Promise((resolve) => setTimeout(resolve, 20));
			return Response.json({ supportedCompression: [], consent });
		}
		if (url.pathname.startsWith("/flags")) {
			const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
			seen.order.push("flags");
			seen.flags.push(body);
			const visit = body.visit as Record<string, string> | undefined;
			const links = body.links as Record<string, string> | undefined;
			return Response.json({
				flags: { exp: record(body.distinct_id === SENTINEL ? "control" : "test") },
				errorsWhileComputingFlags: false,
				...(visit ? { visit: { "7": visit["7"] ?? "test" } } : {}),
				...(links ? { links: { "40": links["40"] ?? "brand.brand_hero" } } : {}),
			});
		}
		if (text) {
			seen.order.push("events");
			const parsed = JSON.parse(text) as { batch?: Record<string, unknown>[] };
			for (const event of parsed.batch ?? []) seen.events.push(event);
		}
		return Response.json({});
	};

const clients: PostHog[] = [];

async function setup(
	consent: "required" | "auto",
	said: Record<string, unknown>,
	more: Partial<CorePostHogOptions> = {},
) {
	const seen: Seen = { order: [], flags: [], events: [] };
	const posthog = await createPostHog({
		projectToken: TOKEN,
		apiHost: HOST,
		navigator: { userAgent: "Mozilla/5.0 Chrome/141.0.0.0" },
		fetch: deployment(seen, said),
		extensions: [createAnalytics({ flushAt: 1, flushInterval: 0 }), flags()],
		capturePageview: false,
		consent,
		...more,
	});
	clients.push(posthog);
	return { posthog, seen };
}

const settle = async () => {
	for (let i = 0; i < 12; i++) await new Promise((resolve) => setTimeout(resolve, 10));
};

const visitOf = () =>
	parseVisitCookie(
		decodeURIComponent(
			document.cookie
				.split("; ")
				.find((one) => one.startsWith(`${visitCookieName(TOKEN)}=`))
				?.slice(visitCookieName(TOKEN).length + 1) ?? "",
		) || undefined,
	);

const clearDevice = (): void => {
	for (const cookie of document.cookie.split(";")) {
		const name = cookie.split("=")[0]?.trim();
		if (name) document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
	}
	localStorage.clear();
	sessionStorage.clear();
	history.replaceState(null, "", "/");
};

describe("the first /flags request", () => {
	beforeEach(clearDevice);
	afterEach(async () => {
		await Promise.all(clients.splice(0).map((client) => client.shutdown(0)));
		clearDevice();
	});

	it('carries the visit, the links and the count id of a visitor "auto" finds must be asked, and is the only one', async () => {
		// As an earlier page of the visit left them: a variant kept, a route in the address.
		document.cookie = `${visitCookieName(TOKEN)}=${encodeURIComponent("7=control")}; Path=/`;
		history.replaceState(null, "", "/pricing?plv_rt=40%3Dspring.~h");
		const { posthog, seen } = await setup("auto", {
			required: true,
			country: "GB",
			visit: true,
			count: "cookie",
		});
		await settle();
		expect(seen.order.filter((one) => one !== "events")).toEqual(["config", "flags"]);
		const [first] = seen.flags;
		expect(first).toMatchObject({
			distinct_id: SENTINEL,
			visit: { "7": "control" },
			links: { "40": "spring.~h" },
		});
		expect(first?.count_id).toBe(readCountCookie(document.cookie, TOKEN));
		expect(first?.count_id).toMatch(/^[A-Za-z0-9_-]{22}$/u);
		// What the visit kept stays kept, and its route goes on in the site's links.
		expect(visitOf()).toEqual({ "7": "control" });
		expect(posthog.getConsent()).toMatchObject({ mode: "cookieless", required: true });
		expect(posthog.getExtension(FeatureFlagsExtension)?.getFeatureFlagValue("exp")).toBe("control");
	});

	it("draws and keeps a visit's variant on a first page that the site's server did not decide", async () => {
		for (const consent of ["auto", "required"] as const) {
			const { seen } = await setup(consent, { required: true, country: "GB", visit: true });
			await settle();
			expect(seen.flags, consent).toHaveLength(1);
			expect(seen.flags[0]?.visit, consent).toEqual({});
			expect(seen.flags[0]?.links, consent).toEqual({});
			expect(visitOf(), consent).toEqual({ "7": "test" });
			await Promise.all(clients.splice(0).map((client) => client.shutdown(0)));
			clearDevice();
		}
	});

	it('is asked once, for the visitor the device keeps, where "auto" finds no one need be asked: never the sentinel first', async () => {
		const { posthog, seen } = await setup("auto", { required: false, country: "US" });
		const extension = posthog.getExtension(FeatureFlagsExtension);
		const shown: unknown[] = [];
		extension?.onFeatureFlags(() => {
			shown.push(extension.getFeatureFlagValue("exp"));
		});
		await settle();
		expect(seen.order.filter((one) => one !== "events")).toEqual(["config", "flags"]);
		const [only] = seen.flags;
		expect(only?.distinct_id).not.toBe(SENTINEL);
		expect(only?.distinct_id).toBe(posthog.distinctId);
		expect(only).not.toHaveProperty("visit");
		expect(only).not.toHaveProperty("links");
		expect(only).not.toHaveProperty("count_id");
		// A reader never saw the control a cookieless visitor is held in, then the visitor's own.
		expect(shown.length).toBeGreaterThan(0);
		expect(new Set(shown)).toEqual(new Set(["test"]));
		const called = seen.events.filter((event) => event.event === "$feature_flag_called");
		expect(called).toHaveLength(1);
		expect(called[0]).toMatchObject({
			distinct_id: posthog.distinctId,
			properties: { $feature_flag_response: "test" },
		});
	});

	it("is never made for a visitor whose browser's privacy signal the project takes as a no", async () => {
		const { posthog, seen } = await setup(
			"auto",
			{ required: true, country: "DE", rule: { signal: "refuse" } },
			{ navigator: { userAgent: "Mozilla/5.0 Chrome/141.0.0.0", globalPrivacyControl: true } },
		);
		await settle();
		expect(posthog.getConsent().mode).toBe("off");
		expect(seen.flags).toEqual([]);
		expect(seen.events).toEqual([]);
	});

	it("waits again where an answer given before the word is taken back, and is made once the word comes", async () => {
		const { posthog, seen } = await setup("auto", { required: true, country: "GB", visit: true });
		posthog.optOut();
		posthog.resetConsent();
		expect(posthog.getConsent().mode).toBe("waiting");
		posthog.capture("asked again");
		expect(seen.flags).toEqual([]);
		await settle();
		expect(posthog.getConsent().mode).toBe("cookieless");
		expect(seen.flags.at(-1)).toMatchObject({ distinct_id: SENTINEL, visit: {}, links: {} });
		expect(seen.events.map((event) => event.event)).toEqual(["asked again"]);
	});

	it("goes at once where nothing is waited for: an answer given, or a site that keeps nothing at all", async () => {
		document.cookie = `__ph_opt_in_out_${TOKEN}=1; Path=/`;
		const answered = await setup("auto", { required: true, country: "GB", count: "cookie" });
		await new Promise((resolve) => setTimeout(resolve, 10));
		// Before remote config's round trip is over, where it is asked for at all.
		expect(answered.seen.flags).toHaveLength(1);
		expect(answered.seen.flags[0]?.distinct_id).toBe(answered.posthog.distinctId);
		await Promise.all(clients.splice(0).map((client) => client.shutdown(0)));
		clearDevice();

		const always = await setup(
			"required",
			{ required: true, country: "GB", count: "cookie" },
			{ cookielessMode: "always" },
		);
		always.posthog.capture("viewed");
		await new Promise((resolve) => setTimeout(resolve, 10));
		// Before remote config's round trip is over.
		expect(always.seen.flags).toHaveLength(1);
		expect(always.seen.events.map((event) => event.event)).toContain("viewed");
	});
});
