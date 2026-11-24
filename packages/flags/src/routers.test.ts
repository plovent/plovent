/**
 * Routers (API.md §5.62, the internal plan's A2): the ad ids a
 * landing page's suffix gives (`$request.ad_group` and its kin); routes
 * checked and made into a flag's rules; evaluation, a route deciding before
 * any experiment, its holdout the same for a visitor in every route, bots
 * and the global holdout shown the control; the slot a router decides,
 * whose experiment then splits only the rest; a tagged visit landed off the
 * router's pages (`url_expanded`); a simulation; and a site's own feed
 * answering as `/flags` does.
 */

import { describe, expect, it } from "vitest";
import type { Definitions } from "./definitions.ts";
import { evaluateFlags } from "./evaluate.ts";
import { planCreate, planLifecycle, planUpdate, type StoredExperiment } from "./experiments.ts";
import { answerLocally, localFeed, readLocalFeed } from "./local.ts";
import { requestPropertiesOf } from "./request.ts";
import {
	readRoutes,
	readTargets,
	type Route,
	routerConfig,
	routesOf,
	urlExpanded,
} from "./routers.ts";
import { simulateRouter } from "./routersim.ts";
import { answerFrom, type FlagsAsk } from "./serve.ts";
import type { StoredFlag } from "./store.ts";
import type {
	Config,
	EvaluationContext,
	Experiment,
	FlagDefinition,
	GlobalHoldoutOf,
	Outcome,
} from "./types.ts";

const T0 = Date.parse("2026-11-18T00:00:00Z");
const SLOT = "hero";
const LANDING = "https://shop.example/landing";

const page = (url: string) => requestPropertiesOf({ page: { url } });

describe("the ad ids a landing page's suffix gives", () => {
	it("reads Google's, Performance Max's, Meta's and OpenAI's ids, each by its own name", () => {
		expect(page(`${LANDING}?plv_ag=111&plv_c=222`)).toMatchObject({
			"$request.ad_group": "111",
			"$request.campaign": "222",
			"$request.referrer_class": "paid",
		});
		expect(page(`${LANDING}?plv_asg=333&plv_c=222`)).toMatchObject({
			"$request.asset_group": "333",
			"$request.campaign": "222",
		});
		expect(page(`${LANDING}?plv_ad=9&plv_as=8&plv_c=7`)).toMatchObject({
			"$request.ad": "9",
			"$request.ad_set": "8",
			"$request.campaign": "7",
		});
	});

	it("reads no template the ad platform left unexpanded, nor anything but an id", () => {
		const read = page(`${LANDING}?plv_ag=%7Badgroupid%7D&plv_ad=%7B%7Bad.id%7D%7D&plv_c=a%20b`);
		expect(read["$request.ad_group"]).toBeUndefined();
		expect(read["$request.ad"]).toBeUndefined();
		expect(read["$request.campaign"]).toBeUndefined();
		// Nothing of the suffix read: the visit is classed as without it.
		expect(read["$request.referrer_class"]).toBe("direct");
	});

	it("makes a visit carrying one paid, whatever its referrer", () => {
		const read = requestPropertiesOf({
			page: { url: `${LANDING}?plv_ag=1`, referrer: "https://shop.example/" },
		});
		expect(read["$request.referrer_class"]).toBe("paid");
	});
});

describe("routes, as sent", () => {
	it("are checked: a key each once, `$request.*` conditions, variants other than the control to 100", () => {
		expect(readRoutes([])).toMatchObject({ problem: { attr: "routes" } });
		const good = {
			key: "brand",
			conditions: [{ key: "$request.ad_group", value: "1" }],
			variant: "a",
		};
		expect(readRoutes([good])).toEqual({
			routes: [
				{
					key: "brand",
					conditions: [{ type: "person", key: "$request.ad_group", value: "1" }],
					variants: [{ key: "a", weight: 100 }],
				},
			],
		});
		expect(readRoutes([good, good])).toMatchObject({ problem: { attr: "routes[1].key" } });
		expect(readRoutes([{ ...good, conditions: [] }])).toMatchObject({
			problem: { attr: "routes[0].conditions" },
		});
		expect(readRoutes([{ ...good, conditions: [{ key: "plan", value: "pro" }] }])).toMatchObject({
			problem: { attr: "routes[0].conditions[0].key" },
		});
		expect(
			readRoutes([
				{ ...good, conditions: [{ key: "$request.ad_group", operator: "gt", value: 1 }] },
			]),
		).toMatchObject({ problem: { attr: "routes[0].conditions[0].operator" } });
		expect(readRoutes([{ ...good, variant: "control" }])).toMatchObject({
			problem: { attr: "routes[0].variant" },
		});
		expect(
			readRoutes([
				{
					key: "split",
					conditions: good.conditions,
					variants: [
						{ key: "a", weight: 60 },
						{ key: "b", weight: 30 },
					],
				},
			]),
		).toMatchObject({ problem: { attr: "routes[0].variants" } });
		expect(readTargets(["/landing", 3])).toMatchObject({ problem: { attr: "targets[1]" } });
	});
});

/** Routes for a slot: two ad groups to their own variants, a campaign to a split. */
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
	{
		key: "spring",
		conditions: [{ type: "person", key: "$request.utm_campaign", value: "spring" }],
		variants: [
			{ key: "brand_hero", weight: 50 },
			{ key: "price_hero", weight: 50 },
		],
	},
];

const VALUES = new Map<string, unknown>([
	["brand_hero", { slot: SLOT, title: "Brand" }],
	["price_hero", { slot: SLOT, title: "Price" }],
]) as Map<string, never>;

/** A router's config as the store keeps it: ids and seeds resolved. */
function seeded(config: Config): Config {
	return {
		...config,
		rules: config.rules.map((rule, i) => ({
			...rule,
			id: rule.id ?? `00000000-0000-4000-8000-00000000000${i}`,
			seed: (rule as Experiment).seed ?? `route-${i}`,
			...(rule.rule_type === "experiment" && rule.holdout
				? { holdout: { ...rule.holdout, seed: "router-holdout" } }
				: {}),
		})) as Config["rules"],
	};
}

function routerFlag(over: { holdout?: number; targets?: string[]; paused?: boolean } = {}) {
	const made = routerConfig(ROUTES, {
		experimentId: 40,
		slot: SLOT,
		targets: over.targets ?? ["/landing"],
		values: VALUES,
		holdout: { id: 4, exclusion_percentage: over.holdout ?? 10 },
		rollout: 100,
		paused: over.paused ?? false,
	});
	if ("missing" in made) throw new Error(made.missing);
	return {
		id: 2,
		key: "router-hero",
		active: true,
		filters: seeded(made.config),
	} satisfies FlagDefinition;
}

/** The slot's own experiment: control and a test variant, split evenly. */
const slotExperiment: FlagDefinition = {
	id: 1,
	key: "slot-hero",
	active: true,
	filters: {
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
					{ key: "brand_hero", weight: 50, value: { slot: SLOT, title: "Brand" } },
				],
			},
		],
	},
};

const context = (more: Partial<EvaluationContext> = {}): EvaluationContext => ({
	timezone: "UTC",
	now: T0,
	explicitExactMatching: true,
	...more,
});

async function answer(
	flags: FlagDefinition[],
	id: string,
	url: string,
	more: { ctx?: Partial<EvaluationContext>; bot?: boolean; keys?: string[] } = {},
): Promise<Map<string, Outcome>> {
	const { flags: answered } = await evaluateFlags(
		flags,
		{
			distinctId: id,
			personProperties: {},
			complete: true,
			request: requestPropertiesOf({ page: { url } }),
			...(more.bot ? { bot: true } : {}),
		},
		context(more.ctx),
		more.keys ? { keys: more.keys } : {},
	);
	return new Map([...answered].map(([key, result]) => [key, result.outcome]));
}

const visitors = Array.from({ length: 2_000 }, (_, i) => `visitor-${i}`);

describe("a router's flag", () => {
	it("is a rule a route, the control at none and the holdout on each, a route keeping its rule by its key", () => {
		const flag = routerFlag();
		expect(flag.filters.return_type).toBe("object");
		for (const rule of flag.filters.rules as Experiment[]) {
			expect(rule.metadata).toMatchObject({ router: true, slot: SLOT, targets: ["/landing"] });
			expect(rule.variants[0]).toEqual({ key: "control", weight: 0, value: { slot: SLOT } });
			expect(rule.holdout).toMatchObject({ id: 4, exclusion_percentage: 10 });
		}
		expect(routesOf(flag.filters).map((route) => route.key)).toEqual(["brand", "price", "spring"]);
		// Reordered, a route keeps its rule's id (and so its seed and its results).
		const again = routerConfig(
			[ROUTES[1] as Route, ROUTES[0] as Route],
			{
				experimentId: 40,
				slot: SLOT,
				targets: [],
				values: VALUES,
				holdout: { id: 4, exclusion_percentage: 10 },
				rollout: 100,
				paused: false,
			},
			flag.filters,
		);
		if ("missing" in again) throw new Error("made");
		expect(again.config.rules.map((rule) => rule.id)).toEqual([
			flag.filters.rules[1]?.id,
			flag.filters.rules[0]?.id,
		]);
		// A variant the slot does not have is refused.
		expect(
			routerConfig(ROUTES, {
				experimentId: 40,
				slot: SLOT,
				targets: [],
				values: new Map(),
				holdout: { id: 4, exclusion_percentage: 10 },
				rollout: 100,
				paused: false,
			}),
		).toEqual({ missing: "brand_hero" });
	});
});

describe("a router, evaluated", () => {
	const router = routerFlag();

	it("routes each audience by the first route that holds, and holds out the same visitors in every route", async () => {
		let held = 0;
		for (const id of visitors.slice(0, 600)) {
			const brand = (await answer([router], id, `${LANDING}?plv_ag=111`)).get("router-hero");
			const price = (await answer([router], id, `${LANDING}?plv_ag=222`)).get("router-hero");
			if (brand?.reason !== "router" || price?.reason !== "router") throw new Error("routed");
			// Held out of one route, held out of the other: one holdout, drawn by the visitor.
			expect(brand.held).toBe(price.held);
			if (brand.held) {
				held++;
				expect(brand.variant_key).toBe("control");
				expect(brand.value).toEqual({ slot: SLOT });
				expect(brand.holdout_id).toBe(4);
			} else {
				expect(brand.variant_key).toBe("brand_hero");
				expect(price.variant_key).toBe("price_hero");
			}
			expect(brand.route).toBe("brand");
			expect(brand.rule.index).toBe(0);
			expect(price.rule.index).toBe(1);
		}
		// 10% of 600 is 60, give or take three standard deviations (about 22).
		expect(Math.abs(held - 60)).toBeLessThan(25);
	});

	it("splits a route of more than one variant by its own seed, the holdout still the same", async () => {
		const shown = new Map<string, number>();
		for (const id of visitors) {
			const spring = (await answer([router], id, `${LANDING}?utm_campaign=spring`)).get(
				"router-hero",
			);
			const brand = (await answer([router], id, `${LANDING}?plv_ag=111`)).get("router-hero");
			if (spring?.reason !== "router" || brand?.reason !== "router") throw new Error("routed");
			expect(spring.held).toBe(brand.held);
			shown.set(spring.variant_key, (shown.get(spring.variant_key) ?? 0) + 1);
		}
		// 90% of 2,000 split evenly: about 900 each.
		expect(Math.abs((shown.get("brand_hero") ?? 0) - 900)).toBeLessThan(100);
		expect(Math.abs((shown.get("price_hero") ?? 0) - 900)).toBeLessThan(100);
	});

	it("draws its holdout of whom a route's rollout enrols: none held where it enrols none", async () => {
		const none = routerFlag();
		const filters = {
			...none.filters,
			rules: none.filters.rules.map((rule) => ({ ...rule, rollout_percentage: 0 })),
		} as Config;
		for (const id of visitors.slice(0, 100)) {
			const outcome = (await answer([{ ...none, filters }], id, `${LANDING}?plv_ag=111`)).get(
				"router-hero",
			);
			expect(outcome?.reason).toBe("no_rule_match");
		}
	});

	it("decides nothing for a request no route holds for, nor while paused", async () => {
		expect((await answer([router], "v", LANDING)).get("router-hero")?.reason).toBe("no_rule_match");
		const paused = routerFlag({ paused: true });
		expect((await answer([paused], "v", `${LANDING}?plv_ag=111`)).get("router-hero")?.reason).toBe(
			"experiment_paused",
		);
	});

	it("shows bots and the global holdout the control, uncounted", async () => {
		const bot = (await answer([router], "v", `${LANDING}?plv_ag=111`, { bot: true })).get(
			"router-hero",
		);
		expect(bot).toMatchObject({ reason: "bot_control", variant_key: "control" });
		const everyone: GlobalHoldoutOf = { round: 1, salt: "s", size: 50 };
		let globally = 0;
		for (const id of visitors.slice(0, 200)) {
			const outcome = (
				await answer([router], id, `${LANDING}?plv_ag=111`, { ctx: { globalHoldout: everyone } })
			).get("router-hero");
			if (outcome?.reason === "global_holdout") {
				globally++;
				expect(outcome.variant_key).toBe("control");
			} else expect(outcome?.reason).toBe("router");
		}
		expect(globally).toBeGreaterThan(60);
	});
});

describe("a router and a slot experiment on one slot", () => {
	const router = routerFlag();

	it("lets the router decide whom a route holds for, the experiment showing them its control uncounted", async () => {
		for (const id of visitors.slice(0, 200)) {
			const answered = await answer([slotExperiment, router], id, `${LANDING}?plv_ag=111`);
			expect(answered.get("router-hero")?.reason).toBe("router");
			expect(answered.get("slot-hero")).toMatchObject({
				reason: "routed",
				variant_key: "control",
				value: { slot: SLOT },
				router: "router-hero",
			});
		}
	});

	it("leaves the experiment's split to everyone no route holds for", async () => {
		const reasons = new Set<string>();
		for (const id of visitors.slice(0, 100)) {
			const answered = await answer([slotExperiment, router], id, LANDING);
			reasons.add(answered.get("slot-hero")?.reason ?? "");
		}
		expect([...reasons]).toEqual(["experiment_split"]);
	});

	it("evaluates the slot's router when only its experiment's flag is asked for", async () => {
		const answered = await answer([slotExperiment, router], "visitor-1", `${LANDING}?plv_ag=111`, {
			keys: ["slot-hero"],
		});
		expect(answered.get("slot-hero")?.reason).toBe("routed");
	});

	it("never claims the slot for a cookieless visitor or a bot its route's rollout leaves out", async () => {
		const none = routerFlag();
		const outside = {
			...none,
			filters: {
				...none.filters,
				rules: none.filters.rules.map((rule) => ({ ...rule, rollout_percentage: 0 })),
			} as Config,
		};
		const asked = async (flags: FlagDefinition[], id: string, extra: object) =>
			(
				await evaluateFlags(
					flags,
					{
						distinctId: id,
						personProperties: {},
						complete: true,
						request: requestPropertiesOf({ page: { url: `${LANDING}?plv_ag=111` } }),
						...extra,
					},
					context({
						cookielessExperiments: {
							"40": { mode: "control", control: "control" },
							"7": { mode: "visit_days", control: "control" },
						},
					}),
				)
			).flags;
		const reasons = new Set<string>();
		for (const id of visitors.slice(0, 60)) {
			const cookieless = await asked([slotExperiment, outside], id, { cookieless: true });
			expect(cookieless.get("router-hero")?.outcome.reason).toBe("no_rule_match");
			// The experiment splits them by visit day, as it would with no router.
			reasons.add(cookieless.get("slot-hero")?.outcome.reason ?? "");
			const bot = await asked([slotExperiment, outside], id, { bot: true });
			expect(bot.get("router-hero")?.outcome.reason).toBe("no_rule_match");
			expect(bot.get("slot-hero")?.outcome).toMatchObject({
				reason: "bot_control",
				variant_key: "control",
			});
		}
		expect([...reasons]).toEqual(["experiment_split"]);
		// Enrolled by the route, they are its to hold: the experiment shows its control.
		const enrolled = await asked([slotExperiment, none], "visitor-1", { cookieless: true });
		expect(enrolled.get("router-hero")?.outcome.reason).toBe("cookieless_control");
		expect(enrolled.get("slot-hero")?.outcome.reason).toBe("routed");
	});

	it("leaves the experiment alone where the router is off or paused", async () => {
		const off = { ...router, active: false };
		const paused = routerFlag({ paused: true });
		for (const flags of [
			[slotExperiment, off],
			[slotExperiment, paused],
		]) {
			const answered = await answer(flags, "visitor-1", `${LANDING}?plv_ag=111`);
			expect(answered.get("slot-hero")?.reason).toBe("experiment_split");
		}
	});
});

describe('a router carrying its routes in links (`cookieless: "links"`)', () => {
	const router = routerFlag();
	const links = { "40": { mode: "links" as const, control: "control" } };
	const asked = async (
		flags: FlagDefinition[],
		url: string,
		extra: Partial<Parameters<typeof evaluateFlags>[1]> = {},
		treatments: EvaluationContext["cookielessExperiments"] = links,
	) =>
		evaluateFlags(
			flags,
			{
				distinctId: "$posthog_cookieless",
				personProperties: {},
				complete: true,
				cookieless: true,
				request: requestPropertiesOf({ page: { url } }),
				...extra,
			},
			context({ cookielessExperiments: treatments }),
		);

	it("draws a cookieless visitor's route at random where their client carries links, and says what to carry", async () => {
		const shown = new Map<string, number>();
		for (let i = 0; i < 400; i++) {
			const answered = await asked([router], `${LANDING}?plv_ag=111`, {
				links: { kept: {}, draw: true },
			});
			const outcome = answered.flags.get("router-hero")?.outcome;
			if (outcome?.reason !== "router") throw new Error("routed");
			expect(outcome.route).toBe("brand");
			const carried = answered.links?.["40"];
			expect(carried).toBe(outcome.held ? "brand.~h" : "brand.brand_hero");
			shown.set(carried ?? "", (shown.get(carried ?? "") ?? 0) + 1);
		}
		// The same sentinel each time, yet split: drawn, never by anyone's id. 10% held.
		expect(Math.abs((shown.get("brand.~h") ?? 0) - 40)).toBeLessThan(20);
		expect(shown.get("brand.brand_hero")).toBeGreaterThan(300);
	});

	it("shows a later page, whose own request names no ad, the route its links carry", async () => {
		const later = LANDING.replace("/landing", "/pricing");
		const routed = await asked([router], later, {
			links: { kept: { "40": "brand.brand_hero" }, draw: true },
		});
		expect(routed.flags.get("router-hero")?.outcome).toMatchObject({
			reason: "router",
			route: "brand",
			variant_key: "brand_hero",
			held: false,
		});
		expect(routed.links).toEqual({ "40": "brand.brand_hero" });
		const held = await asked([router], later, {
			links: { kept: { "40": "brand.~h" }, draw: true },
		});
		expect(held.flags.get("router-hero")?.outcome).toMatchObject({
			reason: "router",
			variant_key: "control",
			held: true,
			holdout_id: 4,
		});
		// A slot the carried route decides is the router's: its experiment shows its control.
		const both = await asked([slotExperiment, router], later, {
			links: { kept: { "40": "brand.brand_hero" }, draw: true },
		});
		expect(both.flags.get("slot-hero")?.outcome.reason).toBe("routed");
	});

	it("holds to the router's own rule: a route or variant it no longer has, a paused router, a bot", async () => {
		const later = LANDING.replace("/landing", "/pricing");
		for (const kept of ["gone.brand_hero", "brand.nope", "brand.control"]) {
			const answered = await asked([router], later, {
				links: { kept: { "40": kept }, draw: true },
			});
			expect(answered.flags.get("router-hero")?.outcome.reason).toBe("no_rule_match");
			expect(answered.links).toEqual({});
		}
		const paused = routerFlag({ paused: true });
		expect(
			(
				await asked([paused], later, { links: { kept: { "40": "brand.brand_hero" }, draw: true } })
			).flags.get("router-hero")?.outcome.reason,
		).toBe("no_rule_match");
		const bot = await asked([router], `${LANDING}?plv_ag=111`, {
			bot: true,
			links: { kept: { "40": "brand.brand_hero" }, draw: true },
		});
		expect(bot.flags.get("router-hero")?.outcome.reason).toBe("bot_control");
	});

	it("holds a cookieless visitor whose client carries no links in its control, and leaves other routers' visitors alone", async () => {
		const none = await asked([router], `${LANDING}?plv_ag=111`);
		expect(none.flags.get("router-hero")?.outcome.reason).toBe("cookieless_control");
		expect(none.links).toBeUndefined();
		// A router that keeps no links holds them whatever their client carries.
		const control = await asked(
			[router],
			`${LANDING}?plv_ag=111`,
			{ links: { kept: { "40": "brand.brand_hero" }, draw: true } },
			{ "40": { mode: "control", control: "control" } },
		);
		expect(control.flags.get("router-hero")?.outcome.reason).toBe("cookieless_control");
		expect(control.links).toEqual({});
	});

	it("shows a person carried from such a visit what it carried, and draws nothing new", async () => {
		const later = LANDING.replace("/landing", "/pricing");
		const carried = await asked([router], later, {
			cookieless: false,
			distinctId: "person-1",
			links: { kept: { "40": "brand.brand_hero" }, draw: false },
		});
		expect(carried.flags.get("router-hero")?.outcome).toMatchObject({
			reason: "router",
			variant_key: "brand_hero",
		});
		expect(carried.links).toBeUndefined();
	});
});

describe("a tagged visit landed off the router's pages", () => {
	const router = routerFlag({ targets: ["/landing", "/offers/$id"] });

	it("is url_expanded: tagged by an ad, on a page none of its routes is", async () => {
		const off = (await answer([router], "v", "https://shop.example/pricing?plv_ag=111")).get(
			"router-hero",
		);
		expect(off).toEqual({ reason: "url_expanded", value: null });
		// On a target, routed; untagged anywhere, never expanded.
		for (const url of [`${LANDING}?plv_ag=111`, "https://shop.example/offers/9?plv_ag=111"]) {
			expect((await answer([router], "v", url)).get("router-hero")?.reason).toBe("router");
		}
		expect(
			(await answer([router], "v", "https://shop.example/pricing?utm_campaign=spring")).get(
				"router-hero",
			)?.reason,
		).toBe("router");
		// A router naming no targets never says so.
		expect(
			urlExpanded(routerFlag({ targets: [] }).filters, page("https://x.example/p?plv_ag=1")),
		).toBe(false);
	});
});

describe("a router simulated", () => {
	it("says which routes hold, which decides, its shares, and a visitor's own answer", async () => {
		const router = routerFlag({ targets: ["/landing"] });
		const simulated = await simulateRouter(
			router.filters,
			{ page: `${LANDING}?plv_ag=222&utm_campaign=spring` },
			{ distinctId: "visitor-3", timezone: "UTC", now: T0 },
		);
		expect(simulated.routes.map((one) => [one.key, one.matches])).toEqual([
			["brand", false],
			["price", true],
			["spring", true],
		]);
		expect(simulated.route).toBe("price");
		expect(simulated.shares).toEqual({
			not_enrolled: 0,
			holdout: 10,
			variants: { price_hero: 90 },
		});
		expect(simulated.visitor?.reason).toBe("router");
		const off = await simulateRouter(
			router.filters,
			{ page: "https://shop.example/other?plv_ag=222" },
			{ timezone: "UTC", now: T0 },
		);
		expect(off).toMatchObject({ url_expanded: true, route: null, shares: null });
	});
});

describe("a site's own feed, against /flags", () => {
	it("routes every visitor as /flags does, after a JSON round trip", async () => {
		const router = routerFlag() as StoredFlag;
		const definitions: Pick<
			Definitions,
			"flags" | "groupTypes" | "cookielessExperiments" | "endedCuts" | "globalHoldout"
		> = {
			flags: [slotExperiment as StoredFlag, router],
			groupTypes: {},
			cookielessExperiments: {
				"7": { mode: "control", control: "control" },
				"40": { mode: "control", control: "control" },
			},
		};
		const project = {
			id: "p",
			timezone: "UTC",
			weekStart: "sunday" as const,
			consent: { required: false, unknown_country: false },
		};
		const feed = readLocalFeed(JSON.parse(JSON.stringify(localFeed(definitions, project))));
		if (!feed) throw new Error("the feed reads");
		const port = { person: async () => null, timezone: "UTC", geoip: {} };
		const reasons = new Set<string>();
		for (const [i, id] of visitors.slice(0, 300).entries()) {
			const url = [`${LANDING}?plv_ag=111`, `${LANDING}?utm_campaign=spring`, LANDING][i % 3];
			const ask: FlagsAsk = {
				token: "t",
				distinctId: id,
				personProperties: {},
				groups: {},
				groupProperties: {},
				disableFlags: false,
				geoipDisable: true,
				page: { url: url as string },
			};
			const own = await answerLocally(feed, ask, null, {}, T0);
			const asked = await answerFrom(
				ask,
				null,
				{ ...definitions, cohorts: [], tallies: [], tallyZone: "UTC" },
				port,
				T0,
			);
			for (const key of ["router-hero", "slot-hero"]) {
				expect(own.flags.get(key)?.outcome).toEqual(asked.flags.get(key)?.outcome);
				reasons.add(`${key}:${own.flags.get(key)?.outcome.reason}`);
			}
		}
		expect([...reasons].sort()).toEqual([
			"router-hero:no_rule_match",
			"router-hero:router",
			"slot-hero:experiment_split",
			"slot-hero:routed",
		]);
	});
});

const EXPERIMENT_CTX = (flags: StoredFlag[] = [], experiments: StoredExperiment[] = []) => ({
	now: T0,
	by: "admin",
	flags,
	experiments,
	savedMetrics: [],
	holdouts: [
		{
			id: 4,
			name: "Router holdout",
			description: null,
			exclusion_percentage: 10,
			created_at: T0,
			created_by: "admin",
			updated_at: T0,
		},
	],
	owners: new Map(),
	nextId: 40,
	uuid: () => "u",
});

describe("a router, planned as an experiment", () => {
	const sent = {
		type: "router" as const,
		name: "Ads",
		feature_flag_key: "router-hero",
		slot: SLOT,
		holdout_id: 4,
		routes: ROUTES.map((route) => ({
			key: route.key,
			conditions: route.conditions,
			variants: route.variants,
		})),
		route_values: Object.fromEntries(VALUES),
		targets: ["/landing"],
	};

	it("makes its flag of its routes, its holdout named, its baseline the control", () => {
		const planned = planCreate(sent, EXPERIMENT_CTX());
		if ("refused" in planned) throw new Error(JSON.stringify(planned.refused));
		expect(planned.plan.experiment).toMatchObject({
			type: "router",
			holdout_id: 4,
			router: { slot: SLOT, targets: ["/landing"] },
		});
		const made = planned.plan.flags[0];
		expect(made?.op).toBe("create");
		const filters = (made as { fields: { filters: Config } }).fields.filters;
		expect(filters.rules).toHaveLength(3);
		expect((made as { fields: { active: boolean } }).fields.active).toBe(false);
	});

	it("refuses a router without a holdout, a variant the slot lacks, a split of its own, a second router of the slot", () => {
		expect(planCreate({ ...sent, holdout_id: undefined }, EXPERIMENT_CTX())).toMatchObject({
			refused: { status: 400, problems: [{ attr: "holdout_id" }] },
		});
		expect(planCreate({ ...sent, route_values: {} }, EXPERIMENT_CTX())).toMatchObject({
			refused: { status: 400, problems: [{ attr: "routes" }] },
		});
		expect(
			planCreate({ ...sent, variants: [{ key: "a", rollout_percentage: 100 }] }, EXPERIMENT_CTX()),
		).toMatchObject({ refused: { status: 400, problems: [{ attr: "variants" }] } });
		const planned = planCreate(sent, EXPERIMENT_CTX());
		if ("refused" in planned) throw new Error("made");
		expect(
			planCreate(
				{ ...sent, feature_flag_key: "router-two" },
				EXPERIMENT_CTX([], [planned.plan.experiment]),
			),
		).toMatchObject({ refused: { status: 409 } });
		const { slot: _slot, ...unslotted } = sent;
		expect(planCreate({ ...unslotted, type: "product" }, EXPERIMENT_CTX())).toMatchObject({
			refused: { status: 400, problems: [{ attr: "routes" }] },
		});
	});

	it("launches, pauses and changes every route, never ships one", () => {
		const planned = planCreate(sent, EXPERIMENT_CTX());
		if ("refused" in planned) throw new Error("made");
		const made = planned.plan.flags[0] as { key: string; fields: { filters: Config } };
		const flag: StoredFlag = {
			id: 2,
			key: made.key,
			active: false,
			version: 1,
			filters: seeded(made.fields.filters),
		} as StoredFlag;
		const draft = { ...planned.plan.experiment, feature_flag_id: 2 };
		const ctx = EXPERIMENT_CTX([flag], [draft]);
		const launched = planLifecycle(draft, { action: "launch" }, ctx);
		if ("refused" in launched) throw new Error(JSON.stringify(launched.refused));
		const write = launched.plan.flags[0] as { fields: { filters: Config; active: boolean } };
		expect(write.fields.active).toBe(true);
		expect(write.fields.filters.rules.every((rule) => !(rule as Experiment).paused)).toBe(true);
		expect(launched.plan.experiment.snapshot?.variants.map((one) => [one.key, one.weight])).toEqual(
			[
				["control", 10],
				["brand_hero", 45],
				["price_hero", 45],
			],
		);
		const running = launched.plan.experiment;
		const live = { ...flag, active: true, filters: write.fields.filters };
		const runningCtx = EXPERIMENT_CTX([live], [running]);
		const paused = planLifecycle(running, { action: "pause" }, runningCtx);
		if ("refused" in paused) throw new Error("paused");
		const pausedRules = (paused.plan.flags[0] as { fields: { filters: Config } }).fields.filters
			.rules;
		expect(pausedRules.every((rule) => (rule as Experiment).paused)).toBe(true);
		expect(
			planLifecycle(running, { action: "ship_variant", variant_key: "brand_hero" }, runningCtx),
		).toMatchObject({ refused: { status: 400 } });
		// A route added while it runs: the others keep their rules.
		const changed = planUpdate(
			running,
			{
				routes: [
					...sent.routes,
					{
						key: "meta",
						conditions: [{ key: "$request.ad_set", value: "5" }],
						variant: "brand_hero",
					},
				],
			},
			runningCtx,
		);
		if ("refused" in changed) throw new Error(JSON.stringify(changed.refused));
		const rules = (changed.plan.flags[0] as { fields: { filters: Config } }).fields.filters.rules;
		expect(rules.slice(0, 3).map((rule) => rule.id)).toEqual(
			live.filters.rules.map((rule) => rule.id),
		);
		expect(rules[3]?.id).toBeUndefined();
		// Paused, made a draft again and launched: every route split again.
		const pausedFlag = {
			...live,
			filters: (paused.plan.flags[0] as { fields: { filters: Config } }).fields.filters,
		};
		const reset = planLifecycle(
			running,
			{ action: "reset" },
			EXPERIMENT_CTX([pausedFlag], [running]),
		);
		if ("refused" in reset) throw new Error("reset");
		const relaunched = planLifecycle(
			reset.plan.experiment,
			{ action: "launch" },
			EXPERIMENT_CTX([pausedFlag], [reset.plan.experiment]),
		);
		if ("refused" in relaunched) throw new Error("relaunched");
		const relaunchedRules = (relaunched.plan.flags[0] as { fields: { filters: Config } }).fields
			.filters.rules;
		expect(relaunchedRules.every((rule) => !(rule as Experiment).paused)).toBe(true);
		expect(planUpdate(running, { holdout_id: 5 }, runningCtx)).toMatchObject({
			refused: { status: 400, problems: [{ attr: "holdout_id" }] },
		});
	});
});
