/**
 * Generative Slots at the edge (`slots.ts`): the build's route map read as
 * the catalogue writes routes (TanStack Start's and Astro's), the slot
 * experiments a route cannot show left out of its view, vector and page
 * count, and a prerendered page's swaps chosen by the spec hash of the value
 * its view shows, with the deployment's and the page's own hash.
 */

import { createHash } from "node:crypto";
import { localFeed, type StoredFlag } from "@plovent/flags";
import { describe, expect, it } from "vitest";
import { MAX_VARIANT_PAGES, withinVectorCap } from "./index.ts";
import { pagesOf, shownExperiments } from "./local.ts";
import {
	canonicalJson,
	offRouteFlags,
	pagePath,
	prerenderedPage,
	readSlotManifest,
	routeMatches,
	routeSlots,
	type SlotManifest,
	shownSlots,
	slotFlags,
	slotSwaps,
	specHashOf,
} from "./slots.ts";

/** An experiment on every visitor whose arms' values are `values`, by arm. */
const experiment = (id: number, key: string, values: Record<string, unknown>): StoredFlag => ({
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
	filters: {
		version: 2,
		return_type: "string",
		default_value: null,
		rules: [
			{
				id: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
				rule_type: "experiment",
				targeting: { properties: [] },
				experiment_id: 100 + id,
				paused: false,
				rollout_percentage: 100,
				on_rollout_miss: "return_default",
				assignment_algorithm: "sha1_60_v1",
				seed: `seed-${id}`,
				variants: Object.entries(values).map(([key, value], index) => ({
					key,
					weight: index === 0 ? 100 : 0,
					value: value as never,
				})),
			},
		],
	},
});

/** A slot experiment on `slot`: its control `{ slot }` and one test variant. */
const slotExperiment = (id: number, key: string, slot: string) =>
	experiment(id, key, {
		control: { slot },
		bold: { slot, v: 1, schema: "s", props: { headline: key } },
	});

const feedOf = (flags: StoredFlag[]) =>
	localFeed(
		{
			flags,
			groupTypes: {},
			cookielessExperiments: Object.fromEntries(
				flags.map((flag) => [
					String(100 + flag.id),
					{ mode: "control" as const, control: "control" },
				]),
			),
		},
		{
			id: "p",
			timezone: "UTC",
			weekStart: "sunday",
			consent: { required: false, unknown_country: false },
		},
	);

const manifest = (more: Partial<SlotManifest> = {}): SlotManifest => ({
	format: 1,
	build: "b",
	slots: ["hero", "footer", "pricing", "loose"],
	routes: {
		"/": ["hero"],
		"/landing": ["hero"],
		"/pricing": ["pricing"],
		"/posts/$id": ["pricing"],
		"/blog/[slug]": ["pricing"],
		"*": ["footer"],
	},
	pages: {},
	html: [],
	...more,
});

describe("the route map", () => {
	it("reads a catalogue's routes as TanStack Start and Astro write them", () => {
		expect(routeMatches("/", "/")).toBe(true);
		expect(routeMatches("/", "/landing")).toBe(false);
		expect(routeMatches("/landing", "/landing/")).toBe(true);
		expect(routeMatches("/landing", "/landing/index.html")).toBe(true);
		expect(routeMatches("/posts/$id", "/posts/42")).toBe(true);
		expect(routeMatches("/posts/$id", "/posts")).toBe(false);
		expect(routeMatches("/posts/$id", "/posts/42/edit")).toBe(false);
		expect(routeMatches("/blog/[slug]", "/blog/hello")).toBe(true);
		expect(routeMatches("/docs/$", "/docs/a/b")).toBe(true);
		expect(routeMatches("/[...rest]", "/anything/at/all")).toBe(true);
		expect(routeMatches("*", "/x")).toBe(true);
		expect(routeMatches("/caf%C3%A9", "/café")).toBe(false);
		expect(routeMatches("/café", "/caf%C3%A9")).toBe(true);
		// Written in a way not read here: taken to be any page, so no slot is left out of one.
		expect(routeMatches("/(group)/{-$lang}/about", "/x")).toBe(true);
	});

	it("gives a page its route's slots, the root's, and every slot the catalogue routes nowhere", () => {
		expect([...routeSlots(manifest(), "/")].sort()).toEqual(["footer", "hero", "loose"]);
		expect([...routeSlots(manifest(), "/posts/7")].sort()).toEqual(["footer", "loose", "pricing"]);
		expect([...routeSlots(manifest(), "/privacy")].sort()).toEqual(["footer", "loose"]);
	});

	it("knows a slot experiment by the slot its variants name, and leaves out those of slots elsewhere", () => {
		const flags = [
			slotExperiment(1, "hero-test", "hero"),
			slotExperiment(2, "pricing-test", "pricing"),
			slotExperiment(3, "footer-test", "footer"),
			slotExperiment(4, "loose-test", "loose"),
			// A slot the catalogue does not hold: on any page, as before.
			slotExperiment(5, "stray-test", "stray"),
			// A code branch's experiment: no slot's.
			experiment(6, "cta-test", { control: "control", test: "test" }),
			// Variants naming two slots: no one slot's.
			experiment(7, "mixed-test", { control: { slot: "hero" }, other: { slot: "pricing" } }),
		];
		const feed = feedOf(flags);
		expect(Object.fromEntries(slotFlags(feed))).toEqual({
			"hero-test": "hero",
			"pricing-test": "pricing",
			"footer-test": "footer",
			"loose-test": "loose",
			"stray-test": "stray",
		});
		expect([...offRouteFlags(feed, manifest(), "/")].sort()).toEqual(["pricing-test"]);
		expect([...offRouteFlags(feed, manifest(), "/privacy")].sort()).toEqual([
			"hero-test",
			"pricing-test",
		]);
		expect([...offRouteFlags(feed, manifest(), "/posts/1")]).toEqual(["hero-test"]);
		// The page's view shows the route's own and every other experiment, as before.
		const shown = shownExperiments(
			feed,
			{},
			undefined,
			offRouteFlags(feed, manifest(), "/privacy"),
		);
		expect(Object.keys(shown).sort()).toEqual([
			"cta-test",
			"footer-test",
			"loose-test",
			"mixed-test",
			"stray-test",
		]);
	});

	it("counts a route's pages by its own experiments, so slot experiments elsewhere put none over the cap", () => {
		// Five slots on five pages, each its own two-armed experiment, and one on every page.
		const keys = ["a", "b", "c", "d", "e"];
		const flags = [
			...keys.map((key, index) => slotExperiment(index + 1, `${key}-test`, key)),
			experiment(9, "cta-test", { control: "control", test: "test" }),
		];
		const feed = feedOf(flags);
		const routed = manifest({
			slots: keys,
			routes: Object.fromEntries(keys.map((key) => [`/${key}`, [key]])),
		});
		// Every experiment on every page: 2^6 pages, past the cap.
		expect(pagesOf(feed)).toBe(64);
		expect(pagesOf(feed) - 1).toBeGreaterThan(MAX_VARIANT_PAGES);
		expect(withinVectorCap(feed)).toBe(false);
		// A route's own: its slot's and the code branch's, four pages.
		const skip = offRouteFlags(feed, routed, "/c");
		expect(pagesOf(feed, undefined, skip)).toBe(4);
		expect(withinVectorCap(feed, undefined, skip)).toBe(true);
	});
});

describe("a prerendered page's slots", () => {
	const BOLD = { slot: "hero", v: 1, schema: "s", props: { headline: "Ship" } };
	/** A value's spec hash as `@plovent/vite/slots`' `hashOf` and the deployment make it. */
	const hashOf = (value: unknown) =>
		createHash("sha256").update(canonicalJson(value)).digest("hex");
	const CONTROL = { slot: "hero" };

	it("hash a value as the page and the deployment do: SHA-256 of its canonical JSON", async () => {
		for (const value of [BOLD, CONTROL, { b: [1, { d: undefined, c: "é" }], a: null }, "x", 1]) {
			expect(await specHashOf(value)).toBe(hashOf(value));
		}
		// Keys sorted at every depth, undefined left out, as `@plovent/flags`' `canonical` writes it.
		expect(canonicalJson({ b: [1, undefined], a: { d: "é", c: undefined } })).toBe(
			'{"a":{"d":"é"},"b":[1,null]}',
		);
	});

	it("are found by the page's path, as the static assets serve it", () => {
		const built = manifest({ pages: { "/landing": { hero: {} } } });
		for (const path of ["/landing", "/landing/", "/landing/index.html", "/landing.html"]) {
			expect(pagePath(path)).toBe("/landing");
			expect(prerenderedPage(built, path)).toEqual({ hero: {} });
		}
		expect(prerenderedPage(built, "/")).toBeUndefined();
		expect(prerenderedPage(undefined, "/landing")).toBeUndefined();
		expect(pagePath("/")).toBe("/");
		expect(pagePath("/index.html")).toBe("/");
	});

	it("swap in the fragment of the value the view shows, the control's too, and miss a value the build did not render", async () => {
		const built = manifest({
			pages: {
				"/landing": {
					hero: { [hashOf(BOLD)]: [0, 1], [hashOf(CONTROL)]: [2, 2] },
					footer: {},
				},
			},
			html: ["<h1>Ship</h1>", "<h2>Ship</h2>", "<h1>Own</h1>"],
		});
		const shown = await slotSwaps(
			{
				"hero-test": { variant: "bold", value: BOLD },
				"cta-test": { variant: "test", value: "test" },
			},
			built,
			"/landing/",
		);
		expect(shown).toEqual({
			swaps: [
				{
					slot: "hero",
					flag: "hero-test",
					variant: "bold",
					value: BOLD,
					spec: hashOf(BOLD),
					fragments: ["<h1>Ship</h1>", "<h2>Ship</h2>"],
				},
			],
			missing: [],
		});
		expect(shownSlots(shown.swaps)).toEqual({
			hero: { flag: "hero-test", variant: "bold", value: BOLD },
		});
		const control = await slotSwaps(
			{ "hero-test": { variant: "control", value: CONTROL } },
			built,
			"/landing",
		);
		expect(control.swaps.map((one) => one.fragments)).toEqual([["<h1>Own</h1>", "<h1>Own</h1>"]]);
		// Changed since the build, or refused by its schema there: no fragment, the control shown.
		const changed = { ...BOLD, props: { headline: "Ship it" } };
		expect(
			await slotSwaps({ "hero-test": { variant: "bold", value: changed } }, built, "/landing"),
		).toEqual({ swaps: [], missing: ["hero"] });
		// No experiment on the page's slots, and no prerendered page: nothing.
		expect(await slotSwaps({}, built, "/landing")).toEqual({ swaps: [], missing: [] });
		expect(
			await slotSwaps({ "hero-test": { variant: "bold", value: BOLD } }, built, "/elsewhere"),
		).toEqual({ swaps: [], missing: [] });
		// A fragment for some places of the slot and not all: no variant's page.
		const half = manifest({
			pages: { "/landing": { hero: { [hashOf(BOLD)]: [0, 9] } } },
			html: ["x"],
		});
		expect(
			(await slotSwaps({ "hero-test": { variant: "bold", value: BOLD } }, half, "/landing"))
				.missing,
		).toEqual(["hero"]);
	});

	it("read only a manifest of the format this knows", () => {
		expect(readSlotManifest(manifest())).toEqual(manifest());
		expect(readSlotManifest(null)).toBeUndefined();
		expect(readSlotManifest({ ...manifest(), format: 2 })).toBeUndefined();
		expect(readSlotManifest({ ...manifest(), pages: [] })).toBeUndefined();
	});
});
