// Variant triage before traffic (API.md §5.57, the internal plan's
// D2), through the API: a panel planned from a slot experiment's rendered
// variants, voted by the calling agent's model, aggregated with the position
// taken out, kept as predictions, scored when the experiment decides, and the
// predictor turning itself off where the project's own record says so.

import { createHash } from "node:crypto";
import type { SlotChecksRecord, TriagePrediction, TriageRanking } from "@plovent/flags";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type Json, libraryProject } from "./library.fixture.ts";
import { checksHashOf } from "./slotlaunch.ts";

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
	type: "object",
	properties: {
		headline: { type: "string", maxLength: 80 },
		cta: { type: "string", enum: ["Start free", "Book a demo"] },
	},
	required: ["headline", "cta"],
};

const CATALOGUE: Json = {
	format: 1,
	build_id: "build-1",
	release: { name: "site", version: "abc123" },
	slots: [
		{
			key: "hero",
			version: 1,
			schema: HERO_SCHEMA,
			schema_hash: sha256(HERO_SCHEMA),
			locked: [],
			migrate: false,
			file: "src/hero.tsx",
			line: 3,
			routes: ["/"],
		},
		{
			key: "footer",
			version: 1,
			schema: HERO_SCHEMA,
			schema_hash: sha256(HERO_SCHEMA),
			locked: [],
			migrate: false,
			file: "src/footer.tsx",
			line: 3,
			routes: ["/"],
		},
	],
	routes: { "/": ["hero", "footer"] },
};

const shot = (n: number) => `/v0/slots/screenshots/${String(n).padStart(64, "0")}.png`;

/** Checks kept for a variant as its render settled them, with each arm's screenshot at each viewport. */
function record(
	id: string,
	variant: string,
	value: Json,
	over: Partial<SlotChecksRecord> = {},
): SlotChecksRecord {
	const n = Number.parseInt(id.replace(/\D/gu, ""), 10) * 10;
	return {
		id,
		slot: "hero",
		v: value.v as number,
		schema: value.schema as string,
		props_hash: checksHashOf(value),
		flag: "hero-copy",
		experiment_id: 1,
		variant,
		page: "https://example.com/",
		status: "pass",
		checks: [{ id: "render", name: "Rendered", status: "pass", detail: "ok" }],
		screenshots: (["desktop", "mobile"] as const).flatMap((viewport, i) =>
			(["control", "variant"] as const).map((arm, j) => ({
				viewport,
				arm,
				variant: arm === "variant" ? variant : null,
				key: null,
				url: shot(n + i * 2 + j),
				alt: null,
				source: "plovent" as const,
			})),
		),
		rationale: "why",
		evidence_ids: [],
		rendered: true,
		at: 0,
		by: "agent",
		...over,
	};
}

/** A project with the hero deployed, a draft on it of three variants, two rendered. */
async function drafted() {
	const p = libraryProject(nodeSql());
	expect((await p.call("POST", "/v0/slots/catalogue", CATALOGUE)).status).toBe(200);
	const made = await p.call("POST", "/v0/experiments", {
		name: "Hero copy",
		type: "slot",
		slot: "hero",
		feature_flag_key: "hero-copy",
		variants: [
			{ key: "control", rollout_percentage: 25 },
			{
				key: "bold",
				rollout_percentage: 25,
				props: { headline: "Ship on Friday", cta: "Start free" },
				checks: "chk_1",
			},
			{
				key: "calm",
				rollout_percentage: 25,
				props: { headline: "Ship calmly", cta: "Book a demo" },
				checks: "chk_2",
			},
			{
				key: "plain",
				rollout_percentage: 25,
				props: { headline: "Ship", cta: "Start free" },
			},
		],
	});
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	const id = made.body.id as number;
	const slot = (await p.call("GET", "/v0/slots/hero")).body;
	const valueOf = (variant: string) =>
		(slot.variants as Json[]).find((one) => one.variant === variant)?.value as Json;
	await p.flags.slotChecks({ op: "put", record: record("chk_1", "bold", valueOf("bold")) });
	await p.flags.slotChecks({ op: "put", record: record("chk_2", "calm", valueOf("calm")) });
	return { ...p, experiment: id, valueOf };
}

type Trial = { trial: string; pair: string; order: string; first: Json; second: Json };

/** The judge's answer for a trial: the variant, by where it was shown. */
const forVariant = (one: Trial) => (one.order === "variant_first" ? "first" : "second");
const forControl = (one: Trial) => (one.order === "variant_first" ? "second" : "first");

describe("a ranking", () => {
	it("plans a counterbalanced, shuffled panel of the rendered variants with the neutral prompt and screenshots", async () => {
		const p = await drafted();
		const planned = await p.call("POST", "/v0/slots/hero/rankings", {});
		expect(planned.status, JSON.stringify(planned.body)).toBe(201);
		const body = planned.body;
		expect(body).toMatchObject({
			slot: "hero",
			experiment_id: p.experiment,
			flag: "hero-copy",
			status: "collecting",
			votes_per_pair: 8,
			voted: 0,
			needed: 16,
			entry_order: null,
			skipped: [
				{
					variant: "plain",
					reason: "never proposed through its gates, so nothing was rendered to judge",
				},
			],
			predictor: { enabled: true, resolved: 0 },
		});
		expect(body.id).toMatch(/^rk_[0-9a-f]{24}$/u);
		expect(body.prompt).toMatch(/^You are shown two versions/u);
		expect(body.prompt).not.toMatch(/control|variant/iu);
		expect(body.use).toMatch(/never skips traffic and never blocks a launch/u);
		expect((body.published as Json[]).map((one) => one.value)).toEqual([0.39, 0.14]);
		const trials = body.trials as Trial[];
		for (const pair of ["bold", "calm"]) {
			const own = trials.filter((one) => one.pair === pair);
			expect(own.filter((one) => one.order === "variant_first")).toHaveLength(4);
			expect(own.filter((one) => one.order === "control_first")).toHaveLength(4);
		}
		// Each side's images are its arm's, absolute on the deployment's origin, desktop first.
		const bold = trials.find((one) => one.pair === "bold" && one.order === "control_first");
		expect(bold?.first).toEqual({
			images: [
				{ viewport: "desktop", url: `https://example.com${shot(10)}` },
				{ viewport: "mobile", url: `https://example.com${shot(12)}` },
			],
		});
		expect(bold?.second).toEqual({
			images: [
				{ viewport: "desktop", url: `https://example.com${shot(11)}` },
				{ viewport: "mobile", url: `https://example.com${shot(13)}` },
			],
		});
		// Read again, the same panel.
		const read = await p.call("GET", `/v0/slots/rankings/${body.id}`);
		expect(read.status).toBe(200);
		expect(read.body.trials).toEqual(trials);
	});

	it("aggregates votes into likely better, likely worse or can't tell, a position's cancelling, and keeps the predictions", async () => {
		const p = await drafted();
		const planned = (await p.call("POST", "/v0/slots/hero/rankings", {})).body;
		const trials = planned.trials as Trial[];
		// The judge prefers bold every time; of calm it picks whichever it was shown first.
		const votes = trials.map((one) => ({
			trial: one.trial,
			choice: one.pair === "bold" ? forVariant(one) : "first",
		}));
		const half = await p.call("POST", `/v0/slots/rankings/${planned.id}/votes`, {
			votes: votes.slice(0, 10),
		});
		expect(half.status).toBe(200);
		expect(half.body).toMatchObject({ status: "collecting", voted: 10, entry_order: null });
		expect(half.body.open).toHaveLength(6);
		expect(half.body.trials).toBeUndefined();
		const done = await p.call("POST", `/v0/slots/rankings/${planned.id}/votes`, {
			votes: votes.slice(10),
		});
		expect(done.status, JSON.stringify(done.body)).toBe(200);
		expect(done.body).toMatchObject({
			status: "complete",
			voted: 16,
			entry_order: ["bold", "calm"],
			position_bias: 0.5,
		});
		expect(done.body.results).toEqual([
			{
				variant: "bold",
				verdict: "likely_better",
				reason: "decided",
				votes: {
					variant_first: { variant: 4, control: 0, cant_tell: 0 },
					control_first: { variant: 4, control: 0, cant_tell: 0 },
				},
				preference: 1,
				p_value: 0.0078,
				position_bias: 0,
				prior: { lift: 0.05, n: 1.4 },
			},
			{
				variant: "calm",
				verdict: "cant_tell",
				reason: "no_preference",
				votes: {
					variant_first: { variant: 4, control: 0, cant_tell: 0 },
					control_first: { variant: 0, control: 4, cant_tell: 0 },
				},
				preference: 0,
				p_value: 1,
				position_bias: 1,
				prior: null,
			},
		]);
		// Kept: each variant's prediction, to be scored.
		const kept = (await p.flags.variantTriage?.({ op: "predictions" })) as TriagePrediction[];
		expect(kept.map((one) => [one.variant, one.verdict, one.enabled, one.outcome])).toEqual([
			["bold", "likely_better", true, null],
			["calm", "cant_tell", true, null],
		]);
		// The same votes again take nothing more; another answer to a voted trial is refused.
		const again = await p.call("POST", `/v0/slots/rankings/${planned.id}/votes`, {
			votes: votes.slice(0, 2),
		});
		expect(again.status).toBe(200);
		expect(again.body.refused).toBeUndefined();
		const flipped = await p.call("POST", `/v0/slots/rankings/${planned.id}/votes`, {
			votes: [
				{ trial: votes[0]?.trial, choice: votes[0]?.choice === "first" ? "second" : "first" },
			],
		});
		expect(flipped.status).toBe(409);
		expect(flipped.body.detail).toMatch(/complete/u);
		// Read again: the trials with their choices, the results as kept.
		const read = (await p.call("GET", `/v0/slots/rankings/${planned.id}`)).body;
		expect(read.results).toEqual(done.body.results);
		expect((read.trials as Json[]).every((one) => one.choice !== null)).toBe(true);
	});

	it("takes votes by pair and order, and calls a variant worse", async () => {
		const p = await drafted();
		const planned = (
			await p.call("POST", "/v0/slots/hero/rankings", { variants: ["calm"], votes_per_pair: 10 })
		).body;
		expect(planned.needed).toBe(10);
		const votes = [
			...Array.from({ length: 5 }, () => ({
				pair: "calm",
				order: "variant_first",
				choice: "second",
			})),
			...Array.from({ length: 4 }, () => ({
				pair: "calm",
				order: "control_first",
				choice: "first",
			})),
			{ pair: "calm", order: "control_first", choice: "cant_tell" },
			{ pair: "calm", order: "control_first", choice: "first" },
		];
		const done = await p.call("POST", `/v0/slots/rankings/${planned.id}/votes`, { votes });
		expect(done.status).toBe(200);
		expect(done.body.refused).toEqual([
			{ index: 10, reason: "the pair `calm` has every control_first trial voted" },
		]);
		expect(done.body.results).toMatchObject([
			{ variant: "calm", verdict: "likely_worse", reason: "decided", prior: { lift: -0.05 } },
		]);
	});

	it("scores each prediction when the experiment decides, and turns itself off below chance", async () => {
		const p = await drafted();
		const planned = (await p.call("POST", "/v0/slots/hero/rankings", {})).body;
		const votes = (planned.trials as Trial[]).map((one) => ({
			trial: one.trial,
			choice: one.pair === "bold" ? forVariant(one) : forControl(one),
		}));
		await p.call("POST", `/v0/slots/rankings/${planned.id}/votes`, { votes });
		const before = (await p.call("GET", "/v0/slots/rankings")).body;
		expect(before.predictor).toMatchObject({ resolved: 0, pending: 2, enabled: true });
		// Launched, and calm cut by its guardrails: worse, at once.
		expect((await p.call("POST", `/v0/experiments/${p.experiment}/launch`, {})).status).toBe(200);
		const cut = await p.flags.experiments({
			op: "lifecycle",
			id: p.experiment,
			change: { action: "cut_variants", variant_keys: ["calm"], reason: "harm" },
			now: p.now(),
		});
		expect(cut && "refused" in cut ? cut.refused : null).toBeNull();
		// Ranked again while it runs, the cut variant is left out.
		const again = await p.call("POST", "/v0/slots/hero/rankings", {});
		expect(again.status).toBe(201);
		expect(again.body.skipped).toContainEqual({
			variant: "calm",
			reason: "cut by the experiment's guardrails",
		});
		p.later(60_000);
		const scored = (await p.call("GET", "/v0/slots/rankings")).body;
		expect(scored.predictor).toMatchObject({ resolved: 1, hits: 1, pending: 1 });
		expect((scored.predictions as Json[]).find((one) => one.variant === "calm")).toMatchObject({
			verdict: "likely_worse",
			outcome: "worse",
		});
		// Bold shipped: better.
		const shipped = await p.call("POST", `/v0/experiments/${p.experiment}/ship_variant`, {
			variant_key: "bold",
			acknowledge_cut: true,
		});
		expect(shipped.status, JSON.stringify(shipped.body)).toBe(200);
		const after = (await p.call("GET", "/v0/slots/rankings")).body;
		expect(after.predictor).toMatchObject({ resolved: 2, hits: 2, pending: 0, accuracy: 1 });
		expect(after.rule).toMatchObject({ alpha: 0.1, calibration_least: 20, prior_most: 10 });
	});

	it("is off where 20 decided predictions are not shown above chance: kept and scored, ordering nothing", async () => {
		const p = await drafted();
		// The project's record: 10 right and 10 wrong, already scored.
		for (let i = 0; i < 20; i++) {
			const id = `rk_past${i}`;
			const ranking: TriageRanking = {
				id,
				slot: "hero",
				experiment_id: 100 + i,
				flag: "old",
				votes_per_pair: 8,
				pairs: [],
				trials: [],
				skipped: [],
				at: 1,
				by: "agent",
				completed_at: null,
			};
			await p.flags.variantTriage?.({ op: "put", ranking });
			await p.flags.variantTriage?.({
				op: "complete",
				id,
				at: 1,
				predictions: [
					{
						ranking: id,
						slot: "hero",
						experiment_id: 100 + i,
						variant: "a",
						spec: "s",
						verdict: "likely_better",
						reason: "decided",
						preference: 1,
						p_value: 0.0078,
						enabled: true,
						prior: null,
						at: 1,
						outcome: i < 10 ? "better" : "worse",
						scored_at: 2,
					},
				],
			});
		}
		const planned = (await p.call("POST", "/v0/slots/hero/rankings", {})).body;
		expect(planned.predictor).toMatchObject({ enabled: false, resolved: 20, hits: 10 });
		expect((planned.predictor as Json).reason).toMatch(/^Off: 10 of 20/u);
		const votes = (planned.trials as Trial[]).map((one) => ({
			trial: one.trial,
			choice: one.pair === "calm" ? forVariant(one) : forControl(one),
		}));
		const done = (await p.call("POST", `/v0/slots/rankings/${planned.id}/votes`, { votes })).body;
		// Still judged, and kept to measure the predictor; no prior, the order as proposed.
		expect(done.results).toMatchObject([
			{ variant: "bold", verdict: "likely_worse", prior: null },
			{ variant: "calm", verdict: "likely_better", prior: null },
		]);
		expect(done.entry_order).toEqual(["bold", "calm"]);
		expect(done.next).toMatch(/predictor is off/u);
		const kept = (await p.flags.variantTriage?.({
			op: "predictions",
			experiment_id: p.experiment,
		})) as TriagePrediction[];
		expect(kept.map((one) => one.enabled)).toEqual([false, false]);
		// Never in the way: the draft launches as it would.
		expect((await p.call("POST", `/v0/experiments/${p.experiment}/launch`, {})).status).toBe(200);
	});

	it("refuses what it cannot rank, and is read with experiment:read, written with experiment:write", async () => {
		const p = await drafted();
		const refused = async (path: string, body: Json, status: number, pattern: RegExp) => {
			const answered = await p.call("POST", path, body);
			expect(answered.status, JSON.stringify(answered.body)).toBe(status);
			expect(answered.body.detail).toMatch(pattern);
		};
		await refused("/v0/slots/nope/rankings", {}, 404, /no slot `nope`/u);
		await refused("/v0/slots/footer/rankings", {}, 404, /no experiment that has not ended/u);
		await refused("/v0/slots/hero/rankings", { votes_per_pair: 6 }, 400, /8|least/u);
		await refused("/v0/slots/hero/rankings", { votes_per_pair: 9 }, 400, /even/u);
		await refused(
			"/v0/slots/hero/rankings",
			{ variants: ["ghost"] },
			400,
			/no test variant `ghost`/u,
		);
		await refused(
			"/v0/slots/hero/rankings",
			{ variants: ["plain"] },
			409,
			/Nothing to rank.*`plain`/u,
		);
		// A variant with no screenshot of each arm at a viewport is left out, and says why.
		const variantOnly = record("chk_2", "calm", p.valueOf("calm"));
		variantOnly.screenshots = variantOnly.screenshots.filter((one) => one.arm === "variant");
		await p.flags.slotChecks({ op: "put", record: variantOnly });
		const partial = await p.call("POST", "/v0/slots/hero/rankings", {});
		expect(partial.status).toBe(201);
		expect(partial.body.skipped).toContainEqual({
			variant: "calm",
			reason: "not rendered, so there are no screenshots of it and the control to judge",
		});
		// A variant whose checks failed, or are still pending, is left out, and says why.
		await p.flags.slotChecks({
			op: "put",
			record: record("chk_2", "calm", p.valueOf("calm"), { status: "fail" }),
		});
		await p.flags.slotChecks({
			op: "put",
			record: record("chk_1", "bold", p.valueOf("bold"), {
				status: "pending",
				pending_until: p.now() + 600_000,
			}),
		});
		const none = await p.call("POST", "/v0/slots/hero/rankings", {});
		expect(none.status).toBe(409);
		expect(none.body.detail).toMatch(/`bold` its page is still being rendered/u);
		expect(none.body.detail).toMatch(/`calm` a check failed/u);
		await refused(
			"/v0/slots/rankings/rk_nope/votes",
			{ votes: [{ choice: "first" }] },
			404,
			/no ranking/u,
		);
		await refused("/v0/slots/rankings/rk_nope/votes", { votes: [] }, 400, /.+/u);
		expect((await p.call("GET", "/v0/slots/rankings/rk_nope")).status).toBe(404);

		const fresh = await drafted();
		const reader = await fresh.issue(["experiment:read"]);
		const writer = await fresh.issue(["experiment:write", "experiment:read"]);
		expect((await fresh.call("POST", "/v0/slots/hero/rankings", {}, reader)).status).toBe(403);
		const planned = await fresh.call("POST", "/v0/slots/hero/rankings", {}, writer);
		expect(planned.status).toBe(201);
		expect(
			(await fresh.call("GET", `/v0/slots/rankings/${planned.body.id}`, undefined, reader)).status,
		).toBe(200);
		expect((await fresh.call("GET", "/v0/slots/rankings", undefined, reader)).status).toBe(200);
		expect(
			(
				await fresh.call(
					"POST",
					`/v0/slots/rankings/${planned.body.id}/votes`,
					{ votes: [{ trial: "t1", choice: "first" }] },
					reader,
				)
			).status,
		).toBe(403);
	});
});
