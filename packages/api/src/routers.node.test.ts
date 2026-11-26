// Routers through the API (API.md §5.62): made with a holdout of their own,
// their routes checked; launched, paused and ended as experiments are; a
// route added keeping the others' rules; a described request simulated;
// their lift read over DuckDB, pooled against the holdout and by route, a
// small route marked directional; and an agent held to an experiment's
// limits, a launched router's routes full access's.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import {
	evaluateFlags,
	liveSlotVariants,
	requestPropertiesOf,
	type StoredFlag,
} from "@plovent/flags";
import { LOCAL_CATALOG, MemoryQueryCache } from "@plovent/query";
import { type Made, madeEngine } from "@plovent/query/made";
import { useParser } from "@plovent/sql";
import { afterAll, describe, expect, it } from "vitest";
import { powerOf } from "./routers.ts";
import { checkSlotFree } from "./slots.ts";
import { type Json, project } from "./savedexperiments.fixture.ts";

useParser(
	readFileSync(
		createRequire(import.meta.url).resolve(
			"@guanmingchiu/sqlparser-ts/wasm/sqlparser_rs_wasm_bg.wasm",
		),
	),
);

const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const START = Date.parse("2026-11-02T00:00:00Z");
const HOUR = 3_600_000;

const ROUTES = [
	{ key: "brand", conditions: [{ key: "$request.ad_group", value: "111" }], variant: "brand_page" },
	{ key: "price", conditions: [{ key: "$request.ad_group", value: "222" }], variant: "price_page" },
];

const BODY = {
	name: "Search ads",
	routes: ROUTES,
	targets: ["/landing"],
	// Said, as an ad router's own is 20 (`adrouting.node.test.ts`): these read a tenth held.
	holdout_percentage: 10,
	metrics: [{ type: "funnel", steps: [{ event: "purchase" }], name: "Purchases" }],
};

/** Who `/flags` routes where, for a landing URL. */
async function routed(flag: StoredFlag, id: string, url: string) {
	const { flags } = await evaluateFlags(
		[flag],
		{
			distinctId: id,
			personProperties: {},
			complete: true,
			request: requestPropertiesOf({ page: { url } }),
		},
		{ timezone: "UTC", now: START, explicitExactMatching: true },
	);
	return flags.get(flag.key)?.outcome;
}

describe("a router, made and changed", () => {
	it("is made a draft with a holdout of its own, its routes its flag's rules", async () => {
		const p = project({ now: new Date(START).toISOString() });
		const made = await p.call("POST", "/v0/routers", BODY);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		expect(made.body).toMatchObject({
			type: "router",
			status: "draft",
			feature_flag_key: "router-search-ads",
			slot: null,
			targets: ["/landing"],
			holdout: { percentage: 10 },
			rollout_percentage: 100,
		});
		const routes = made.body.routes as Json[];
		expect(routes.map((one) => [one.key, (one.variants as Json[])[0]?.key])).toEqual([
			["brand", "brand_page"],
			["price", "price_page"],
		]);
		const holdout = await p.call(
			"GET",
			`/v0/experiment_holdouts/${(made.body.holdout as Json).id}`,
		);
		expect(holdout.body).toMatchObject({ exclusion_percentage: 10 });
		const flag = await p.flagOf("router-search-ads");
		expect(flag.active).toBe(false);
		expect(flag.filters.rules).toHaveLength(2);
		// Listed, and read by its id; an experiment that is no router is not one.
		expect(((await p.call("GET", "/v0/routers")).body.results as Json[]).length).toBe(1);
		const other = await p.create({ name: "Plain", feature_flag_key: "plain" });
		expect((await p.call("GET", `/v0/routers/${other.id}`)).status).toBe(404);
	});

	it("refuses a route reading the person, one with no condition, a holdout of none, and keeps nothing it refused", async () => {
		const p = project({ now: new Date(START).toISOString() });
		const person = await p.call("POST", "/v0/routers", {
			...BODY,
			routes: [{ key: "a", conditions: [{ key: "plan", value: "pro" }], variant: "x" }],
		});
		expect(person.status).toBe(400);
		expect(person.body.attr).toBe("routes[0].conditions[0].key");
		const none = await p.call("POST", "/v0/routers", {
			...BODY,
			routes: [{ key: "a", conditions: [], variant: "x" }],
		});
		expect(none.status).toBe(400);
		expect((await p.call("POST", "/v0/routers", { ...BODY, holdout_percentage: 0 })).status).toBe(
			400,
		);
		// Refused by the store, its flag's key taken: the holdout made for it goes with it.
		await p.makeFlag("router-search-ads", {
			version: 2,
			return_type: "boolean",
			default_value: false,
			rules: [],
		});
		const taken = await p.call("POST", "/v0/routers", BODY);
		expect(taken.status).toBe(400);
		expect(taken.body.attr).toBe("feature_flag_key");
		const holdouts = await p.call("GET", "/v0/experiment_holdouts");
		expect(holdouts.body.experiment_holdouts).toEqual([]);
	});

	it("carries cookieless visitors' routes in links where asked, a change too, and refuses anything else", async () => {
		const p = project({ now: new Date(START).toISOString() });
		const plain = await p.call("POST", "/v0/routers", BODY);
		expect(plain.body.cookieless).toBe("control");
		const made = await p.call("POST", "/v0/routers", {
			...BODY,
			name: "Linked",
			cookieless: "links",
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		expect(made.body.cookieless).toBe("links");
		expect((await p.call("GET", `/v0/experiments/${made.body.id}`)).body.cookieless).toBe("links");
		const changed = await p.call("PATCH", `/v0/routers/${plain.body.id}`, { cookieless: "links" });
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(changed.body.cookieless).toBe("links");
		for (const cookieless of ["visits", "visit_days"]) {
			const refused = await p.call("POST", "/v0/routers", {
				...BODY,
				name: cookieless,
				cookieless,
			});
			expect(refused.status).toBe(400);
		}
		// Never another experiment's.
		const other = await p.call("POST", "/v0/experiments", {
			name: "Plain",
			feature_flag_key: "plain",
			cookieless: "links",
		});
		expect(other.status).toBe(400);
	});

	it("launches, pauses and ends as an experiment, every route at once, and routes each audience against one holdout", async () => {
		const p = project({ now: new Date(START).toISOString() });
		const made = await p.call("POST", "/v0/routers", BODY);
		const id = made.body.id as number;
		expect((await p.action(id, "launch")).status).toBe(200);
		let flag = (await p.flags.get("router-search-ads")) as StoredFlag;
		expect(flag.active).toBe(true);
		let held = 0;
		for (let i = 0; i < 300; i++) {
			const brand = await routed(flag, `v${i}`, "https://shop.example/landing?plv_ag=111");
			const price = await routed(flag, `v${i}`, "https://shop.example/landing?plv_ag=222");
			if (brand?.reason !== "router" || price?.reason !== "router") throw new Error("routed");
			expect(brand.held).toBe(price.held);
			if (brand.held) held++;
		}
		expect(held).toBeGreaterThan(15);
		expect(held).toBeLessThan(50);
		expect((await p.action(id, "pause")).status).toBe(200);
		flag = (await p.flags.get("router-search-ads")) as StoredFlag;
		expect(flag.filters.rules.every((rule) => rule.rule_type === "experiment" && rule.paused)).toBe(
			true,
		);
		expect((await p.call("GET", `/v0/routers/${id}`)).body.status).toBe("paused");
		expect((await p.action(id, "resume")).status).toBe(200);
		// Nothing ships: each audience has its own variant.
		expect((await p.action(id, "ship_variant", { variant_key: "brand_page" })).status).toBe(400);
		expect((await p.action(id, "end", { conclusion: "won" })).status).toBe(200);
	});

	it("adds a route keeping the others' rules, sets every route's rollout, and simulates a request", async () => {
		const p = project({ now: new Date(START).toISOString() });
		const made = await p.call("POST", "/v0/routers", BODY);
		const id = made.body.id as number;
		const before = (made.body.routes as Json[]).map((one) => one.rule_id);
		const changed = await p.call("PATCH", `/v0/routers/${id}`, {
			routes: [
				...ROUTES,
				{
					key: "meta",
					conditions: [{ key: "$request.ad_set", value: "5" }],
					variants: [
						{ key: "brand_page", weight: 50 },
						{ key: "price_page", weight: 50 },
					],
				},
			],
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		const after = (changed.body.routes as Json[]).map((one) => one.rule_id);
		expect(after.slice(0, 2)).toEqual(before);
		expect(after[2]).toEqual(expect.any(String));
		expect((await p.action(id, "launch")).status).toBe(200);
		const rollout = await p.call("POST", `/v0/experiments/${id}/rollout`, {
			rollout_percentage: 40,
		});
		expect(rollout.status, JSON.stringify(rollout.body)).toBe(200);
		expect((await p.call("GET", `/v0/routers/${id}`)).body.rollout_percentage).toBe(40);
		const flag = await p.flagOf("router-search-ads");
		expect(flag.filters.rules.map((rule) => rule.rollout_percentage)).toEqual([40, 40, 40]);
		const simulated = await p.call("POST", `/v0/routers/${id}/simulate`, {
			request: { page: "https://shop.example/landing?plv_as=5&utm_source=meta" },
			distinct_id: "visitor-9",
		});
		expect(simulated.status, JSON.stringify(simulated.body)).toBe(200);
		expect(simulated.body).toMatchObject({
			url_expanded: false,
			route: "meta",
			shares: { not_enrolled: 60, holdout: 4, variants: { brand_page: 18, price_page: 18 } },
		});
		expect((simulated.body.routes as Json[]).map((one) => one.matches)).toEqual([
			false,
			false,
			true,
		]);
		const off = await p.call("POST", `/v0/routers/${id}/simulate`, {
			request: { page: "https://shop.example/pricing?plv_ag=111" },
		});
		expect(off.body).toMatchObject({ url_expanded: true, route: null });
	});
});

describe("an agent and a router", () => {
	it("makes one at the ladder's first rung, and never changes a launched one's routes", async () => {
		const p = project({ now: new Date(START).toISOString() });
		await p.flags.changeProjectSettings({ agent_writes: { approvals: false } }, 0);
		const issued = await p.call("POST", "/v0/tokens", {
			label: "an agent",
			scopes: ["experiment:write", "feature_flag:write", "experiment:read"],
		});
		const agent = issued.body.token as string;
		const made = await p.call("POST", "/v0/routers", BODY, agent);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		expect(made.body.rollout_percentage).toBe(1);
		const id = made.body.id as number;
		expect((await p.action(id, "launch")).status).toBe(200);
		const changed = await p.call(
			"PATCH",
			`/v0/routers/${id}`,
			{ routes: ROUTES.slice(0, 1) },
			agent,
		);
		expect(changed.status).toBe(403);
		expect(changed.body.code).toBe("agent_narrow_only");
	});

	it("never changes how a launched one treats cookieless visitors: `links` routes those its control held", async () => {
		const p = project({ now: new Date(START).toISOString() });
		await p.flags.changeProjectSettings({ agent_writes: { approvals: false } }, 0);
		const issued = await p.call("POST", "/v0/tokens", {
			label: "an agent",
			scopes: ["experiment:write", "feature_flag:write", "experiment:read"],
		});
		const agent = issued.body.token as string;
		const made = await p.call("POST", "/v0/routers", BODY, agent);
		expect(made.body.cookieless).toBe("control");
		const id = made.body.id as number;
		// A draft's is its maker's to set, either way.
		for (const cookieless of ["links", "control"]) {
			const draft = await p.call("PATCH", `/v0/routers/${id}`, { cookieless }, agent);
			expect(draft.status, JSON.stringify(draft.body)).toBe(200);
		}
		expect((await p.action(id, "launch")).status).toBe(200);
		const widened = await p.call("PATCH", `/v0/routers/${id}`, { cookieless: "links" }, agent);
		expect(widened.status).toBe(403);
		expect(widened.body.code).toBe("agent_narrow_only");
		expect(String(widened.body.detail)).toContain("cookieless");
		expect((await p.call("GET", `/v0/routers/${id}`)).body.cookieless).toBe("control");
		// As it is, with the rest of an edit, is no change of it.
		const same = await p.call(
			"PATCH",
			`/v0/routers/${id}`,
			{ cookieless: "control", description: "Mine" },
			agent,
		);
		expect(same.status, JSON.stringify(same.body)).toBe(200);
		// Full access changes it, and the agent then takes it back no more than it gave it.
		expect((await p.call("PATCH", `/v0/routers/${id}`, { cookieless: "links" })).status).toBe(200);
		const narrowed = await p.call("PATCH", `/v0/routers/${id}`, { cookieless: "control" }, agent);
		expect(narrowed.body.code).toBe("agent_narrow_only");
	});
});

describe("a route's power", () => {
	it("is directional where an interval is missing or too wide for the minimum detectable effect", () => {
		const of = (interval: [number, number] | null) => ({
			results: { variant_results: [{ credible_interval: interval }] },
		});
		expect(powerOf(of(null), 10)).toEqual({ directional: true, detectable: null });
		// ±5% at 95%: 7.15% at 80% power, under 10%.
		expect(powerOf(of([-0.05, 0.05]), 10)).toEqual({ directional: false, detectable: 7.15 });
		expect(powerOf(of([-0.2, 0.2]), 10).directional).toBe(true);
		expect(powerOf({}, 10).directional).toBe(true);
	});
});

/** The router's exposures, as Plovent's clients send them, and the buyers. */
function events(rules: { brand: string; price: string }): Made[] {
	const made: Made[] = [];
	const call = (person: string, variant: string, rule: string, at: number, reason = "router") => {
		made.push({
			person,
			distinct_id: person,
			event: "$feature_flag_called",
			at: new Date(at).toISOString(),
			properties: {
				$feature_flag: "router-search-ads",
				$feature_flag_response: true,
				$feature_flag_variant: variant,
				$feature_flag_reason_code: reason,
				$feature_flag_rule_id: rule,
			},
		});
	};
	const buy = (person: string, at: number) =>
		made.push({ person, distinct_id: person, event: "purchase", at: new Date(at).toISOString() });
	for (let i = 0; i < 20; i++) {
		call(`h${i}`, "control", i % 2 === 0 ? rules.brand : rules.price, START + HOUR);
		if (i < 2) buy(`h${i}`, START + 2 * HOUR);
	}
	for (let i = 0; i < 90; i++) {
		call(`b${i}`, "brand_page", rules.brand, START + HOUR);
		if (i < 18) buy(`b${i}`, START + 2 * HOUR);
	}
	for (let i = 0; i < 90; i++) {
		call(`p${i}`, "price_page", rules.price, START + HOUR);
		if (i < 9) buy(`p${i}`, START + 2 * HOUR);
	}
	// A slot experiment's control where the router decides, and a visit landed off its pages: no one's.
	call("x1", "control", "other", START + HOUR, "routed");
	call("x2", "control", "", START + HOUR, "url_expanded");
	return made;
}

describe.skipIf(!hasDuckDb())("a router's lift, through the API", () => {
	it("pools every route against the holdout, and reads each route by its rule, directional where small", async () => {
		const p = project({ now: new Date(START).toISOString() });
		const made = await p.call("POST", "/v0/routers", BODY);
		const id = made.body.id as number;
		const [brand, price] = (made.body.routes as Json[]).map((one) => one.rule_id as string);
		const { engine, done } = madeEngine(events({ brand: brand as string, price: price as string }));
		cleanups.push(done);
		const q = project({
			store: p.flags,
			now: new Date(START).toISOString(),
			options: {
				engine,
				cache: new MemoryQueryCache(),
				build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
			},
		});
		expect((await q.call("GET", `/v0/routers/${id}/results`)).status).toBe(400);
		expect((await q.action(id, "launch")).status).toBe(200);
		q.clock.now = START + 3 * 24 * HOUR;
		const got = await q.call("GET", `/v0/routers/${id}/results`);
		expect(got.status, JSON.stringify(got.body)).toBe(200);
		const pooled = ((got.body.pooled as Json).answer as Json).results as Json;
		expect((pooled.baseline as Json).number_of_samples).toBe(20);
		const routedArm = (pooled.variant_results as Json[])[0] as Json;
		expect(routedArm).toMatchObject({ key: "routed", number_of_samples: 180 });
		expect((routedArm.step_counts as number[])[0]).toBe(27);
		const routes = got.body.routes as Json[];
		expect(routes.map((one) => one.key)).toEqual(["brand", "price"]);
		const brandResults = ((routes[0] as Json).answer as Json).results as Json;
		expect((brandResults.baseline as Json).number_of_samples).toBe(10);
		expect((brandResults.variant_results as Json[])[0]).toMatchObject({
			key: "brand_page",
			number_of_samples: 90,
		});
		// Ten held out a route: far too few to tell 30% at 80% power.
		expect((routes[0] as Json).directional).toBe(true);
	});
});

describe("a router of a slot", () => {
	const HERO = { slot: "hero", v: 1, schema: "s", props: { title: "Brand" } };

	it("routes to the slot experiment's live variants, their values copied, its targets the catalogue's", async () => {
		const p = project({ now: new Date(START).toISOString() });
		const none = await p.call("POST", "/v0/routers", { ...BODY, slot: "hero" });
		expect(none.status).toBe(409);
		const slotted = await p.flags.experiments({
			op: "create",
			fields: {
				type: "slot",
				name: "Hero",
				feature_flag_key: "slot-hero",
				slot: "hero",
				variants: [
					{ key: "control", rollout_percentage: 50, value: { slot: "hero" } },
					{ key: "brand_page", rollout_percentage: 50, value: HERO },
				],
			},
			by: "admin",
			now: START,
		});
		if (!slotted || "refused" in slotted) throw new Error(JSON.stringify(slotted));
		await p.flags.putSlotCatalogue?.({
			format: 1,
			build_id: "b1",
			release: null,
			slots: [],
			routes: { "/landing": ["hero"], "/offers/$id": ["hero"], "/about": ["footer"] },
			uploaded_at: START,
			uploaded_by: "build",
			forced: [],
		});
		const missing = await p.call("POST", "/v0/routers", {
			...BODY,
			slot: "hero",
			targets: undefined,
		});
		expect(missing.status).toBe(400);
		expect(missing.body.detail).toContain("no live variant `price_page`");
		const made = await p.call("POST", "/v0/routers", {
			...BODY,
			slot: "hero",
			targets: undefined,
			routes: [ROUTES[0]].map((route) => ({ ...route, variant: "brand_page" })),
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		expect(made.body).toMatchObject({ slot: "hero", targets: ["/landing", "/offers/$id"] });
		// Launched and widened: its flag serves the slot's variants as a router's, judged as served.
		const id = made.body.id as number;
		expect((await p.action(id, "launch")).status).toBe(200);
		const widened = await p.call("POST", `/v0/experiments/${id}/rollout`, {
			rollout_percentage: 50,
		});
		expect(widened.status, JSON.stringify(widened.body)).toBe(200);
		const flag = await p.flagOf("router-search-ads");
		expect(flag.filters.return_type).toBe("object");
		const rule = flag.filters.rules[0] as Json;
		expect(rule.variants).toEqual([
			{ key: "control", weight: 0, value: { slot: "hero" } },
			{ key: "brand_page", weight: 100, value: HERO },
		]);
		// A second router of the slot, while this one is not ended, is refused.
		expect(
			(
				await p.call("POST", "/v0/routers", {
					...BODY,
					name: "Again",
					slot: "hero",
					routes: [ROUTES[0]].map((route) => ({ ...route, variant: "brand_page" })),
				})
			).status,
		).toBe(409);
		// Its experiment gone, the slot is free for another: the router routing its variants is none.
		const removed = await p.flags.experiments({
			op: "update",
			id: slotted.read.experiment.id,
			fields: { deleted: true },
			now: START,
		});
		if (!removed || "refused" in removed) throw new Error("removed");
		const listed = await p.flags.experiments({ op: "list" });
		const { flags } = await p.flags.list();
		expect(liveSlotVariants(listed.experiments, flags)).toEqual([
			expect.objectContaining({ slot: "hero", variant: "brand_page", router: true }),
		]);
		await expect(checkSlotFree(p.flags, "hero")).resolves.toBeUndefined();
	});
});
