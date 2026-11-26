/**
 * Generative Slots through `handle`, in workerd (API.md §5.52, and the catalogue's route map): a
 * prerendered page had from the static assets with the visitor's slot
 * variant's fragment swapped into its `<plovent-slot>` by `HTMLRewriter`
 * and the same value written into its head; a variant with no fragment shown
 * as the control with nothing written; the swapped page kept by its
 * variants for the next visitor, their own head added; and a slot
 * experiment whose slot the route does not render left out of the page's
 * view and variants.
 */

import { identityCookieName, serializeIdentityCookie } from "@plovent/browser/cookie";
import { localFeed, type StoredFlag } from "@plovent/flags";
import { describe, expect, it } from "vitest";
import {
	handle,
	type PageContext,
	type SlotManifest,
	settle,
	specHashOf,
	variantVector,
} from "../src/index.ts";

const TOKEN = "phc_slots_test";
const BOLD = { slot: "hero", v: 1, schema: "hash", props: { headline: "Ship faster" } };
const CONTROL = { slot: "hero" };
const PRICING = { slot: "pricing", v: 1, schema: "hash", props: { plan: "team" } };

/** A slot experiment on every visitor, its arms weighted so each sees `shown`. */
const slotExperiment = (
	id: number,
	key: string,
	arms: Record<string, unknown>,
	shown: string,
): StoredFlag => ({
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
		return_type: "object",
		default_value: null,
		rules: [
			{
				id: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
				rule_type: "experiment",
				targeting: { properties: [] },
				experiment_id: 100 + id,
				// Its rule names its slot, as a slot experiment's own does: what renders one.
				metadata: { slot: (Object.values(arms)[0] as { slot: string }).slot },
				paused: false,
				rollout_percentage: 100,
				on_rollout_miss: "return_default",
				assignment_algorithm: "sha1_60_v1",
				seed: `seed-${id}`,
				variants: Object.entries(arms).map(([arm, value]) => ({
					key: arm,
					weight: arm === shown ? 100 : 0,
					value: value as never,
				})),
			},
		],
	},
});

const PAGE = (headline: string, spec = "") =>
	`<!doctype html><html><head><title>Landing</title></head><body><main><plovent-slot data-slot="hero" data-spec="${spec}" style="display:contents"><h1>${headline}</h1></plovent-slot></main></body></html>`;

/** The site's options: a deployment whose local feed has `flags`, the build's slots, and static assets counting each fetch. */
async function site(
	name: string,
	flags: StoredFlag[],
	slots: SlotManifest,
	assets: { cacheControl?: string; page?: string } | false = {},
) {
	const feed = localFeed(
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
			id: name,
			timezone: "UTC",
			weekStart: "sunday",
			consent: { required: false, unknown_country: false },
		},
	);
	const fetched: Request[] = [];
	const options = {
		projectToken: TOKEN,
		host: `https://${name}.plovent.example.com`,
		servedPages: false,
		consent: false as const,
		flagsToken: "phx_local",
		slots,
		env:
			assets === false
				? {}
				: {
						ASSETS: {
							fetch: async (request: Request) => {
								fetched.push(request);
								return new Response(assets.page ?? PAGE("Own"), {
									headers: {
										"content-type": "text/html; charset=utf-8",
										"cache-control": assets.cacheControl ?? "public, max-age=0, must-revalidate",
										etag: '"built"',
									},
								});
							},
						},
					},
		fetch: async (input: RequestInfo | URL) => {
			const url = new URL(input instanceof Request ? input.url : input.toString());
			if (url.pathname === "/v0/flags/local") {
				return Response.json(feed, { headers: { etag: `W/"local-${name}"` } });
			}
			return Response.json({ hasFeatureFlags: true });
		},
	};
	// The feed, had behind an earlier page: never waited for.
	await (await handle(at("/warm", "warming-up"), () => new Response("ok"), options)).text();
	await settle();
	return { options, fetched };
}

const at = (path: string, visitor: string, headers: Record<string, string> = {}) =>
	new Request(`https://site.example.com${path}`, {
		headers: {
			accept: "text/html",
			cookie: `${identityCookieName(TOKEN)}=${encodeURIComponent(
				serializeIdentityCookie({ distinctId: visitor, isIdentified: false }),
			)}`,
			"if-none-match": '"built"',
			...headers,
		},
	});

const builtSlots = async (): Promise<SlotManifest> => ({
	format: 1,
	build: "build-1",
	slots: ["hero", "pricing"],
	routes: { "/": ["hero"], "/landing": ["hero"], "/pricing": ["pricing"] },
	pages: {
		"/landing": {
			hero: { [await specHashOf(BOLD)]: [0], [await specHashOf(CONTROL)]: [1] },
		},
	},
	html: ["<h1>Ship faster</h1>", "<h1>Own</h1>"],
	binding: "ASSETS",
});

const notCalled = () => {
	throw new Error("the handler renders no prerendered page");
};

describe("a prerendered page's slots", () => {
	it("is had from the static assets, the visitor's variant's fragment swapped in and its value in the head", async () => {
		const { options, fetched } = await site(
			"slots-swap",
			[slotExperiment(1, "hero-test", { control: CONTROL, bold: BOLD }, "bold")],
			await builtSlots(),
		);
		const response = await handle(at("/landing/", "ada"), notCalled, options);
		const html = await response.text();
		expect(response.status).toBe(200);
		expect(html).toContain(
			`<plovent-slot data-slot="hero" data-spec="${await specHashOf(BOLD)}" style="display:contents"><h1>Ship faster</h1></plovent-slot>`,
		);
		expect(html).not.toContain("<h1>Own</h1>");
		expect(html).toContain(
			`"slots":{"hero":${JSON.stringify({ flag: "hero-test", variant: "bold", value: BOLD })}}`,
		);
		expect(response.headers.get("server-timing")).toContain("slots hero swapped");
		// The whole file asked for, never a 304, and its validators gone with its bytes.
		expect(fetched.at(-1)?.headers.get("if-none-match")).toBeNull();
		expect(response.headers.get("etag")).toBeNull();
		await settle();
	});

	it("swaps in no flag's value naming the slot where its rule is no slot experiment's", async () => {
		const posing = slotExperiment(1, "hero-test", { control: CONTROL, bold: BOLD }, "bold");
		const [rule] = posing.filters.rules;
		const { metadata: _slot, ...plain } = rule as typeof rule & { metadata?: unknown };
		const { options } = await site(
			"slots-posing",
			[{ ...posing, filters: { ...posing.filters, rules: [plain as never] } }],
			await builtSlots(),
		);
		const response = await handle(at("/landing", "ada"), notCalled, options);
		const html = await response.text();
		expect(html).toContain("<h1>Own</h1>");
		expect(html).not.toContain("<h1>Ship faster</h1>");
		expect(html).not.toContain(`"slots":{`);
		await settle();
	});

	it("writes the control's value for a visitor in the control, its markup the page's own, so its exposure is counted", async () => {
		const { options } = await site(
			"slots-control",
			[slotExperiment(1, "hero-test", { control: CONTROL, bold: BOLD }, "control")],
			await builtSlots(),
		);
		const response = await handle(at("/landing", "grace"), notCalled, options);
		const html = await response.text();
		expect(html).toContain(`data-spec="${await specHashOf(CONTROL)}"`);
		expect(html).toContain("<h1>Own</h1>");
		expect(html).toContain(`"slots":{"hero":{"flag":"hero-test","variant":"control"`);
		await settle();
	});

	it("shows the page as built and writes nothing of the slot where its variant has no fragment", async () => {
		const changed = { ...BOLD, props: { headline: "Ship it" } };
		const { options } = await site(
			"slots-missing",
			[slotExperiment(1, "hero-test", { control: CONTROL, bold: changed }, "bold")],
			await builtSlots(),
		);
		const response = await handle(at("/landing", "ada"), notCalled, options);
		const html = await response.text();
		expect(html).toContain(
			'<plovent-slot data-slot="hero" data-spec="" style="display:contents"><h1>Own</h1>',
		);
		expect(html).not.toContain('"slots":');
		expect(response.headers.get("server-timing")).toContain("slots hero slot_fragment_missing");
		await settle();
	});

	it("keeps the swapped page by its variants where its headers let a shared cache keep it, and serves the next visitor it with their own head", async () => {
		// As a site's `_headers` says of its prerendered pages.
		const { options, fetched } = await site(
			"slots-kept",
			[slotExperiment(1, "hero-test", { control: CONTROL, bold: BOLD }, "bold")],
			await builtSlots(),
			{ cacheControl: "public, s-maxage=300" },
		);
		const first = await handle(at("/landing", "ada"), notCalled, options);
		expect(await first.text()).toContain("<h1>Ship faster</h1>");
		expect(first.headers.get("server-timing")).toContain("variant miss");
		await settle();
		const asked = fetched.length;
		const second = await handle(at("/landing", "grace"), notCalled, options);
		const html = await second.text();
		expect(second.headers.get("server-timing")).toContain("variant hit");
		expect(fetched).toHaveLength(asked);
		expect(html).toContain("<h1>Ship faster</h1>");
		expect(html).toContain('"distinctId":"grace"');
		expect(html).toContain('"slots":{"hero":');
		expect(html).not.toContain('"distinctId":"ada"');
		await settle();
	});

	it("keeps nothing where the static assets' own headers make it stale at once, and says nothing of keeping it", async () => {
		// Cloudflare's static assets' default, `public, max-age=0, must-revalidate`: `caches.default`
		// would keep none of it, so a page said kept (`variant miss`) would be had again every time.
		const { options, fetched } = await site(
			"slots-stale",
			[slotExperiment(1, "hero-test", { control: CONTROL, bold: BOLD }, "bold")],
			await builtSlots(),
		);
		// A deploy of its own, so no page an earlier test kept is this one's.
		const deployed = { ...options, buildId: "stale-build" };
		for (const visitor of ["ada", "grace"]) {
			const asked = fetched.length;
			const response = await handle(at("/landing", visitor), notCalled, deployed);
			expect(await response.text()).toContain("<h1>Ship faster</h1>");
			expect(response.headers.get("server-timing")).not.toContain("variant");
			expect(fetched).toHaveLength(asked + 1);
			await settle();
		}
	});

	it("is the handler's page where the Worker has no static assets binding", async () => {
		const { options } = await site(
			"slots-unbound",
			[slotExperiment(1, "hero-test", { control: CONTROL, bold: BOLD }, "bold")],
			await builtSlots(),
			false,
		);
		const response = await handle(
			// A query of its own: no page an earlier test kept.
			at("/landing?unbound", "ada"),
			() => new Response(PAGE("Rendered"), { headers: { "content-type": "text/html" } }),
			options,
		);
		const html = await response.text();
		expect(html).toContain("<h1>Rendered</h1>");
		expect(html).not.toContain('"slots":');
		await settle();
	});
});

describe("the route map", () => {
	it("leaves a slot experiment out of the view and variants of a page whose route does not render its slot", async () => {
		const { options } = await site(
			"slots-routes",
			[
				slotExperiment(1, "hero-test", { control: CONTROL, bold: BOLD }, "bold"),
				slotExperiment(2, "pricing-test", { control: { slot: "pricing" }, team: PRICING }, "team"),
			],
			await builtSlots(),
		);
		const seen: Array<{ variants: PageContext["variants"]; vector: string; view: string[] }> = [];
		const handler = async (page: PageContext) => {
			seen.push({
				variants: page.variants,
				vector: page.vector,
				view: Object.keys((await page.view())?.experiments ?? {}).sort(),
			});
			return new Response("<html><body>page</body></html>", {
				headers: { "content-type": "text/html", "cache-control": "private" },
			});
		};
		for (const path of ["/", "/pricing", "/privacy"]) {
			await (await handle(at(path, "ada"), handler, options)).text();
		}
		expect(seen).toEqual([
			{
				variants: { "hero-test": "bold" },
				vector: variantVector({ "hero-test": "bold" }),
				view: ["hero-test"],
			},
			{
				variants: { "pricing-test": "team" },
				vector: variantVector({ "pricing-test": "team" }),
				view: ["pricing-test"],
			},
			{ variants: {}, vector: "", view: [] },
		]);
		// Without the build's slots, every experiment on every page, as before.
		await (await handle(at("/privacy", "ada"), handler, { ...options, slots: null })).text();
		expect(seen.at(-1)?.view).toEqual(["hero-test", "pricing-test"]);
		await settle();
	});

	it("gives a slot in a layout route the pages within it, and reads paths below the router's base", async () => {
		const { options } = await site(
			"slots-layouts",
			[slotExperiment(1, "hero-test", { control: CONTROL, bold: BOLD }, "bold")],
			{
				...(await builtSlots()),
				base: "/app",
				routes: { "/_auth": ["hero"], "/pricing": ["pricing"] },
			},
		);
		const views: string[][] = [];
		const handler = async (page: PageContext) => {
			views.push(Object.keys((await page.view())?.experiments ?? {}));
			return new Response("<html><body>page</body></html>", {
				headers: { "content-type": "text/html", "cache-control": "private" },
			});
		};
		for (const path of ["/app/dashboard", "/app/settings/profile"]) {
			await (await handle(at(path, "ada"), handler, options)).text();
		}
		expect(views).toEqual([["hero-test"], ["hero-test"]]);
		await settle();
	});
});

describe("nested slots and the router's base", () => {
	const NEW = { slot: "badge", v: 1, schema: "hash", props: { text: "New" } };
	const NESTED_PAGE = `<!doctype html><html><head><title>Landing</title></head><body><plovent-slot data-slot="hero" data-spec="" style="display:contents"><h1>Own</h1><plovent-slot data-slot="badge" data-spec="" style="display:contents">own badge</plovent-slot></plovent-slot><plovent-slot data-slot="badge" data-spec="" style="display:contents">own badge 2</plovent-slot></body></html>`;

	const nestedSlots = async (): Promise<SlotManifest> => ({
		format: 1,
		build: "build-nested",
		slots: ["hero", "badge"],
		routes: { "/landing": ["hero", "badge"] },
		pages: {
			"/landing": {
				hero: { [await specHashOf(BOLD)]: [0], [await specHashOf(CONTROL)]: [1] },
				badge: { [await specHashOf(NEW)]: [2, 3], [await specHashOf({ slot: "badge" })]: [4, 5] },
			},
		},
		html: [
			'<h1>Ship faster</h1><plovent-slot data-slot="badge" data-spec="" style="display:contents">own badge</plovent-slot>',
			'<h1>Own</h1><plovent-slot data-slot="badge" data-spec="" style="display:contents">own badge</plovent-slot>',
			"New badge",
			"New badge 2",
			"own badge",
			"own badge 2",
		],
		nested: { "/landing": { badge: ["hero"] } },
		binding: "ASSETS",
	});

	it("shows a slot within a swapped one as built everywhere on the page, and writes nothing of it into the head", async () => {
		const { options } = await site(
			"slots-nested",
			[
				slotExperiment(1, "hero-test", { control: CONTROL, bold: BOLD }, "bold"),
				slotExperiment(2, "badge-test", { control: { slot: "badge" }, new: NEW }, "new"),
			],
			await nestedSlots(),
			{ page: NESTED_PAGE },
		);
		const response = await handle(at("/landing", "ada"), notCalled, options);
		const html = await response.text();
		expect(html).toContain("<h1>Ship faster</h1>");
		expect(html).toContain(">own badge</plovent-slot>");
		expect(html).toContain(">own badge 2</plovent-slot>");
		expect(html).not.toContain("New badge");
		expect(html).toContain(
			`"slots":{"hero":${JSON.stringify({ flag: "hero-test", variant: "bold", value: BOLD })}}`,
		);
		expect(response.headers.get("server-timing")).toContain("slots hero swapped badge slot_nested");
		await settle();
	});

	it("swaps a slot within another where that one is not swapped", async () => {
		const { options } = await site(
			"slots-nested-alone",
			[slotExperiment(2, "badge-test", { control: { slot: "badge" }, new: NEW }, "new")],
			await nestedSlots(),
			{ page: NESTED_PAGE },
		);
		const html = await (await handle(at("/landing", "ada"), notCalled, options)).text();
		expect(html).toContain("<h1>Own</h1>");
		expect(html).toContain(">New badge</plovent-slot>");
		expect(html).toContain(">New badge 2</plovent-slot>");
		expect(html).toContain('"slots":{"badge":');
		await settle();
	});

	it("finds a page the framework wrote without the router's base, and has it from the static assets at its file's path", async () => {
		const { options, fetched } = await site(
			"slots-base",
			[slotExperiment(1, "hero-test", { control: CONTROL, bold: BOLD }, "bold")],
			{ ...(await builtSlots()), base: "/docs" },
		);
		const response = await handle(at("/docs/landing/", "ada"), notCalled, options);
		const html = await response.text();
		expect(new URL(fetched.at(-1)?.url ?? "").pathname).toBe("/landing");
		expect(html).toContain("<h1>Ship faster</h1>");
		expect(html).toContain('"slots":{"hero":');
		await settle();
	});
});
