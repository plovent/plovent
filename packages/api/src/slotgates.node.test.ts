// A slot variant proposed and gated (API.md §5.52, the internal plan's
// B3): its props checked against the slot's schema before anything is
// written; its page rendered at two viewports against the control through
// preview links, in a real Chromium standing in for Browser Run, on a fake
// site whose Worker shows previews as `@plovent/worker` does; axe, overflow
// and layout shift compared with the control's; screenshots kept and served
// on the deployment's origin; and the draft's checks read at its launch and
// carried by its change request. Done when a variant that overflows on a
// phone, or breaks contrast, is a failed check on the draft, not a live page.
// The render runs apart from the proposal, as a job (`slotrenders.ts`): the
// proposal answers at once with its checks pending, and `render()` here
// runs the jobs started, as a Workflow's steps would, retries and all.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { MemoryFlagStore, PENDING_RENDER_MS, previewKeyFor, readPreview } from "@plovent/flags";
import { LOCAL_CATALOG } from "@plovent/query";
import { type Made, madeEngine } from "@plovent/query/made";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { ACME_PACK } from "../../schema/src/brand/brand.fixture.ts";
import { type Json, libraryProject } from "./library.fixture.ts";
import { screenshotAnswer } from "./proposals.ts";
import {
	axeCheck,
	clsCheck,
	newViolations,
	overflowCheck,
	pageFor,
	type ArmMeasure,
	type ScreenshotStore,
	type SlotBrowser,
	type SlotGateOptions,
	slotCheckSettingsOf,
} from "./slotgates.ts";
import { clsOf, SCRIPTS } from "./slotmeasure.ts";
import { type RenderSteps, runSlotRender, type SlotRenderParams } from "./slotrenders.ts";

const require = createRequire(import.meta.url);
const AXE = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");

const NOW = "2026-11-14T12:00:00Z";
const HOST = "shop.example.com";
const PAGE = `https://${HOST}/`;
const DEPLOYMENT_KEY = new Uint8Array(32).fill(7);
const DAY = 86_400_000;

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}
const hasChromium = (() => {
	try {
		return existsSync(chromium.executablePath());
	} catch {
		return false;
	}
})();

// ---------------------------------------------------------------------------
// The site: a hero slot whose props a preview's variant sets.

const canonical = (value: unknown): string => {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (typeof value === "object" && value !== null) {
		const object = value as Json;
		return `{${Object.keys(object)
			.filter((key) => object[key] !== undefined)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value ?? null);
};
const sha256 = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");

const HERO_SCHEMA: Json = {
	$schema: "https://json-schema.org/draft/2020-12/schema",
	type: "object",
	properties: {
		headline: { type: "string", maxLength: 80 },
		tone: { type: "string", enum: ["default", "faint"] },
		banner: { type: "boolean" },
		price: { type: "string" },
	},
	required: ["headline"],
};

const CATALOGUE = {
	format: 1,
	build_id: "build-1",
	release: { name: "shop", version: "abc123" },
	slots: [
		{
			key: "hero",
			version: 1,
			schema: HERO_SCHEMA,
			schema_hash: sha256(HERO_SCHEMA),
			locked: ["price"],
			migrate: false,
			file: "src/hero.tsx",
			line: 4,
			routes: ["/"],
		},
	],
	routes: { "/": ["hero"] },
};

const CONTROL = { headline: "Ship on Friday", tone: "default", banner: false };

const escape = (text: string) =>
	text.replace(
		/[&<>"]/gu,
		(c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c,
	);

/** The page, as the site renders it with a slot's props. */
function pageHtml(props: Json): string {
	const headline = escape(String(props.headline ?? CONTROL.headline));
	const tone = props.tone === "faint" ? "faint" : "default";
	return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Shop</title>
<style>
body{margin:0;font:16px/1.5 system-ui,sans-serif;color:#111;background:#fff}
main{padding:16px}
h1{font-size:40px;line-height:1.2;margin:0 0 12px}
h1.faint{color:#d4d4d4}
a.cta{display:inline-block;padding:8px 16px;background:#1d4ed8;color:#fff;text-decoration:none}
.banner{height:320px;background:#fde68a}
</style></head><body><main>
<div data-plovent-slot="hero" style="display:contents"><section><h1 class="${tone}">${headline}</h1><a class="cta" href="/start">Start free</a></section></div>
<p>Everything else on the page stays where it is.</p>
</main><script>navigator.sendBeacon("/e/", "{}");fetch("https://evil.example.org/x").catch(()=>{})</script>${
		props.banner === true
			? `<script>addEventListener("DOMContentLoaded",()=>setTimeout(()=>{const d=document.createElement("div");d.className="banner";document.body.prepend(d)},150))</script>`
			: ""
	}</body></html>`;
}

/**
 * The site's Worker, as `@plovent/worker` shows a preview: the token in the
 * `plovent_preview` cookie checked with the project's preview key, its
 * flag's variant's props rendered, and `Server-Timing` saying so.
 */
function site(flags: MemoryFlagStore, now: () => number, worker = true) {
	const asked: { url: string; method: string }[] = [];
	const answer = async (request: Request): Promise<Response> => {
		asked.push({ url: request.url, method: request.method });
		const url = new URL(request.url);
		if (url.pathname !== "/") return new Response("not here", { status: 404 });
		const token = /(?:^|;\s*)plovent_preview=([^;]+)/u.exec(
			request.headers.get("cookie") ?? "",
		)?.[1];
		let props: Json = CONTROL;
		let said = "none";
		if (token) {
			const key = await previewKeyFor(DEPLOYMENT_KEY, "test");
			const grant = await readPreview(key, "test", decodeURIComponent(token), now());
			if (typeof grant === "string") said = grant;
			else {
				const flag = await flags.get(grant.flag);
				const rule = flag?.filters.rules.find((one) => one.rule_type === "experiment") as
					| { variants: { key: string; value: unknown }[] }
					| undefined;
				const variant = rule?.variants.find((one) => one.key === grant.variant);
				said = variant ? "shown" : "invalid";
				const value = (variant?.value ?? {}) as Json;
				props = { ...CONTROL, ...(value.props as Json | undefined) };
			}
		}
		return new Response(pageHtml(props), {
			headers: {
				"content-type": "text/html; charset=utf-8",
				...(worker
					? { "server-timing": `plovent;dur=1.0;desc="flags local, preview ${said}"` }
					: {}),
			},
		});
	};
	return { answer, asked };
}

/** Screenshots kept in memory, as the deployment's R2 bucket keeps them. */
function memoryScreenshots(): ScreenshotStore & { kept: Map<string, Uint8Array> } {
	const kept = new Map<string, Uint8Array>();
	return {
		kept,
		put: async (key, bytes) => {
			kept.set(key, bytes);
		},
		get: async (key) => {
			const bytes = kept.get(key);
			return bytes ? { body: bytes, contentType: "image/png" } : null;
		},
	};
}

/**
 * A real Chromium standing in for Browser Run, its pages' requests to the
 * site answered by the fake Worker, and every request the gates refuse
 * recorded. What else a page asks for is refused, as nothing else is here.
 */
function localBrowser(
	browser: () => Browser,
	answer: (request: Request) => Promise<Response>,
): SlotBrowser & { opened: string[][]; refused: { url: string; method: string }[] } {
	const opened: string[][] = [];
	const refused: { url: string; method: string }[] = [];
	return {
		opened,
		refused,
		async open({ hosts }) {
			opened.push([...hosts]);
			const contexts: { close(): Promise<void> }[] = [];
			return {
				async page() {
					let context: BrowserContext | null = null;
					let page: Page | null = null;
					return {
						async load(url, given) {
							context = await browser().newContext({
								viewport: { width: given.viewport.width, height: given.viewport.height },
								isMobile: given.viewport.mobile,
								hasTouch: given.viewport.mobile,
								deviceScaleFactor: 1,
								userAgent: given.agent,
							});
							contexts.push(context);
							await context.addCookies([
								{ name: given.cookie.name, value: given.cookie.value, url: new URL(url).origin },
							]);
							const opened = await context.newPage();
							page = opened;
							await opened.route("**/*", async (route) => {
								const request = route.request();
								const navigation =
									request.isNavigationRequest() && request.frame() === opened.mainFrame();
								if (!given.allows({ url: request.url(), method: request.method(), navigation })) {
									refused.push({ url: request.url(), method: request.method() });
									await route.abort();
									return;
								}
								if (new URL(request.url()).host !== HOST) {
									await route.abort();
									return;
								}
								const answered = await answer(
									new Request(request.url(), { headers: await request.allHeaders() }),
								);
								await route.fulfill({
									status: answered.status,
									headers: Object.fromEntries(answered.headers),
									body: Buffer.from(await answered.arrayBuffer()),
								});
							});
							const response = await opened.goto(url, {
								waitUntil: "load",
								timeout: given.timeoutMs,
							});
							return {
								status: response?.status() ?? null,
								serverTiming: (await response?.allHeaders())?.["server-timing"] ?? null,
							};
						},
						evaluate: (script) => (page as Page | null)?.evaluate(script) ?? Promise.resolve(null),
						screenshot: async (clip) =>
							new Uint8Array(
								await (page as unknown as Page).screenshot({
									type: "png",
									...(clip ? { clip } : {}),
								}),
							),
						close: async () => {
							await context?.close();
						},
					};
				},
				close: async () => {
					await Promise.all(contexts.map((one) => one.close().catch(() => undefined)));
				},
			};
		},
	};
}

/** The project's page views, on the site's host: what the gates read its hosts from. */
function events(now: number): Made[] {
	return Array.from({ length: 50 }, (_, i) => ({
		person: `p${i}`,
		event: "$pageview",
		at: new Date(now - (i % 20) * DAY - 3_600_000).toISOString().replace(/\.\d+Z$/u, ""),
		properties: { $current_url: PAGE, $host: HOST },
	}));
}

const cleanups: (() => void)[] = [];
afterAll(() => {
	for (const done of cleanups) done();
});

/** A project with the hero deployed, its page views on the site's host, and the gates given. */
async function setup(
	given: {
		gates?: (flags: MemoryFlagStore, now: () => number) => SlotGateOptions;
		previewKey?: boolean;
	} = {},
) {
	const flags = new MemoryFlagStore();
	const now = Date.parse(NOW);
	const { engine, done } = madeEngine(events(now));
	cleanups.push(done);
	let clock = (): number => now;
	const gates = given.gates?.(flags, () => clock()) ?? {};
	// Each render started: run by `render()`, as a Workflow instance runs it.
	const started: SlotRenderParams[] = [];
	const p = libraryProject(nodeSql(), {
		at: NOW,
		flags,
		engine,
		build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
		approvalPage: (id, project) =>
			`https://auth.example.com/approve?request=${id}&project=${project}`,
		...(given.previewKey === false ? {} : { previewKey: async () => DEPLOYMENT_KEY }),
		slotGates: gates,
		slotRenders: {
			start: async (params) => {
				// A Workflow's params are plain data.
				started.push(structuredClone(params));
			},
		},
	});
	clock = p.now;
	const uploaded = await p.call("POST", "/v0/slots/catalogue", CATALOGUE);
	expect(uploaded.status, JSON.stringify(uploaded.body)).toBe(200);
	const propose = (body: Json, token?: string) =>
		p.call("POST", "/v0/slots/hero/proposals", { rationale: "test", ...body }, token);
	const agent = async () => {
		const made = await p.call("POST", "/v0/tokens", {
			label: "copy-agent",
			scopes: ["feature_flag:write", "experiment:write", "activity_log:read"],
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		return made.body.token as string;
	};
	/** Each render started and not yet run, run as a Workflow's steps would: each step tried its limit. */
	const render = async () => {
		const attempts: string[] = [];
		const steps: RenderSteps = {
			async do(name, config, run) {
				const limit = (config.retries?.limit ?? 0) + 1;
				let failed: unknown;
				for (let attempt = 1; attempt <= limit; attempt++) {
					attempts.push(name);
					try {
						return await run({ attempt });
					} catch (error) {
						failed = error;
					}
				}
				throw failed;
			},
		};
		for (const params of started.splice(0)) {
			await runSlotRender(
				steps,
				{ store: flags, gates, previewKey: async () => DEPLOYMENT_KEY, now: () => p.now() },
				params,
			);
		}
		return attempts;
	};
	/** A variant's checks as the slot's read answers them now. */
	const checksNow = async (variant = "variant_1") => {
		const slot = (await p.call("GET", "/v0/slots/hero")).body;
		const one = (slot.variants as Json[]).find((each) => each.variant === variant);
		return { checks: one?.checks as Json };
	};
	return { ...p, flags, gates, propose, agent, started, render, checksNow };
}

const checkOf = (answer: Json, id: string) =>
	((answer.checks as Json).checks as Json[]).find((one) => one.id === id) as Json | undefined;

// ---------------------------------------------------------------------------
// Pure: the comparisons and the page's numbers.

describe("CLS as Core Web Vitals counts it", () => {
	it("sums each session window, a second's gap or five seconds ending one, and takes the largest", () => {
		expect(clsOf([])).toBe(0);
		expect(
			clsOf([
				{ startTime: 0, value: 0.05, hadRecentInput: false },
				{ startTime: 500, value: 0.05, hadRecentInput: false },
				// A gap past a second: a window of its own.
				{ startTime: 2000, value: 0.08, hadRecentInput: false },
			]),
		).toBe(0.1);
		// Shifts right after input are not counted.
		expect(clsOf([{ startTime: 0, value: 0.4, hadRecentInput: true }])).toBe(0);
		// No window runs past five seconds, however close its shifts.
		const steady = Array.from({ length: 12 }, (_, i) => ({
			startTime: i * 900,
			value: 0.01,
			hadRecentInput: false,
		}));
		expect(clsOf(steady)).toBe(0.06);
	});
});

const arm = (over: Partial<ArmMeasure>): ArmMeasure => ({
	viewport: "mobile",
	arm: "control",
	failed: null,
	status: 200,
	preview: "shown",
	layout: {
		viewport: { width: 390, height: 844 },
		page_overflow: 0,
		found: true,
		rect: { x: 16, y: 16, width: 358, height: 100 },
		overflowing: [],
	},
	cls: 0,
	axe: [],
	shot: null,
	slot_shot: null,
	ms: 0,
	...over,
});

describe("the comparisons with the control", () => {
	it("counts a violation new where the variant has a node the control lacks", () => {
		const contrast = (targets: string[]) => ({
			id: "color-contrast",
			impact: "serious",
			help: "Elements must meet minimum color contrast ratio thresholds",
			nodes: targets.map((target) => ({ target, html: `<p class="${target}">` })),
		});
		expect(newViolations([contrast(["p.a"])], [contrast(["p.a"])])).toEqual([]);
		expect(newViolations([], [contrast(["h1"])])[0]?.nodes).toEqual([
			{ target: "h1", html: '<p class="h1">' },
		]);
		// A node whose selector moved, its rule's count held, is not new.
		expect(newViolations([contrast(["p:nth-child(2)"])], [contrast(["p:nth-child(3)"])])).toEqual(
			[],
		);
		const pair = (variantAxe: ArmMeasure["axe"]) => ({
			viewport: "mobile" as const,
			control: arm({}),
			variant: arm({ arm: "variant", axe: variantAxe }),
		});
		expect(axeCheck([pair([contrast(["h1"])])]).status).toBe("fail");
		expect(
			axeCheck([pair([{ ...contrast(["h1"]), id: "region", impact: "moderate" }])]).status,
		).toBe("warn");
		expect(axeCheck([pair([])]).status).toBe("pass");
	});

	it("fails a page or slot that overflows where the control does not, and warns where both do", () => {
		const wide = arm({
			arm: "variant",
			layout: {
				viewport: { width: 390, height: 844 },
				page_overflow: 412,
				found: true,
				rect: { x: 16, y: 16, width: 786, height: 48 },
				overflowing: [{ path: "section:1 > h1:1", kind: "clipped", by: 428 }],
			},
		});
		const failed = overflowCheck([{ viewport: "mobile", control: arm({}), variant: wide }]);
		expect(failed.status).toBe("fail");
		expect(failed.detail).toMatch(/scrolls sideways by 412 px at mobile/);
		// The same overflow in the control: the variant made nothing worse.
		const both = overflowCheck([
			{ viewport: "mobile", control: { ...wide, arm: "control" }, variant: wide },
		]);
		expect(both.status).toBe("warn");
	});

	it("fails layout shift a tenth past the control's, and warns past 0.02 or over 0.1", () => {
		const pair = (control: number, variant: number) => [
			{
				viewport: "desktop" as const,
				control: arm({ cls: control }),
				variant: arm({ arm: "variant", cls: variant }),
			},
		];
		expect(clsCheck(pair(0, 0.35)).status).toBe("fail");
		expect(clsCheck(pair(0, 0.05)).status).toBe("warn");
		expect(clsCheck(pair(0.05, 0.12)).status).toBe("warn");
		expect(clsCheck(pair(0.2, 0.21)).status).toBe("pass");
		expect(clsCheck([]).status).toBe("warn");
	});

	it("renders on the page sent, else the slot's first plain route on the busiest host", () => {
		const slot = CATALOGUE.slots[0] as never;
		expect(pageFor(null, slot, new Set([HOST]))).toBe(PAGE);
		expect(pageFor("https://shop.example.com/sale", slot, new Set([HOST]))).toBe(
			"https://shop.example.com/sale",
		);
		expect(
			pageFor(null, { ...(slot as Json), routes: ["*", "/p/$id"] } as never, new Set([HOST])),
		).toBeNull();
		expect(pageFor(null, slot, new Set())).toBeNull();
	});

	it("reads the project's settings, each unset one its default", () => {
		expect(slotCheckSettingsOf(undefined)).toEqual({
			render: true,
			renders_per_day: 50,
			vision: false,
		});
		expect(slotCheckSettingsOf({ renders_per_day: -1, vision: true })).toEqual({
			render: true,
			renders_per_day: 50,
			vision: true,
		});
	});
});

// ---------------------------------------------------------------------------
// The page's scripts, in a real browser.

describe.skipIf(!hasChromium)("the scripts the gates run in a page", () => {
	let browser: Browser;
	beforeAll(async () => {
		browser = await chromium.launch();
	});
	afterAll(async () => {
		await browser?.close();
	});

	const measure = async (html: string, width: number) => {
		const page = await browser.newPage({ viewport: { width, height: 800 } });
		await page.setContent(html);
		const layout = JSON.parse((await page.evaluate(SCRIPTS.layout("hero"))) as string) as Json;
		await page.close();
		return layout;
	};

	it("finds the slot's box through its display: contents wrapper, and what of it overflows", async () => {
		const fits = await measure(pageHtml(CONTROL), 390);
		expect(fits).toMatchObject({ found: true, page_overflow: 0, overflowing: [] });
		expect((fits.rect as Json).width).toBeGreaterThan(100);
		const long = await measure(
			pageHtml({ headline: "Unbelievablyfastcheckoutforeveryoneeverywhereallday" }),
			390,
		);
		expect(long.page_overflow).toBeGreaterThan(100);
		expect(long.overflowing).toContainEqual(
			expect.objectContaining({ path: "section:1 > h1:1", kind: "clipped" }),
		);
		// The same copy fits a desktop.
		expect(
			await measure(
				pageHtml({ headline: "Unbelievablyfastcheckoutforeveryoneeverywhereallday" }),
				1280,
			),
		).toMatchObject({ page_overflow: 0, overflowing: [] });
		expect(await measure("<p>no slot</p>", 390)).toMatchObject({ found: false, rect: null });
	});

	it("counts a late banner's shift, and axe finds the faint headline's contrast", async () => {
		const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
		// Loaded as a page is, not written into one: a written page's shifts are not reported.
		await page.route(PAGE, (route) =>
			route.fulfill({
				contentType: "text/html",
				body: pageHtml({ ...CONTROL, banner: true, tone: "faint" }),
			}),
		);
		await page.goto(PAGE);
		await page.evaluate(SCRIPTS.settle(600));
		const shifts = JSON.parse((await page.evaluate(SCRIPTS.shifts())) as string) as Json;
		expect(shifts.cls).toBeGreaterThan(0.1);
		await page.evaluate(AXE);
		const axe = JSON.parse((await page.evaluate(SCRIPTS.axe())) as string) as Json;
		expect((axe.violations as Json[]).map((one) => one.id)).toContain("color-contrast");
		await page.close();
	});
});

// ---------------------------------------------------------------------------
// Through the API.

describe.skipIf(!hasDuckDb())("a proposal without a browser", () => {
	it("refuses props the schema refuses, or a locked prop, and writes nothing", async () => {
		const p = await setup();
		const long = await p.propose({ props: { headline: "x".repeat(81) } });
		expect(long.status).toBe(400);
		expect(long.body.attr).toBe("props.headline");
		const locked = await p.propose({ props: { headline: "Hi", price: "$1" } });
		expect(locked.status).toBe(400);
		expect(JSON.stringify(locked.body)).toMatch(/Locked/);
		expect((await p.flags.experiments({ op: "list" })).experiments).toEqual([]);
		expect((await p.propose({ props: { headline: "Hi" }, variant: "control" })).status).toBe(400);
		expect(
			(await p.call("POST", "/v0/slots/footer/proposals", { props: {}, rationale: "x" })).status,
		).toBe(404);
	});

	it("writes the draft and warns that nothing was rendered, saying why", async () => {
		const p = await setup();
		const made = await p.propose({ props: { headline: "Ship today" }, rationale: "shorter wins" });
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		expect(made.body).toMatchObject({
			variant: "variant_1",
			value: { slot: "hero", v: 1, props: { headline: "Ship today" } },
			checks: { status: "warn", rendered: false, rationale: "shorter wins" },
		});
		expect((made.body.value as Json).checks).toBe((made.body.checks as Json).id);
		expect(checkOf(made.body, "schema")?.status).toBe("pass");
		expect(checkOf(made.body, "render")).toMatchObject({
			status: "warn",
			detail: expect.stringMatching(/no Browser Run binding/),
		});
		const experiment = made.body.experiment as Json;
		expect(experiment).toMatchObject({ type: "slot", slot: "hero", status: "draft" });
		// A second proposal adds to the same draft; one under its key replaces it.
		const second = await p.propose({ props: { headline: "Ship now" } });
		expect(second.body).toMatchObject({ variant: "variant_2" });
		expect((second.body.experiment as Json).id).toBe(experiment.id);
		const replaced = await p.propose({ props: { headline: "Ship it" }, variant: "variant_1" });
		const variants = (replaced.body.experiment as { parameters?: unknown; variants?: Json[] })
			.variants as Json[];
		expect(variants.map((one) => one.key)).toEqual(["control", "variant_2", "variant_1"]);
		// The slot's read says each variant's checks.
		const slot = (await p.call("GET", "/v0/slots/hero")).body;
		expect((slot.variants as Json[]).map((one) => one.checks)).toEqual([
			expect.objectContaining({ status: "warn", current: true }),
			expect.objectContaining({ status: "warn", current: true }),
		]);
	});

	it("says a site with no Plovent Worker shows no preview, and renders nothing", async () => {
		let opened = 0;
		const p = await setup({
			gates: (flags, now) => ({
				browser: {
					open: async () => {
						opened++;
						throw new Error("never opened");
					},
				},
				fetch: async (url, init) => site(flags, now, false).answer(new Request(url, init)),
			}),
		});
		const made = await p.propose({ props: { headline: "Ship today" } });
		expect(made.status).toBe(202);
		await p.render();
		expect(checkOf(await p.checksNow(), "render")?.detail).toMatch(/no `Server-Timing: plovent/);
		expect(opened).toBe(0);
	});

	it("answers at once with the render's checks pending, holds a limited launch, and settles them at the deadline", async () => {
		let opened = 0;
		const p = await setup({
			gates: (flags, now) => ({
				browser: {
					open: async () => {
						opened++;
						throw new Error("never opened");
					},
				},
				fetch: async (url, init) => site(flags, now).answer(new Request(url, init)),
			}),
		});
		const agent = await p.agent();
		const made = await p.propose({ props: { headline: "Ship today" } }, agent);
		expect(made.status, JSON.stringify(made.body)).toBe(202);
		expect(made.body.checks).toMatchObject({
			status: "pending",
			rendered: true,
			page: PAGE,
			pending_until: new Date(p.now() + PENDING_RENDER_MS).toISOString(),
			settled_at: null,
		});
		for (const id of ["render", "axe", "overflow", "cls", "screenshots"]) {
			expect(checkOf(made.body, id)?.status, id).toBe("pending");
		}
		expect(checkOf(made.body, "schema")?.status).toBe("pass");
		expect(made.body.next).toMatch(/GET \/v0\/slots\/hero/);
		expect(made.body.preview_url).toMatch(/^https:\/\/shop\.example\.com\/\?__plovent_preview=/u);
		// One job started, its params plain data.
		expect(p.started).toEqual([
			expect.objectContaining({
				id: (made.body.checks as Json).id,
				slot: "hero",
				variant: "variant_1",
				page: PAGE,
				hosts: [HOST],
				deadline: p.now() + PENDING_RENDER_MS,
			}),
		]);
		expect((await p.checksNow()).checks).toMatchObject({ status: "pending", current: true });
		// A limited credential's launch waits for the render.
		const id = (made.body.experiment as Json).id;
		const launch = await p.call("POST", `/v0/experiments/${id}/launch`, {}, agent);
		expect(launch.status).toBe(409);
		expect(launch.body).toMatchObject({ code: "slot_checks_failed" });
		expect(launch.body.detail).toMatch(/pending/);
		// Not yet due: still pending a minute before the deadline.
		p.later(PENDING_RENDER_MS - 60_000);
		expect((await p.checksNow()).checks.status).toBe("pending");
		// Past it, whoever reads them settles them as not rendered.
		p.later(60_000);
		const settled = await p.checksNow();
		expect(settled.checks).toMatchObject({ status: "warn", pending_until: null });
		expect(checkOf(settled, "render")).toMatchObject({
			status: "warn",
			detail: expect.stringMatching(/did not finish within 10 minutes/),
		});
		expect((settled.checks.checks as Json[]).filter((one) => one.status === "pending")).toEqual([]);
		// The late job renders nothing and changes nothing.
		await p.render();
		expect(opened).toBe(0);
		expect((await p.checksNow()).checks).toEqual(settled.checks);
		// Settled, a limited launch is no longer held for it (a person decides, as for any generated variant).
		const again = await p.call("POST", `/v0/experiments/${id}/launch`, {}, agent);
		expect(again.status, JSON.stringify(again.body)).toBe(202);
	});

	it("starts no render that could not finish before the deadline", async () => {
		let opened = 0;
		const p = await setup({
			gates: (flags, now) => ({
				browser: {
					open: async () => {
						opened++;
						throw new Error("never opened");
					},
				},
				fetch: async (url, init) => site(flags, now).answer(new Request(url, init)),
			}),
		});
		expect((await p.propose({ props: { headline: "Ship today" } })).status).toBe(202);
		// A queue that ran the job 9.5 minutes late: 90 s of render would pass the deadline.
		p.later(PENDING_RENDER_MS - 30_000);
		await p.render();
		expect(opened).toBe(0);
		const settled = await p.checksNow();
		expect(settled.checks).toMatchObject({ status: "warn", rendered: false });
		expect(checkOf(settled, "render")?.detail).toMatch(/time ran out/);
	});

	it("tries a browser that will not open three times, then warns, and counts a pending render against the day", async () => {
		let opened = 0;
		const p = await setup({
			gates: (flags, now) => ({
				browser: {
					open: async () => {
						opened++;
						throw new Error("429 Too Many Requests");
					},
				},
				fetch: async (url, init) => site(flags, now).answer(new Request(url, init)),
			}),
		});
		await p.call("PATCH", "/v0/project/settings", { slot_checks: { renders_per_day: 1 } });
		const first = await p.propose({ props: { headline: "Ship today" } });
		expect(first.status).toBe(202);
		// The day's one render is held by the pending one.
		const capped = await p.propose({ props: { headline: "Ship now" } });
		expect(capped.status).toBe(201);
		expect(checkOf(capped.body, "render")?.detail).toMatch(/1 renders a day are spent/);
		const job = structuredClone(p.started[0]) as SlotRenderParams;
		const attempts = await p.render();
		expect(attempts.filter((name) => name === "render")).toHaveLength(3);
		expect(opened).toBe(3);
		// The same job run again (a Workflow instance restarted) renders nothing: its checks are final.
		p.started.push(job);
		await p.render();
		expect(opened).toBe(3);
		const settled = await p.checksNow();
		expect(settled.checks).toMatchObject({ status: "warn", rendered: false });
		expect(checkOf(settled, "render")?.detail).toMatch(/could not be opened \(429/);
		expect(checkOf(settled, "axe")).toBeUndefined();
		// Nothing was rendered, so the day's render is free again.
		expect((await p.propose({ props: { headline: "Ship it" } })).status).toBe(202);
	});

	it("renders nothing past the project's renders a day, nor where it turned rendering off", async () => {
		const p = await setup({
			gates: () => ({ browser: { open: async () => Promise.reject(new Error("no")) } }),
		});
		expect(
			(await p.call("PATCH", "/v0/project/settings", { slot_checks: { renders_per_day: 0 } }))
				.status,
		).toBe(200);
		const capped = await p.propose({ props: { headline: "Ship today" } });
		expect(checkOf(capped.body, "render")?.detail).toMatch(/0 renders a day are spent/);
		await p.call("PATCH", "/v0/project/settings", { slot_checks: { render: false } });
		const off = await p.propose({ props: { headline: "Ship now" } });
		expect(checkOf(off.body, "render")?.detail).toMatch(/turned rendering off/);
		// The gates' settings are full access's.
		const agent = await p.agent();
		const refused = await p.call(
			"PATCH",
			"/v0/project/settings",
			{ slot_checks: { render: true } },
			agent,
		);
		expect(refused.status).toBe(403);
	});

	it("lints against the brand pack, stamps its hash, and answers it with the slot", async () => {
		const p = await setup();
		expect((await p.call("PUT", "/v0/brand", ACME_PACK)).status).toBe(200);
		const hash = sha256(ACME_PACK);
		const banned = await p.propose({ props: { headline: "A revolutionary checkout" } });
		expect(banned.status, JSON.stringify(banned.body)).toBe(201);
		expect(checkOf(banned.body, "lint.banned_phrase")?.status).toBe("fail");
		expect((banned.body.checks as Json).status).toBe("fail");
		expect(banned.body.value).toMatchObject({ brand: hash });
		const slot = (await p.call("GET", "/v0/slots/hero")).body;
		expect(slot.brand).toMatchObject({
			hash,
			name: ACME_PACK.name,
			enums: { color: ["color.accent", "color.brand", "color.ink"] },
			voice: { banned: ["revolutionary", "synergy", "world-class"], max_grade: 8 },
		});
		// A second experiment on the slot is refused: one experiment a slot.
		const direct = await p.call("POST", "/v0/experiments", {
			name: "Footer",
			type: "slot",
			slot: "hero",
			feature_flag_key: "hero-direct",
			variants: [
				{ key: "control", rollout_percentage: 50 },
				{ key: "plain", rollout_percentage: 50, props: { headline: "Plain" } },
			],
		});
		// The slot's draft is taken: one experiment a slot.
		expect(direct.status).toBe(409);
	});

	it("refuses a limited credential's launch of a variant whose props changed since its checks", async () => {
		const p = await setup();
		const agent = await p.agent();
		const made = await p.propose({ props: { headline: "Ship today" } }, agent);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const id = (made.body.experiment as Json).id as number;
		const edited = await p.call(
			"PATCH",
			`/v0/experiments/${id}`,
			{
				variants: [
					{ key: "control", rollout_percentage: 50 },
					{
						key: "variant_1",
						rollout_percentage: 50,
						props: { headline: "Something else" },
						checks: (made.body.checks as Json).id,
					},
				],
			},
			agent,
		);
		expect(edited.status, JSON.stringify(edited.body)).toBe(200);
		const launch = await p.call("POST", `/v0/experiments/${id}/launch`, {}, agent);
		expect(launch.status).toBe(409);
		expect(launch.body.detail).toMatch(/props changed since it was checked/);
		const slot = (await p.call("GET", "/v0/slots/hero")).body;
		expect((slot.variants as Json[])[0]?.checks).toMatchObject({ current: false });
	});

	it("refuses a limited credential's launch of a variant never checked", async () => {
		const p = await setup();
		const agent = await p.agent();
		const made = await p.call(
			"POST",
			"/v0/experiments",
			{
				name: "Hero",
				type: "slot",
				slot: "hero",
				feature_flag_key: "hero-direct",
				variants: [
					{ key: "control", rollout_percentage: 50 },
					{ key: "bold", rollout_percentage: 50, props: { headline: "Bold" } },
				],
			},
			agent,
		);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const launch = await p.call("POST", `/v0/experiments/${made.body.id}/launch`, {}, agent);
		expect(launch.status).toBe(409);
		expect(launch.body).toMatchObject({ code: "slot_checks_failed" });
		expect(launch.body.detail).toMatch(/never checked/);
	});
});

describe.skipIf(!hasDuckDb() || !hasChromium)("a proposal rendered in a browser", () => {
	let browser: Browser;
	beforeAll(async () => {
		browser = await chromium.launch();
	});
	afterAll(async () => {
		await browser?.close();
	});

	async function rendered() {
		const shots = memoryScreenshots();
		let fake: ReturnType<typeof site> | null = null;
		let local: ReturnType<typeof localBrowser> | null = null;
		const p = await setup({
			gates: (flags, now) => {
				fake = site(flags, now);
				local = localBrowser(() => browser, fake.answer);
				return {
					browser: local,
					screenshots: shots,
					axe: async () => AXE,
					fetch: async (url, init) =>
						(fake as ReturnType<typeof site>).answer(new Request(url, init)),
					limits: { settleMs: 300 },
				};
			},
		});
		return {
			...p,
			shots,
			fake: fake as unknown as ReturnType<typeof site>,
			local: local as unknown as ReturnType<typeof localBrowser>,
		};
	}

	it("fails a variant that overflows on a phone: a failed check on the draft, never launched", async () => {
		const p = await rendered();
		const made = await p.propose({
			props: { headline: "Unbelievablyfastcheckoutforeveryoneeverywhereallday" },
		});
		expect(made.status, JSON.stringify(made.body)).toBe(202);
		await p.render();
		const settled = await p.checksNow();
		const overflow = checkOf(settled, "overflow");
		expect(overflow?.status).toBe("fail");
		expect(overflow?.detail).toMatch(/at mobile/);
		expect(overflow?.detail).not.toMatch(/at desktop/);
		expect(settled.checks.status).toBe("fail");
		expect(checkOf(settled, "render")?.status).toBe("pass");
		// What the page said is kept apart, as data.
		expect((overflow?.artifacts as Json | undefined)?.page).toBeDefined();
		const id = (made.body.experiment as Json).id;
		const launch = await p.call("POST", `/v0/experiments/${id}/launch`, {});
		expect(launch.status).toBe(409);
		expect(launch.body).toMatchObject({ code: "slot_checks_failed" });
		expect(launch.body.detail).toMatch(/overflow/);
		expect((await p.call("GET", `/v0/experiments/${id}`)).body.status).toBe("draft");
		// The page was held to the site's host, and sent nothing but reads: its beacon refused.
		expect(p.local.opened).toEqual([[HOST]]);
		expect(p.fake.asked.every((one) => one.method === "GET")).toBe(true);
		expect(p.local.refused).toContainEqual({ url: `https://${HOST}/e/`, method: "POST" });
	}, 60_000);

	it("fails a variant that breaks contrast, the page's markup kept as data", async () => {
		const p = await rendered();
		await p.propose({ props: { headline: "Ship today", tone: "faint" } });
		await p.render();
		const settled = await p.checksNow();
		const axe = checkOf(settled, "axe");
		expect(axe?.status).toBe("fail");
		expect(axe?.detail).toMatch(/`color-contrast` \(serious\)/);
		// The detail is Plovent's words: the page's markup is under `artifacts.page` alone.
		expect(axe?.detail).not.toMatch(/<h1/);
		expect(JSON.stringify((axe?.artifacts as Json | undefined)?.page)).toMatch(
			/<h1 class=\\"faint\\">/,
		);
		expect(checkOf(settled, "overflow")?.status).toBe("pass");
	}, 60_000);

	it("fails a variant whose page shifts as it loads", async () => {
		const p = await rendered();
		await p.propose({ props: { headline: "Ship today", banner: true } });
		await p.render();
		expect(checkOf(await p.checksNow(), "cls")?.status).toBe("fail");
	}, 60_000);

	it("passes a good variant, keeps its screenshots on the deployment, and asks a person to launch it with them", async () => {
		const p = await rendered();
		const agent = await p.agent();
		const made = await p.propose(
			{
				props: { headline: "Ship today" },
				rationale: "Shorter headlines won twice",
				evidence_ids: ["insight:abc123"],
			},
			agent,
		);
		expect(made.status, JSON.stringify(made.body)).toBe(202);
		await p.render();
		const settled = await p.checksNow();
		for (const id of ["render", "axe", "overflow", "cls", "screenshots"]) {
			expect(checkOf(settled, id)?.status, id).toBe("pass");
		}
		// The brand pack's lints ran, with no pack: nothing failed.
		const lints = (settled.checks.checks as Json[]).filter((one) =>
			String(one.id).startsWith("lint."),
		);
		expect(lints.length).toBeGreaterThan(0);
		expect(lints.filter((one) => one.status === "fail")).toEqual([]);
		const screenshots = settled.checks.screenshots as Json[];
		expect(screenshots.map((one) => `${one.arm}:${one.viewport}`).sort()).toEqual([
			"control:desktop",
			"control:mobile",
			"variant:desktop",
			"variant:mobile",
		]);
		for (const shot of screenshots) {
			expect(shot.url).toMatch(/^\/v0\/slots\/screenshots\/[0-9a-f]{64}\.png$/u);
			expect(p.shots.kept.has(`slots/test/${shot.key as string}.png`)).toBe(true);
		}
		// Served on the deployment's origin, the project's own.
		const sha = screenshots[0]?.key as string;
		const served = await screenshotAnswer("test", `${sha}.png`, { screenshots: p.shots });
		expect(served.headers.get("content-type")).toBe("image/png");
		expect([...new Uint8Array(await served.arrayBuffer()).slice(0, 4)]).toEqual([
			0x89, 0x50, 0x4e, 0x47,
		]);
		await expect(screenshotAnswer("other", `${sha}.png`, { screenshots: p.shots })).rejects.toThrow(
			/no such screenshot/,
		);
		await expect(screenshotAnswer("test", "../x.png", { screenshots: p.shots })).rejects.toThrow();
		expect(made.body.preview_url).toMatch(/^https:\/\/shop\.example\.com\/\?__plovent_preview=/u);
		// The agent's launch of what it generated waits for a person, the checks carried.
		const id = (made.body.experiment as Json).id;
		const launch = await p.call("POST", `/v0/experiments/${id}/launch`, {}, agent);
		expect(launch.status, JSON.stringify(launch.body)).toBe(202);
		const request = launch.body.request as Json;
		expect(request.refused).toMatchObject({ code: "agent_generated_review" });
		const evidence = request.evidence as Json;
		expect(evidence).toMatchObject({
			generated: true,
			rationale: "variant_1: Shorter headlines won twice",
			diff: {
				against: "control",
				changes: expect.arrayContaining([
					{ path: "/variants/variant_1/props/headline", op: "add", after: "Ship today" },
				]),
			},
		});
		expect(evidence.cites).toContain("insight:abc123");
		expect((evidence.checks as Json[]).map((one) => one.id)).toEqual(
			expect.arrayContaining([
				"slot.variant_1.axe",
				"slot.variant_1.overflow",
				"slot.variant_1.cls",
			]),
		);
		expect(evidence.screenshots).toHaveLength(4);
		expect((evidence.previews as Json[]).map((one) => one.variant).sort()).toEqual([
			"control",
			"variant_1",
		]);
		// A second proposal on the page renders its variant alone: the control's renders are reused.
		const pagesBefore = p.fake.asked.length;
		const second = await p.propose({ props: { headline: "Ship it now" } }, agent);
		expect(second.status).toBe(202);
		// The request waiting on the draft carries the new variant once its checks settle, not before.
		const waiting = async () =>
			(await p.call("GET", `/v0/approvals/${request.id as number}`)).body.evidence as Json;
		expect(((await waiting()).checks as Json[]).map((one) => one.id)).not.toContain(
			"slot.variant_2.axe",
		);
		await p.render();
		const loads = p.fake.asked.slice(pagesBefore).filter((one) => one.url === PAGE);
		// One preflight, and the variant at two viewports.
		expect(loads).toHaveLength(3);
		// Once it settled, the request carries its final checks and screenshots, the first variant's kept.
		const told = await waiting();
		const ids = (told.checks as Json[]).map((one) => one.id);
		expect(ids).toEqual(
			expect.arrayContaining(["slot.variant_1.axe", "slot.variant_2.axe", "slot.variant_2.cls"]),
		);
		expect(
			(told.checks as Json[]).filter((one) => String(one.id).startsWith("slot.variant_2.")),
		).not.toContainEqual(expect.objectContaining({ detail: expect.stringMatching(/Pending/) }));
		expect(ids.some((id) => String(id).startsWith("agent_policy."))).toBe(true);
		expect((told.screenshots as Json[]).filter((one) => one.variant === "variant_2")).toHaveLength(
			2,
		);
		expect(told.screenshots).toHaveLength(8);
	}, 90_000);
});
