// @vitest-environment jsdom
/*
 * Exposure forwarding (`@plovent/browser/exposures`): the site's hook, and
 * the recipes' tools, told each experiment's variant the visitor is shown,
 * as the flags report it, a server-rendered page's too; once a visitor and
 * variant; and, before a yes where consent is asked, held until the yes.
 */

import { analytics as createAnalytics } from "../../src/analytics.ts";
import { createPostHog } from "../../src/core.ts";
import {
	type Destination,
	type Exposure,
	exposureOf,
	ExposuresExtension,
	exposures,
	FORWARDED,
} from "../../src/exposures/index.ts";
import { FeatureFlagsExtension, flags, reportFlagCall } from "../../src/flags/index.ts";
import type { FlagRecord } from "../../src/flags/types.ts";
import type { BrowserFetch, PostHog, PostHogOptions } from "../../src/types.ts";

const HOST = "https://ingest.example.com";
const TOKEN = "ph_exposures";

const record = (
	key: string,
	value: string,
	variant: string | undefined,
	code = "experiment_split",
): FlagRecord => ({
	key,
	value,
	reason: { code, condition_index: 0 },
	metadata: {
		id: 1,
		version: 1,
		config_version: 2,
		has_experiment: variant !== undefined,
		...(variant === undefined ? {} : { experiment_id: 41, variant_key: variant }),
	},
});

const FLAGS = {
	checkout: record("checkout", "compact", "test"),
	hero: record("hero", "bold", "bold"),
	bot: record("bot", "standard", "control", "bot_control"),
	cookieless: record("cookieless", "standard", "control", "cookieless_control"),
	holdout: record("holdout", "standard", "control", "global_holdout"),
	cut: record("cut", "standard", "control", "arm_cut"),
	plain: record("plain", "on", undefined, "targeting_match"),
} satisfies Record<string, FlagRecord>;

const deployment: BrowserFetch = async (input) => {
	const url = new URL(String(input));
	if (url.pathname.startsWith("/flags"))
		return Response.json({ flags: FLAGS, errorsWhileComputingFlags: false });
	return Response.json({});
};

const clients: PostHog[] = [];

async function start(
	forwarding: Parameters<typeof exposures>[0],
	options: Partial<PostHogOptions> & { flags?: boolean } = {},
) {
	const { flags: withFlags = true, ...rest } = options;
	const posthog = await createPostHog({
		projectToken: TOKEN,
		apiHost: HOST,
		navigator: { userAgent: "Mozilla/5.0 Chrome/141.0.0.0" },
		fetch: deployment,
		capturePageview: false,
		...rest,
		extensions: [
			createAnalytics({ flushAt: 100, flushInterval: 0 }),
			...(withFlags
				? [
						flags({
							bootstrap: { response: { flags: FLAGS, errorsWhileComputingFlags: false } },
							featureFlagEvaluation: false,
						}),
					]
				: []),
			exposures(forwarding),
		],
	});
	clients.push(posthog);
	const read = (key: string) => posthog.getExtension(FeatureFlagsExtension)?.getFeatureFlag(key);
	return { posthog, read };
}

const settle = async () => {
	for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

const clearDevice = (): void => {
	for (const cookie of document.cookie.split(";")) {
		const name = cookie.split("=")[0]?.trim();
		if (name) document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
	}
	localStorage.clear();
	sessionStorage.clear();
};

beforeEach(clearDevice);
afterEach(async () => {
	vi.useRealTimers();
	await Promise.all(clients.splice(0).map((client) => client.shutdown(0)));
	clearDevice();
});

describe("an exposure", () => {
	it("is an experiment's split, as Plovent counts one; a control shown unsplit, a plain flag or another event is none", () => {
		const of = (properties: Record<string, unknown>, event = "$feature_flag_called") =>
			exposureOf(event, properties);
		expect(
			of({ ...reportFlagCall("checkout", FLAGS.checkout), $slot: "hero", $cookieless_mode: true }),
		).toEqual({
			experiment: "checkout",
			variant: "test",
			experimentId: 41,
			slot: "hero",
			cookieless: true,
		});
		for (const key of ["bot", "cookieless", "holdout", "cut", "plain"] as const) {
			expect(of(reportFlagCall(key, FLAGS[key])), key).toBeUndefined();
		}
		// A report naming no reason, from a record carrying none, is the variant's.
		expect(of({ $feature_flag: "checkout", $feature_flag_variant: "test" })).toMatchObject({
			variant: "test",
		});
		expect(of({ $feature_flag: "checkout", $feature_flag_variant: "" })).toBeUndefined();
		expect(of(reportFlagCall("checkout", FLAGS.checkout), "$pageview")).toBeUndefined();
	});
});

describe("the hook", () => {
	it("hears each experiment's variant once a visitor, as the flags report it", async () => {
		const heard = vi.fn();
		const { read } = await start({ onExposure: heard });
		for (const key of Object.keys(FLAGS)) {
			read(key);
			read(key);
		}
		expect(heard.mock.calls).toEqual([
			[
				"checkout",
				"test",
				{ experiment: "checkout", variant: "test", experimentId: 41, cookieless: false },
			],
			[
				"hero",
				"bold",
				{ experiment: "hero", variant: "bold", experimentId: 41, cookieless: false },
			],
		]);
	});

	it("hears a variant once a visitor however many days the flags report it again", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-11-18T10:00:00Z") });
		const heard = vi.fn();
		const first = await start({ onExposure: heard });
		first.read("checkout");
		expect(heard).toHaveBeenCalledTimes(1);
		const kept = JSON.stringify(localStorage);
		await first.posthog.shutdown(0);

		// The next day, the next page: the flags report it again, the hook hears nothing.
		vi.setSystemTime(new Date("2026-11-19T10:00:00Z"));
		const next = await start({ onExposure: heard });
		const reported = vi.fn();
		next.posthog.onEvent(({ event }) => reported(event));
		next.read("checkout");
		expect(reported).toHaveBeenCalledWith("$feature_flag_called");
		expect(heard).toHaveBeenCalledTimes(1);
		expect(kept).toContain(FORWARDED);
	});

	it("hears a server-rendered page's variant, through the flags' reportShown or captured without them", async () => {
		const withFlags = vi.fn();
		const one = await start({ onExposure: withFlags });
		// What `@plovent/vite`'s `exposeVariant` and Astro's `<Exposure>` do with the page's record.
		one.posthog.getExtension(FeatureFlagsExtension)?.reportShown("checkout", FLAGS.checkout, {
			$feature_flag_feed_version: "local-abc",
			$slot: "hero-slot",
		});
		// Read again in the browser: one exposure.
		one.read("checkout");
		expect(withFlags.mock.calls).toEqual([
			[
				"checkout",
				"test",
				{
					experiment: "checkout",
					variant: "test",
					experimentId: 41,
					slot: "hero-slot",
					cookieless: false,
				},
			],
		]);
		await one.posthog.shutdown(0);
		clearDevice();

		const withoutFlags = vi.fn();
		const two = await start({ onExposure: withoutFlags }, { flags: false });
		// `exposeVariant`'s capture where the client has no flags.
		two.posthog.capture("$feature_flag_called", reportFlagCall("hero", FLAGS.hero));
		two.posthog.capture("$feature_flag_called", reportFlagCall("hero", FLAGS.hero));
		expect(withoutFlags.mock.calls.map((call) => call.slice(0, 2))).toEqual([["hero", "bold"]]);
	});

	it("is heard once per destination, and one that throws keeps none of the others from hearing", async () => {
		const later = vi.fn();
		const { read, posthog } = await start({
			destinations: [
				{
					name: "broken",
					onExposure: () => {
						throw new Error("tool not loaded");
					},
				},
				{ name: "later", onExposure: later },
			],
		});
		read("checkout");
		read("hero");
		expect(later.mock.calls.map((call) => call.slice(0, 2))).toEqual([
			["checkout", "test"],
			["hero", "bold"],
		]);
		expect(posthog.getExtension(ExposuresExtension)?.held).toBe(0);
	});

	it("hears again for another person, or after a reset, never for an anonymous visitor identified", async () => {
		const heard = vi.fn();
		const { posthog, read } = await start({ onExposure: heard });
		read("checkout");
		await posthog.identify("person-1");
		await settle();
		read("checkout");
		expect(heard).toHaveBeenCalledTimes(1);

		await posthog.identify("person-2");
		await settle();
		read("checkout");
		expect(heard).toHaveBeenCalledTimes(2);

		// Reset, the flags kept are gone with the visitor: the page's server-rendered variant is reported.
		posthog.reset();
		await settle();
		posthog.getExtension(FeatureFlagsExtension)?.reportShown("checkout", FLAGS.checkout);
		expect(heard).toHaveBeenCalledTimes(3);
	});
});

describe("before a yes where consent is asked", () => {
	it("holds the exposure in memory, hands it over at the yes, once, and keeps nothing before", async () => {
		const granted = vi.fn();
		const any = vi.fn();
		const { posthog, read } = await start(
			{
				onExposure: granted,
				destinations: [{ name: "consent-mode", consent: "any", onExposure: any }],
			},
			{ consent: "required" },
		);
		read("checkout");
		expect(granted).not.toHaveBeenCalled();
		expect(any.mock.calls).toEqual([
			[
				"checkout",
				"test",
				{ experiment: "checkout", variant: "test", experimentId: 41, cookieless: true },
			],
		]);
		expect(posthog.getExtension(ExposuresExtension)?.held).toBe(1);
		expect(JSON.stringify(localStorage)).not.toContain(FORWARDED);

		posthog.optIn({ captureEventName: false });
		await settle();
		expect(granted.mock.calls.map((call) => call.slice(0, 2))).toEqual([["checkout", "test"]]);
		expect(posthog.getExtension(ExposuresExtension)?.held).toBe(0);
		// Carried over at the yes, the flags report it again, as the new identity's: no one hears it twice.
		read("checkout");
		await settle();
		expect(granted).toHaveBeenCalledTimes(1);
		expect(any).toHaveBeenCalledTimes(1);
	});

	it("drops what it held at a no, and hears nothing after", async () => {
		const granted = vi.fn();
		const { posthog, read } = await start({ onExposure: granted }, { consent: "required" });
		read("checkout");
		expect(posthog.getExtension(ExposuresExtension)?.held).toBe(1);
		posthog.optOut();
		await settle();
		expect(posthog.getExtension(ExposuresExtension)?.held).toBe(0);
		read("hero");
		posthog.optIn({ captureEventName: false });
		await settle();
		expect(granted).not.toHaveBeenCalled();
	});

	it("hears at once where the visitor need not be asked", async () => {
		const granted = vi.fn();
		const { read } = await start({ onExposure: granted }, { consent: "none" });
		read("checkout");
		expect(granted).toHaveBeenCalledTimes(1);
	});
});

describe("destinations loaded at the first exposure", () => {
	it("loads none for a page shown none, and hands the first ones over once loaded", async () => {
		const heard = vi.fn();
		let loads = 0;
		const load = async () => {
			loads++;
			return { default: [{ name: "site", onExposure: heard } satisfies Destination] };
		};
		const { posthog, read } = await start({ load });
		posthog.capture("something");
		read("plain");
		await settle();
		expect(loads).toBe(0);
		read("checkout");
		read("hero");
		expect(posthog.getExtension(ExposuresExtension)?.held).toBe(2);
		await settle();
		expect(loads).toBe(1);
		expect(heard.mock.calls.map((call) => call.slice(0, 2))).toEqual([
			["checkout", "test"],
			["hero", "bold"],
		]);
	});

	it("hands one heard before a yes to destinations that load after it", async () => {
		const heard = vi.fn();
		const { posthog, read } = await start(
			{ load: async () => [{ name: "site", onExposure: heard }] },
			{ consent: "required" },
		);
		read("checkout");
		// The yes comes before the destinations have loaded.
		posthog.optIn({ captureEventName: false });
		await settle();
		expect(heard.mock.calls.map((call) => call.slice(0, 2))).toEqual([["checkout", "test"]]);
		expect(posthog.getExtension(ExposuresExtension)?.held).toBe(0);
	});

	it("tries again at the next exposure where they could not load", async () => {
		const heard = vi.fn<(experiment: string, variant: string, exposure: Exposure) => void>();
		let loads = 0;
		const load = async () => {
			if (loads++ === 0) throw new Error("offline");
			return heard;
		};
		const { read } = await start({ load });
		read("checkout");
		await settle();
		expect(heard).not.toHaveBeenCalled();
		read("hero");
		await settle();
		expect(loads).toBe(2);
		expect(heard.mock.calls.map((call) => call.slice(0, 2))).toEqual([
			["checkout", "test"],
			["hero", "bold"],
		]);
	});
});
