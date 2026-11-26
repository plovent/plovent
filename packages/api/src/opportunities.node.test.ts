/**
 * Opportunities (API.md §5.56): an evidence pack over a site's events, its
 * pages ranked, each item's id stable and read again, the ideas scored
 * from factors shown, what a caller may not read left out and said, and a
 * cited id checked when a slot variant is proposed.
 */

import { execFileSync } from "node:child_process";
import { MemoryFlagStore, schemaHash } from "@plovent/flags";
import { LOCAL_CATALOG } from "@plovent/query";
import { type Made, type MadeHeatmap, madeEngine, sessionId } from "@plovent/query/made";
import { afterAll, describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type Json, libraryProject } from "./library.fixture.ts";
import { canonical, elementOf, evidenceId } from "./opportunities.ts";
import { slotEvidence } from "./slotlaunch.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

const NOW = "2026-10-15T12:00:00Z";
const BUY =
	'button.cta.primary:nth-child="1"text="Buy now"attr__class="cta primary";div.hero:nth-child="1"';
const PRICE = 'span.price:nth-child="2"text="$49"';

let sessions = 0;

/** A session viewing `path` on a day, converting or not, and whatever else happened in it. */
function visit(
	path: string,
	day: number,
	options: {
		converts?: boolean;
		rage?: string;
		dead?: string;
		issue?: string;
		utm?: Json;
		next?: string;
	} = {},
): Made[] {
	const n = ++sessions;
	const session = sessionId(n, "2026-10-01");
	const person = `p${n}`;
	const at = (minute: number) =>
		`2026-10-${String(day).padStart(2, "0")} 10:${String(minute).padStart(2, "0")}:00`;
	const props = (p: string) => ({
		$pathname: p,
		$host: "shop.test",
		$current_url: `https://shop.test${p}`,
		$referring_domain: "$direct",
	});
	const out: Made[] = [
		{
			person,
			event: "$pageview",
			at: at(0),
			session,
			properties: { ...props(path), ...options.utm },
		},
	];
	if (options.rage) {
		out.push({
			person,
			event: "$rageclick",
			at: at(1),
			session,
			properties: props(path),
			elements_chain: options.rage,
		});
	}
	if (options.dead) {
		out.push({
			person,
			event: "$dead_click",
			at: at(2),
			session,
			properties: props(path),
			elements_chain: options.dead,
		});
	}
	if (options.issue) {
		out.push({
			person,
			event: "$exception",
			at: at(3),
			session,
			properties: {
				...props(path),
				$exception_issue_id: options.issue,
				$exception_list: [{ type: "TypeError", value: "x".repeat(2100) }],
			},
		});
	}
	if (options.next)
		out.push({ person, event: "$pageview", at: at(4), session, properties: props(options.next) });
	if (options.converts)
		out.push({
			person,
			event: "purchase",
			at: at(5),
			session,
			properties: props(options.next ?? path),
		});
	return out;
}

function site(): Made[] {
	sessions = 0;
	const events: Made[] = [];
	// /pricing: 40 sessions, 2 converting; rage on the buy button in 10, dead clicks on the price in 4, an issue in 3.
	for (let i = 0; i < 40; i++) {
		events.push(
			...visit("/pricing", 1 + (i % 14), {
				converts: i < 2,
				...(i < 10 ? { rage: BUY } : {}),
				...(i >= 10 && i < 14 ? { dead: PRICE } : {}),
				...(i >= 20 && i < 23 ? { issue: "issue-1" } : {}),
				...(i < 8
					? {
							utm: {
								utm_source: "google",
								utm_medium: "cpc",
								utm_campaign: "spring",
								utm_content: "ad-a",
							},
						}
					: {}),
				...(i >= 30 ? { next: "/checkout" } : {}),
			}),
		);
	}
	// /: 60 sessions, 12 converting.
	for (let i = 0; i < 60; i++) events.push(...visit("/", 1 + (i % 14), { converts: i < 12 }));
	// /about: 25 sessions, 1 converting.
	for (let i = 0; i < 25; i++) events.push(...visit("/about", 1 + (i % 14), { converts: i < 1 }));
	// /blog: too few to compare.
	for (let i = 0; i < 5; i++) events.push(...visit("/blog", 2));
	// Before the window: never read.
	events.push(
		...visit("/pricing", 1, { rage: BUY }).map((one) => ({
			...one,
			at: one.at.replace("2026-10-01", "2026-09-20"),
		})),
	);
	return events;
}

/** /pricing's heatmap: its hottest click at 1,200 px down, 10 views, 3 reaching it. */
function heatmaps(): MadeHeatmap[] {
	const point = (type: string, y: number, i: number): MadeHeatmap => ({
		session_id: sessionId(i, "2026-10-01"),
		distinct_id: `p${i}`,
		at: "2026-10-05 10:00:00",
		x: 40,
		y: y / 16,
		scale_factor: 16,
		viewport_width: 80,
		viewport_height: 800 / 16,
		pointer_target_fixed: false,
		current_url: "https://shop.test/pricing",
		type,
	});
	const out: MadeHeatmap[] = [];
	for (let i = 1; i <= 6; i++) out.push(point("click", 1200, i));
	out.push(point("click", 300, 7));
	// Scroll depth: the viewport's top at the view's deepest; its bottom 800 px further.
	for (let i = 1; i <= 7; i++) out.push(point("scrolldepth", 0, i));
	for (let i = 8; i <= 10; i++) out.push(point("scrolldepth", 600, i));
	return out;
}

async function project(flags = new MemoryFlagStore()) {
	const { engine, done } = madeEngine(site(), [], [], heatmaps());
	cleanups.push(done);
	const p = libraryProject(nodeSql(), {
		at: NOW,
		engine,
		build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
		flags,
	});
	await flags.changeProjectSettings(
		{ test_account_filters_default_checked: false },
		Date.parse(NOW),
	);
	return p;
}

const DAY = 86_400_000;

async function experiment(
	flags: MemoryFlagStore,
	n: number,
	conclusion: "won" | "lost" | "inconclusive" | null,
	more: Json = {},
) {
	const made = await flags.experiments({
		op: "create",
		fields: {
			name: `Test ${n}`,
			feature_flag_key: `test-${n}`,
			external: true,
			variants: [
				{ key: "control", split_percent: 50 },
				{ key: "test", split_percent: 50 },
			],
			metrics: [{ uuid: `m${n}`, type: "mean", source: { event: "purchase" } }],
			start_date: Date.parse(NOW) - 60 * DAY,
			end_date: Date.parse(NOW) - 30 * DAY,
			conclusion,
			...more,
		} as never,
		by: "admin",
		now: Date.parse(NOW) - 61 * DAY,
	});
	if (!("read" in made)) throw new Error(JSON.stringify(made));
	return made.read.experiment.id;
}

describe("an evidence item's id", () => {
	const item = {
		kind: "rage_clicks" as const,
		page: "/pricing",
		window: { from: "2026-10-01T00:00:00.000Z", to: "2026-10-15T00:00:00.000Z" },
		numbers: { events: 10, sessions: 10 },
		data: { selector: "button.cta", text: "Buy now" },
	};

	it("is its kind and a hash of its facts, whatever their keys' order or its hint", async () => {
		const id = await evidenceId(item);
		expect(id).toMatch(/^ev:rage_clicks:[0-9a-f]{16}$/);
		expect(
			await evidenceId({
				data: { text: "Buy now", selector: "button.cta" },
				numbers: { sessions: 10, events: 10 },
				window: item.window,
				page: "/pricing",
				kind: "rage_clicks",
			}),
		).toBe(id);
		// Pinned: an id cited today reads the same item next year.
		expect(id).toBe("ev:rage_clicks:50c55729d41752fc");
	});

	it("changes with any fact: a number, the page, the window, what the page sent", async () => {
		const id = await evidenceId(item);
		for (const changed of [
			{ ...item, numbers: { events: 11, sessions: 10 } },
			{ ...item, page: "/pricing/pro" },
			{ ...item, window: { ...item.window, from: "2026-10-02T00:00:00.000Z" } },
			{ ...item, data: { selector: "button.cta", text: "Buy" } },
			{ ...item, kind: "dead_clicks" as const },
		]) {
			expect(await evidenceId(changed)).not.toBe(id);
		}
	});

	it("is of canonical JSON: keys sorted at every depth", () => {
		expect(canonical({ b: [{ d: 1, c: 2 }], a: null })).toBe('{"a":null,"b":[{"c":2,"d":1}]}');
	});
});

describe("an element as a selector", () => {
	it("is the clicked element's tag, id and classes, and its text: never past the first", () => {
		expect(elementOf(BUY)).toEqual({ selector: "button.cta.primary", text: "Buy now" });
		expect(elementOf('a:attr__id="go"text="Go; now";div.outer:text="Outer"')).toEqual({
			selector: "a#go",
			text: "Go; now",
		});
		expect(elementOf("")).toEqual({ selector: "*", text: null });
	});
});

describe.skipIf(!hasDuckDb())("GET /v0/opportunities", () => {
	it("ranks the site's pages and answers each one's evidence, ids kept to be read again", async () => {
		const flags = new MemoryFlagStore();
		const p = await project(flags);
		const { status, body } = await p.call("GET", "/v0/opportunities?goal=purchase&pages=2");
		expect(status, JSON.stringify(body)).toBe(200);
		expect(body.window).toEqual({
			from: "2026-10-01T00:00:00.000Z",
			to: "2026-10-15T00:00:00.000Z",
		});
		expect(body.goal).toEqual({ event: "purchase", source: "asked" });
		// /pricing 5%, / 20%, /about 4%: /blog's five sessions too few.
		expect(body.site).toEqual({
			median_conversion_rate: 0.05,
			pages_compared: 3,
			min_sessions: 20,
		});
		// Ranked by traffic × rate × value × lift × P(win) ÷ effort: / converts 12, /pricing 2, /about 1.
		const pages = body.pages as Json[];
		expect(pages.map((one) => one.page)).toEqual(["/", "/pricing"]);
		const evidence = body.evidence as Json[];
		const pricing = evidence.filter((one) => one.page === "/pricing");
		const kinds = pricing.map((one) => one.kind);
		expect(kinds).toEqual(
			expect.arrayContaining([
				"conversion_gap",
				"rage_clicks",
				"dead_clicks",
				"exceptions",
				"scroll_short_of_cta",
				"traffic_mix",
			]),
		);
		const gap = pricing.find((one) => one.kind === "conversion_gap") as Json;
		expect(gap.numbers).toEqual({
			goal: "purchase",
			sessions: 40,
			conversions: 2,
			conversion_rate: 0.05,
			drop_off: 0.95,
			site_median_rate: 0.05,
			site_median_drop_off: 0.95,
			pages_compared: 3,
		});
		const rage = pricing.find((one) => one.kind === "rage_clicks") as Json;
		expect(rage.numbers).toMatchObject({
			events: 10,
			sessions: 10,
			page_sessions: 40,
			share_of_sessions: 0.25,
		});
		expect(rage.data).toEqual({ selector: "button.cta.primary", text: "Buy now" });
		expect(rage.next).toMatchObject({ tool: "heatmap", args: { type: "rageclick" } });
		const issue = pricing.find((one) => one.kind === "exceptions") as Json;
		expect(issue.numbers).toMatchObject({ events: 3, sessions: 3 });
		expect(issue.data).toEqual({ issue_id: "issue-1" });
		const scroll = pricing.find((one) => one.kind === "scroll_short_of_cta") as Json;
		expect(scroll.numbers).toEqual({ cta_y: 1200, views: 10, reached: 3, reach_rate: 0.3 });
		const mix = pricing.find((one) => one.kind === "traffic_mix") as Json;
		expect((mix.data as Json).ads).toEqual([
			{
				channel: "Paid Search",
				source: "google",
				campaign: "spring",
				content: "ad-a",
				sessions: 8,
				share: 0.2,
			},
		]);
		// Cloudflare is not read here: said, not invented.
		expect(body.omitted).toEqual(
			expect.arrayContaining([expect.objectContaining({ kind: "slow_page", page: "/pricing" })]),
		);

		// Every item read again by its id, as computed.
		for (const one of evidence) {
			const again = await p.call(
				"GET",
				`/v0/opportunities/evidence/${encodeURIComponent(one.id as string)}`,
			);
			expect(again.status).toBe(200);
			const { computed_at, last_computed_at: _seen, ...facts } = again.body;
			expect(facts).toEqual(one);
			expect(computed_at).toBe(NOW.replace("Z", ".000Z"));
		}
		const unknown = await p.call(
			"GET",
			"/v0/opportunities/evidence/ev:rage_clicks:0000000000000000",
		);
		expect(unknown.status).toBe(404);

		// The same pack asked again: the same ids.
		const again = await p.call("GET", "/v0/opportunities?goal=purchase&pages=2");
		expect((again.body.evidence as Json[]).map((one) => one.id)).toEqual(
			evidence.map((one) => one.id),
		);
	});

	it("scores each idea from factors it shows, cites its evidence, and offers a guarded rollout where a test cannot be powered", async () => {
		const p = await project();
		const { body } = await p.call("GET", "/v0/opportunities?page=/pricing/&goal=purchase&value=50");
		expect((body.pages as Json[]).map((one) => one.page)).toEqual(["/pricing"]);
		const ideas = body.ideas as Json[];
		const scores = ideas.map((one) => one.score as number);
		expect(scores).toEqual([...scores].sort((a, b) => b - a));
		const page = ideas.find((one) => one.area === "page") as Json;
		expect(page.factors).toEqual({
			eligible_per_day: round(40 / 14),
			page_per_day: round(40 / 14),
			baseline_rate: 0.05,
			value_per_conversion: 50,
			assumed_lift: 0.05,
			p_win: 0.2,
			effort_class: "layout",
			effort: 2,
		});
		const f = page.factors as { eligible_per_day: number };
		expect(page.score).toBeCloseTo((f.eligible_per_day * 0.05 * 50 * 0.05 * 0.2) / 2, 3);
		// Forty sessions in two weeks never power a 5% lift in six weeks.
		expect(page.recommendation).toBe("guarded_rollout");
		const rage = ideas.find(
			(one) => one.area === "element" && (one.factors as Json).effort_class === "code",
		) as Json;
		const gap = (body.evidence as Json[]).find((one) => one.kind === "conversion_gap") as Json;
		expect((rage.evidence_ids as string[])[1]).toBe(gap.id);
		expect(body.value_per_conversion).toEqual({ value: 50, source: "asked" });
	});

	it("shrinks its prior by the project's own conclusions, takes its goal from its experiments, and finds the one on the page", async () => {
		const flags = new MemoryFlagStore();
		await experiment(flags, 1, "won");
		await experiment(flags, 2, "lost");
		await experiment(flags, 3, "inconclusive");
		const onPage = await experiment(flags, 4, null, {
			exposure: {
				event: "$pageview",
				filters: [{ type: "event", key: "$pathname", operator: "exact", value: "/pricing" }],
			},
		});
		const p = await project(flags);
		const { body } = await p.call("GET", "/v0/opportunities?page=/pricing");
		expect(body.goal).toEqual({ event: "purchase", source: "experiments" });
		// Beta(1, 4) and one win in three: 2 of 8.
		expect((body.prior as Json).p_win).toBe(0.25);
		expect((body.prior as Json).history).toEqual({ won: 1, not_won: 2, lifts_read: 0 });
		const past = (body.evidence as Json[]).filter((one) => one.kind === "past_experiment");
		expect(past.map((one) => (one.numbers as Json).experiment_id)).toEqual([onPage]);
	});

	it("makes an idea on a page a catalogued slot renders a props idea", async () => {
		const flags = new MemoryFlagStore();
		await flags.putSlotCatalogue?.({
			format: 1,
			build_id: "b1",
			release: null,
			slots: [
				{
					key: "pricing_hero",
					version: 1,
					schema: { type: "object" },
					schema_hash: "0".repeat(64),
					locked: [],
					migrate: false,
					file: null,
					line: null,
					routes: ["/pricing"],
				},
			],
			routes: { "/pricing": ["pricing_hero"] },
			uploaded_at: Date.parse(NOW),
			uploaded_by: "admin",
			forced: [],
		});
		const p = await project(flags);
		const { body } = await p.call("GET", "/v0/opportunities?page=/pricing&goal=purchase");
		expect((body.pages as Json[])[0]?.slots).toEqual(["pricing_hero"]);
		const page = (body.ideas as Json[]).find((one) => one.area === "page") as Json;
		expect((page.factors as Json).effort_class).toBe("props");
	});

	it("leaves out what the caller may not read, and says so", async () => {
		const p = await project();
		const token = await p.issue(["query:read"]);
		const { status, body } = await p.call(
			"GET",
			"/v0/opportunities?page=/pricing&goal=purchase",
			undefined,
			token,
		);
		expect(status, JSON.stringify(body)).toBe(200);
		const kinds = (body.evidence as Json[]).map((one) => one.kind);
		expect(kinds).not.toContain("exceptions");
		expect(kinds).not.toContain("scroll_short_of_cta");
		expect((body.omitted as Json[]).map((one) => one.kind)).toEqual(
			expect.arrayContaining(["exceptions", "scroll_short_of_cta"]),
		);
		const refused = await p.call(
			"GET",
			"/v0/opportunities",
			undefined,
			await p.issue(["experiment:read"]),
		);
		expect(refused.status).toBe(403);
	});

	it("reads a saved funnel with a step on the page", async () => {
		const p = await project();
		const step = (path: string) => ({
			event: "$pageview",
			filters: [{ type: "event", key: "$pathname", operator: "exact", value: path }],
		});
		const made = await p.call("POST", "/v0/insights", {
			name: "Checkout",
			question: {
				kind: "funnel",
				steps: [step("/pricing"), step("/checkout"), { event: "purchase" }],
			},
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const { body } = await p.call("GET", "/v0/opportunities?page=/pricing&goal=purchase");
		const funnel = (body.evidence as Json[]).find((one) => one.kind === "funnel_step") as Json;
		expect(funnel.numbers).toMatchObject({ step: 0, entered: 40, converted: 10, drop_off: 0.75 });
		expect(funnel.next).toEqual({ tool: "insight_answer", args: { id: made.body.id } });
	});

	it("refuses what it does not take", async () => {
		const p = await project();
		for (const query of [
			"days=0",
			"days=91",
			"pages=11",
			"value=0",
			"page=pricing",
			"bogus=1",
			"goal=",
		]) {
			const { status } = await p.call("GET", `/v0/opportunities?${query}`);
			expect(status, query).toBe(400);
		}
	});
});

describe.skipIf(!hasDuckDb())("a proposal's cited evidence", () => {
	const SCHEMA = {
		type: "object",
		properties: { headline: { type: "string", maxLength: 80 } },
		additionalProperties: false,
	};

	it("is read again: Plovent's own numbers said, an id it never computed a warning, carried to the change request", async () => {
		const p = await project();
		const uploaded = await p.call("POST", "/v0/slots/catalogue", {
			format: 1,
			build_id: "b1",
			release: null,
			slots: [
				{
					key: "pricing_hero",
					version: 1,
					schema: SCHEMA,
					schema_hash: schemaHash(SCHEMA),
					locked: [],
					migrate: false,
					file: null,
					line: null,
					routes: ["/pricing"],
				},
			],
			routes: { "/pricing": ["pricing_hero"] },
		});
		expect(uploaded.status, JSON.stringify(uploaded.body)).toBe(200);
		const slot = await p.call("GET", "/v0/slots/pricing_hero");
		expect(slot.body.evidence).toEqual({
			pages: ["/pricing"],
			next: { tool: "opportunities", args: { page: "/pricing" } },
		});
		const pack = await p.call("GET", "/v0/opportunities?page=/pricing&goal=purchase");
		const rage = (pack.body.evidence as Json[]).find((one) => one.kind === "rage_clicks") as Json;
		const gap = (pack.body.evidence as Json[]).find((one) => one.kind === "conversion_gap") as Json;
		const propose = (evidence_ids: string[], variant: string) =>
			p.call("POST", "/v0/slots/pricing_hero/proposals", {
				props: { headline: "Buy in one click" },
				rationale: "Rage on the buy button",
				evidence_ids,
				variant,
			});

		const mixed = await propose(
			[rage.id as string, "ev:rage_clicks:0000000000000000", "insight:abc123"],
			"variant_1",
		);
		expect(mixed.status, JSON.stringify(mixed.body)).toBeLessThan(300);
		const checks = (mixed.body.checks as Json).checks as Json[];
		const cited = checks.find((one) => one.id === "evidence") as Json;
		expect(cited.status).toBe("warn");
		expect(cited.detail).toContain(
			"rage clicks on one element: 10 in 10 sessions (25% of the page's)",
		);
		expect(cited.detail).toContain("2 of 3 cited ids are no evidence Plovent computed");
		// Never what the page sent, nor the proposer's ids, in its words.
		expect(cited.detail).not.toContain("Buy now");
		expect(cited.detail).not.toContain("insight:abc123");
		expect(cited.artifacts).toEqual({
			known: [{ id: rage.id, kind: "rage_clicks", page: "/pricing", window: rage.window }],
			unknown: ["ev:rage_clicks:0000000000000000", "insight:abc123"],
		});

		const known = await propose([gap.id as string], "variant_2");
		const passed = ((known.body.checks as Json).checks as Json[]).find(
			(one) => one.id === "evidence",
		) as Json;
		expect(passed.status).toBe("pass");
		expect(passed.detail).toBe(
			"Cites 1 evidence item Plovent computed: conversion_gap: conversion 5% of 40 sessions against the site's median 5%.",
		);
		const none = await propose([], "variant_3");
		expect(((none.body.checks as Json).checks as Json[]).map((one) => one.id)).not.toContain(
			"evidence",
		);

		// What a change request about the draft carries (§5.45): each variant's check of its cites, and the ids.
		const draft = mixed.body.experiment as Json;
		const evidence = await slotEvidence(p.flags, Number(draft.id ?? draft), p.now());
		expect(evidence?.checks.map((one) => one.id)).toEqual(
			expect.arrayContaining(["slot.variant_1.evidence", "slot.variant_2.evidence"]),
		);
		expect(evidence?.cites).toEqual(
			expect.arrayContaining([rage.id, "ev:rage_clicks:0000000000000000", gap.id]),
		);
	});
});

const round = (value: number) => Math.round(value * 1000) / 1000;
