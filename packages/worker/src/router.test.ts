/**
 * A router at the site's own Worker (API.md §5.62): a page's route decided
 * from its own request, as `/flags` decides it; the router in the page's
 * variants wherever a route decided, its holdout's control too, so the slot
 * is the router's and its experiment's split the rest's; only the variants,
 * never what was read of the request, in the page's key; and a tagged
 * visit landed off the router's pages said in the flags' answer.
 */

import {
	type Config,
	type Definitions,
	localFeed,
	type Route,
	routerConfig,
	type StoredFlag,
} from "@plovent/flags";
import { describe, expect, it } from "vitest";
import { variantVector, viewDigest } from "./index.ts";
import { localFlags, pagesOf, readLocalFeed, shownExperiments } from "./local.ts";
import { type SlotManifest, slotSwaps } from "./slots.ts";

const NOW = Date.parse("2026-11-18T00:00:00Z");
const SLOT = "hero";
const BRAND = { slot: SLOT, v: 1, schema: "s", props: { title: "Brand" } };
const PRICE = { slot: SLOT, v: 1, schema: "s", props: { title: "Price" } };

const ROUTES: Route[] = [
	{
		key: "brand",
		conditions: [{ type: "person", key: "$request.ad_group", value: "111" }],
		variants: [{ key: "brand_hero", weight: 100 }],
	},
	{
		key: "price",
		conditions: [{ type: "person", key: "$request.ad_group", value: "222" }],
		variants: [{ key: "price_hero", weight: 100 }],
	},
];

const stored = (id: number, key: string, filters: Config): StoredFlag =>
	({
		id,
		key,
		name: "",
		active: true,
		deleted: false,
		version: 1,
		evaluation_runtime: "all",
		evaluation_contexts: [],
		created_at: 0,
		updated_at: 0,
		created_by: "admin",
		filters,
	}) as StoredFlag;

function routerFlag(): StoredFlag {
	const made = routerConfig(ROUTES, {
		experimentId: 40,
		slot: SLOT,
		targets: ["/landing"],
		values: new Map<string, never>([
			["brand_hero", BRAND as never],
			["price_hero", PRICE as never],
		]),
		holdout: { id: 4, exclusion_percentage: 10 },
		rollout: 100,
		paused: false,
	});
	if ("missing" in made) throw new Error(made.missing);
	return stored(2, "router-hero", {
		...made.config,
		rules: made.config.rules.map((rule, i) => ({
			...rule,
			id: `00000000-0000-4000-8000-00000000000${i}`,
			seed: `route-${i}`,
			...(rule.rule_type === "experiment" && rule.holdout
				? { holdout: { ...rule.holdout, seed: "router-holdout" } }
				: {}),
		})) as Config["rules"],
	});
}

const slotExperiment = stored(1, "slot-hero", {
	version: 2,
	return_type: "object",
	default_value: null,
	rules: [
		{
			id: "00000000-0000-4000-8000-0000000000aa",
			rule_type: "experiment",
			experiment_id: 7,
			paused: false,
			targeting: { properties: [] },
			metadata: { slot: SLOT },
			rollout_percentage: 100,
			on_rollout_miss: "continue",
			assignment_algorithm: "sha1_60_v1",
			seed: "slot-seed",
			variants: [
				{ key: "control", weight: 50, value: { slot: SLOT } },
				{ key: "brand_hero", weight: 50, value: BRAND as never },
			],
		},
	],
});

const definitions: Pick<Definitions, "flags" | "groupTypes" | "cookielessExperiments"> = {
	flags: [slotExperiment, routerFlag()],
	groupTypes: {},
	cookielessExperiments: {
		"7": { mode: "control", control: "control" },
		"40": { mode: "control", control: "control" },
	},
};

const feed = (() => {
	const read = readLocalFeed(
		JSON.parse(
			JSON.stringify(
				localFeed(definitions, {
					id: "p",
					timezone: "UTC",
					weekStart: "sunday",
					consent: { required: false, unknown_country: false },
				}),
			),
		),
	);
	if (!read) throw new Error("the feed reads");
	return read;
})();

const pageOf = (id: string, url: string) =>
	localFlags(feed, { distinctId: id }, { request: new Request(url), now: NOW });

const visitors = Array.from({ length: 200 }, (_, i) => `visitor-${i}`);

describe("a router at the site's Worker", () => {
	it("puts the router in the page's variants where a route decided, never the slot's experiment", async () => {
		let held = 0;
		for (const id of visitors) {
			const { variants, response } = await pageOf(id, "https://shop.example/landing?plv_ag=111");
			const reason = (response.flags["router-hero"] as { reason: { code: string } }).reason.code;
			expect(reason).toBe("router");
			expect(variants["router-hero"]).toMatch(/^(brand_hero|control)$/u);
			if (variants["router-hero"] === "control") held++;
			expect(variants["slot-hero"]).toBeUndefined();
			// The variant its flag call reports, which the results read it by.
			expect(response.flags["router-hero"]).toMatchObject({
				metadata: { variant_key: variants["router-hero"], experiment_id: 40 },
			});
			expect((response.flags["slot-hero"] as { reason: { code: string } }).reason.code).toBe(
				"routed",
			);
		}
		expect(held).toBeGreaterThan(5);
		expect(held).toBeLessThan(40);
	});

	it("leaves a request no route holds for to the slot's experiment, the router out of the view", async () => {
		for (const id of visitors.slice(0, 50)) {
			const { variants } = await pageOf(id, "https://shop.example/landing");
			expect(variants["router-hero"]).toBeUndefined();
			const view = shownExperiments(feed, variants);
			expect(view["router-hero"]).toBeUndefined();
			expect(view["slot-hero"]).toBeDefined();
		}
	});

	it("keys a page by its variants alone: two campaigns of one route are one page, two routes two", async () => {
		let id = "";
		for (const candidate of visitors) {
			const { variants } = await pageOf(candidate, "https://shop.example/landing?plv_ag=111");
			if (variants["router-hero"] === "brand_hero") {
				id = candidate;
				break;
			}
		}
		const one = await pageOf(id, "https://shop.example/landing?plv_ag=111&utm_campaign=a&plv_c=9");
		const two = await pageOf(id, "https://shop.example/landing?plv_ag=111&utm_campaign=b&plv_c=8");
		const other = await pageOf(id, "https://shop.example/landing?plv_ag=222");
		expect(variantVector(one.variants)).toBe(variantVector(two.variants));
		expect(await viewDigest({ experiments: shownExperiments(feed, one.variants) })).toBe(
			await viewDigest({ experiments: shownExperiments(feed, two.variants) }),
		);
		expect(variantVector(one.variants)).not.toBe(variantVector(other.variants));
		// Nothing read of the request is in the key: the ad group, the campaign, the tags.
		const key = new TextDecoder().decode(
			Uint8Array.from(
				atob(variantVector(one.variants).replace(/-/gu, "+").replace(/_/gu, "/")),
				(c) => c.charCodeAt(0),
			),
		);
		expect(JSON.parse(key)).toEqual([`router-hero:${one.variants["router-hero"]}`]);
		for (const raw of ["111", "utm", "plv", "$request"]) expect(key).not.toContain(raw);
	});

	it("shows the router's variant in its slot, the holdout's control from the router, and counts a page where none decided", async () => {
		const manifest: SlotManifest = {
			format: 1,
			slots: [SLOT],
			routes: { "/landing": [SLOT] },
			pages: {},
			html: [],
		};
		const routed = shownExperiments(feed, { "router-hero": "brand_hero" });
		expect(routed["router-hero"]).toMatchObject({ variant: "brand_hero", router: true });
		expect(routed["slot-hero"]).toMatchObject({ variant: "control", control: true });
		const held = shownExperiments(feed, { "router-hero": "control" });
		expect(held["router-hero"]).toMatchObject({ variant: "control", router: true });
		// With no prerendered page there is nothing to swap; the order is what it would swap by.
		expect((await slotSwaps(held, manifest, "/landing")).swaps).toEqual([]);
		// Two variants and the control of the router, and the page none decided: 3 + 1, by the experiment's 2.
		expect(pagesOf(feed)).toBe(8);
	});

	it("says a tagged visit landed off the router's pages in its flags' answer", async () => {
		const { variants, response } = await pageOf(
			"visitor-1",
			"https://shop.example/pricing?plv_ag=111",
		);
		expect(response.flags["router-hero"]).toMatchObject({
			value: null,
			reason: { code: "url_expanded" },
		});
		expect(variants["router-hero"]).toBeUndefined();
	});
});

describe("a slot a router and its experiment both name, swapped", () => {
	it("is the router's where it decided, the experiment's elsewhere", async () => {
		const fragment = (title: string) => `<h1>${title}</h1>`;
		const { specHashOf } = await import("./slots.ts");
		const manifest: SlotManifest = {
			format: 1,
			slots: [SLOT],
			routes: { "/landing": [SLOT] },
			pages: {
				"/landing": {
					[SLOT]: {
						[await specHashOf({ slot: SLOT })]: [0],
						[await specHashOf(BRAND)]: [1],
						[await specHashOf(PRICE)]: [2],
					},
				},
			},
			html: [fragment("Default"), fragment("Brand"), fragment("Price")],
		};
		const swapOf = async (variants: Record<string, string>) =>
			(await slotSwaps(shownExperiments(feed, variants), manifest, "/landing")).swaps[0];
		expect(await swapOf({ "router-hero": "price_hero" })).toMatchObject({
			flag: "router-hero",
			variant: "price_hero",
		});
		// The holdout: the control, but the router's, whose exposure counts its holdout.
		expect(await swapOf({ "router-hero": "control" })).toMatchObject({
			flag: "router-hero",
			variant: "control",
		});
		// No route decided: the experiment's split.
		expect(await swapOf({ "slot-hero": "brand_hero" })).toMatchObject({
			flag: "slot-hero",
			variant: "brand_hero",
		});
		// Whatever the flags' keys: an experiment whose key sorts first yields to the router.
		const held = {
			"a-slot": { variant: "control", value: { slot: SLOT }, control: true as const },
			"z-router": {
				variant: "control",
				value: { slot: SLOT },
				control: true as const,
				router: true as const,
			},
		};
		expect((await slotSwaps(held, manifest, "/landing")).swaps[0]).toMatchObject({
			flag: "z-router",
		});
	});
});
