/**
 * What the page shows of a program driving the browser (`bot-signals.ts`),
 * sent as `$bot_signals` only where it shows any, for the deployment's bot
 * filter to weigh (API.md §4.9); and the default filter's user agents.
 */

import { analytics as createAnalytics } from "../src/analytics.ts";
import { isLikelyBot } from "../src/bot-filter.ts";
import { botSignals } from "../src/bot-signals.ts";
import { createFetch, type SentRequest } from "./helpers.ts";
import { type CorePostHogOptions, createPostHog } from "./support/core.ts";

const CHROME =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

const create = (options: CorePostHogOptions) =>
	createPostHog({
		...options,
		extensions: [createAnalytics({ flushAt: 1, flushInterval: 0 }), ...(options.extensions ?? [])],
	});

const sentProperties = (requests: SentRequest[]): Record<string, unknown> | undefined =>
	(
		(
			requests[0]?.body?.batch as Array<{ properties?: Record<string, unknown> }> | undefined
		)?.[0] ?? (requests[0]?.body as { properties?: Record<string, unknown> } | undefined)
	)?.properties;

describe("the page's signs of a program driving it", () => {
	it("are none for a person's browser", () => {
		expect(
			botSignals(
				{
					userAgent: CHROME,
					webdriver: false,
					languages: ["en-US", "en"],
					userAgentData: { brands: [{ brand: "Google Chrome" }, { brand: "Chromium" }] },
				},
				{ document: { title: "A page" } },
			),
		).toEqual([]);
		expect(botSignals(undefined, undefined)).toEqual([]);
	});

	it("name each it shows", () => {
		expect(
			botSignals(
				{
					userAgent: CHROME,
					webdriver: true,
					languages: [],
					userAgentData: { brands: [{ brand: "HeadlessChrome" }] },
				},
				{ __playwright__binding__: () => {} },
			),
		).toEqual(["webdriver", "automation", "headless", "no_languages"]);
		expect(botSignals({ userAgent: CHROME }, { callPhantom: () => {} })).toEqual(["automation"]);
		expect(botSignals({ userAgent: CHROME }, { Cypress: {} })).toEqual(["automation"]);
		expect(
			botSignals({ userAgent: CHROME }, { document: { $cdc_asdjflasutopfhvcZLmcfl_: {} } }),
		).toEqual(["automation"]);
	});

	it("say nothing where reading them throws", () => {
		const hostile = {
			get webdriver(): boolean {
				throw new Error("denied");
			},
			get languages(): string[] {
				throw new Error("denied");
			},
		};
		const scope = new Proxy(
			{},
			{
				get() {
					throw new Error("denied");
				},
			},
		);
		expect(botSignals(hostile, scope)).toEqual([]);
	});

	it("go with each event where the site keeps bots, and never otherwise", async () => {
		const requests: SentRequest[] = [];
		const posthog = await create({
			projectToken: "ph_test",
			storage: false,
			disableBotDetection: true,
			navigator: { userAgent: CHROME, webdriver: true },
			fetch: createFetch(requests),
		});
		await posthog.capture("driven");
		expect(sentProperties(requests)?.$bot_signals).toEqual(["webdriver"]);

		const people: SentRequest[] = [];
		const person = await create({
			projectToken: "ph_test",
			storage: false,
			navigator: { userAgent: CHROME, languages: ["en-US"] },
			fetch: createFetch(people),
		});
		await person.capture("visited");
		expect(people).toHaveLength(1);
		expect(sentProperties(people)).not.toHaveProperty("$bot_signals");
	});
});

describe("the default user-agent filter", () => {
	it("keeps the Pinterest app's own browser, a person, and leaves out Pinterest's crawler", () => {
		const app =
			"Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15D100 [Pinterest/iOS]";
		expect(isLikelyBot({ userAgent: app }, [])).toBe(false);
		expect(
			isLikelyBot(
				{
					userAgent:
						"Mozilla/5.0 (compatible; Pinterestbot/1.0; +http://www.pinterest.com/bot.html)",
				},
				[],
			),
		).toBe(true);
	});
});
