// Whole-run guardrails, end to end (API.md §5.45; the owner's decision of
// 2026-11-14): an experiment launched by anyone, a person too, is watched for
// its whole run, every test variant against its control. A variant that
// breaches is cut alone, recorded as `system`, told and marked; the run is
// watched on, its results report the cut, and evaluation shows the cut
// variant's share the control. The last test variant's breach pauses it, or
// ends it with its control shipped, as the experiment says; a broken split
// pauses it. A cut variant goes out again only by a person's restore, which
// an agent's call asks of one; a ship's soak is told, not put back.

import { GUARDRAIL_ROLLBACK_EVENT, type GuardrailRun, runGuardrailCheck } from "@plovent/flags";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type Json, libraryProject } from "./library.fixture.ts";

const MINUTE = 60_000;

interface Side {
	key: string;
	n?: number;
	delta?: number;
	significant?: boolean;
}

/** An `experiment` question's answer: the control and each test variant as given. */
function answer(control: number, variants: Side[]) {
	return {
		kind: "experiment",
		results: {
			baseline: { key: "control", number_of_samples: control, validation_failures: [] },
			variant_results: variants.map((one) => ({
				key: one.key,
				number_of_samples: one.n ?? control,
				significant: one.significant ?? false,
				delta: one.delta ?? 0,
				p_value: one.significant ? 0.0001 : 0.6,
				confidence_interval: [(one.delta ?? 0) - 0.02, (one.delta ?? 0) + 0.02],
				validation_failures: [],
			})),
		},
		meta: {},
	};
}

const exceptionsAsked = (question: Json) =>
	((question.metric as Json).source as Json | undefined)?.event === null;

function setup() {
	const p = libraryProject(nodeSql(), { experimentPoints: { start: async () => {} } });
	const token = async (scopes: string[], agent = false) => {
		const made = await p.call("POST", "/v0/tokens", {
			label: agent ? "an agent" : "a person",
			scopes,
			...(agent ? {} : { full_access: true }),
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		return made.body.token as string;
	};
	const kitOf = (
		answers: (question: Json) => unknown,
		alerts: Record<string, { name?: string; state: string; firing_started_at: number | null }> = {},
	) => {
		const asked: Json[] = [];
		const emitted: Array<{ event: string; properties: Json; uuid: string }> = [];
		const annotations: string[] = [];
		return {
			asked,
			emitted,
			annotations,
			ask: async (question: Json) => {
				asked.push(question);
				return answers(question);
			},
			price: async () => 1_000_000,
			emit: async (event: { event: string; properties: Json; uuid: string }) => {
				emitted.push(event);
			},
			dailyBytes: 100_000_000_000,
			zone: "UTC",
			annotate: async (content: string) => {
				annotations.push(content);
				return String(annotations.length);
			},
			alerts: async (ids: string[]) =>
				Object.fromEntries(ids.map((id) => [id, alerts[id] ?? null])),
		};
	};
	const check = async (kit: ReturnType<typeof kitOf>) => {
		const due = await p.flags.guardrails({ op: "due", now: p.now() });
		for (const run of due) {
			await runGuardrailCheck(
				{
					do: <T>(_name: string, _config: unknown, step: () => Promise<T>) => step(),
				},
				p.flags as never,
				kit as never,
				run as GuardrailRun,
				run.instance,
				p.now,
			);
		}
		return due;
	};
	return { ...p, token, kitOf, check };
}

const AGENT = [
	"feature_flag:read",
	"feature_flag:write",
	"experiment:read",
	"experiment:write",
	"activity_log:read",
];

/** A person's experiment of three variants, launched by them. */
async function threeArms(p: ReturnType<typeof setup>, fields: Json = {}) {
	const made = await p.call("POST", "/v0/experiments", {
		name: "Pricing page",
		feature_flag_key: "pricing-page",
		variants: [
			{ key: "control", rollout_percentage: 34 },
			{ key: "b", rollout_percentage: 33 },
			{ key: "c", rollout_percentage: 33 },
		],
		metrics: [{ type: "mean", source: { event: "purchase" }, name: "Purchases" }],
		...fields,
	});
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	const id = made.body.id as number;
	const launched = await p.call("POST", `/v0/experiments/${id}/launch`, {});
	expect(launched.status, JSON.stringify(launched.body)).toBe(200);
	return id;
}

describe("an experiment's whole run", () => {
	it("is watched from a person's launch, and a variant that breaches is cut alone, the run watched on", async () => {
		const p = setup();
		const id = await threeArms(p);
		const guarded = (await p.call("GET", `/v0/experiments/${id}/guardrails`)).body;
		expect(guarded).toMatchObject({
			effective: { whole_run: true, primary: { name: "Purchases", margin: 0.1 }, cut: [] },
			watch: { status: "watching", whole_run: true, limited: false },
		});
		// 5% across two guardrails and two test variants, one-sided.
		expect((guarded.effective as Json).alpha_each).toBeCloseTo(0.05 / 4);

		p.later(15 * MINUTE);
		// b throws more, significantly; c does not.
		const kit = p.kitOf((question) =>
			exceptionsAsked(question)
				? answer(600, [
						{ key: "b", delta: 0.05, significant: true },
						{ key: "c", delta: 0 },
					])
				: answer(600, [{ key: "b" }, { key: "c" }]),
		);
		await p.check(kit);
		const read = (await p.call("GET", `/v0/experiments/${id}`)).body;
		expect(read.status).toBe("running");
		expect(read.cut_variants).toEqual([
			{
				key: "b",
				at: expect.any(String),
				reason: expect.stringContaining("for b against control"),
				restored_at: null,
				restored_by: null,
			},
		]);
		// Recorded as the guardrails', not anyone's; told and marked once.
		const listed = await p.call("GET", `/v0/activity?scope=Experiment&item_id=${id}&limit=1`);
		expect((listed.body.entries as Json[])[0]).toMatchObject({
			activity: "variant_cut",
			principal: { id: "system", label: "Plovent guardrails" },
			exposure: "decrease",
			reversible: false,
		});
		expect(kit.emitted).toHaveLength(1);
		expect(kit.emitted[0]).toMatchObject({
			event: GUARDRAIL_ROLLBACK_EVENT,
			properties: { action: "cut", variants: ["b"], experiment_id: id, whole_run: true },
		});
		expect(kit.annotations[0]).toContain("cut b, its share shown the control");
		// Evaluation shows b's share the control, unsplit; the rest split as before.
		const treatments = Object.values((await p.flags.list()).cookielessExperiments ?? {});
		expect(treatments).toEqual([{ mode: "control", control: "control", cut: ["b"] }]);
		const watch = (await p.call("GET", `/v0/experiments/${id}/guardrails`)).body;
		expect(watch).toMatchObject({
			effective: { cut: ["b"] },
			watch: { status: "watching", cuts: [{ variant: "b", restored_at: null }] },
		});

		// The next check judges c alone, and b's split no more: its share is none.
		p.later(15 * MINUTE);
		const next = p.kitOf((question) =>
			exceptionsAsked(question)
				? answer(600, [
						{ key: "b", n: 300, delta: 0.05, significant: true },
						{ key: "c", n: 600 },
					])
				: answer(600, [{ key: "b" }, { key: "c" }]),
		);
		await p.check(next);
		expect(next.emitted).toHaveLength(0);
		expect((await p.call("GET", `/v0/experiments/${id}`)).body.status).toBe("running");

		// c breaches too: its last test variant, so it is paused for a person, as `ab_action` says.
		p.later(15 * MINUTE);
		await p.check(
			p.kitOf((question) =>
				exceptionsAsked(question)
					? answer(600, [
							{ key: "b", n: 300 },
							{ key: "c", n: 600, delta: 0.04, significant: true },
						])
					: answer(600, [{ key: "b" }, { key: "c" }]),
			),
		);
		expect((await p.call("GET", `/v0/experiments/${id}`)).body).toMatchObject({
			status: "paused",
			cut_variants: [{ key: "b" }],
		});
		expect((await p.call("GET", `/v0/experiments/${id}/guardrails`)).body.watch).toMatchObject({
			status: "rolled_back",
			rollback: { action: "paused" },
		});
	});

	it("restores a cut variant only by a person: an agent's restore is asked of one, and the breach is overridden", async () => {
		const p = setup();
		const agent = await p.token(AGENT, true);
		const made = await p.call(
			"POST",
			"/v0/experiments",
			{
				name: "Agent's pricing",
				feature_flag_key: "agent-pricing",
				variants: [
					{ key: "control", rollout_percentage: 34 },
					{ key: "b", rollout_percentage: 33 },
					{ key: "c", rollout_percentage: 33 },
				],
			},
			agent,
		);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const id = made.body.id as number;
		expect((await p.call("POST", `/v0/experiments/${id}/launch`, {}, agent)).status).toBe(200);
		p.later(15 * MINUTE);
		const breaching = () =>
			p.kitOf((question) =>
				exceptionsAsked(question)
					? answer(600, [
							{ key: "b", delta: 0.05, significant: true },
							{ key: "c", delta: 0 },
						])
					: answer(600, [{ key: "b" }, { key: "c" }]),
			);
		await p.check(breaching());
		expect((await p.call("GET", `/v0/experiments/${id}`)).body.cut_variants).toHaveLength(1);

		// Never an agent's to put out again on its own: a change request, as the project has approvals.
		const asked = await p.call(
			"POST",
			`/v0/experiments/${id}/guardrails`,
			{ restore: ["b"] },
			agent,
		);
		expect(asked.status, JSON.stringify(asked.body)).toBe(202);
		expect(asked.body).toMatchObject({
			request: { refused: { code: "agent_guardrail_breached" } },
		});
		const kept = (await p.call("GET", `/v0/experiments/${id}`)).body.cut_variants as Json[];
		expect(kept[0]?.restored_at).toBeNull();
		const unknown = await p.call("POST", `/v0/experiments/${id}/guardrails`, { restore: ["c"] });
		expect(unknown.status).toBe(400);

		// A person approves it: made again as them, b split as before, its breach overridden.
		const approved = await p.call(
			"POST",
			`/v0/approvals/${(asked.body.request as Json).id}/approve`,
			{ note: "the errors were a logging change" },
		);
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
		const read = (await p.call("GET", `/v0/experiments/${id}`)).body;
		expect((read.cut_variants as Json[])[0]).toMatchObject({
			key: "b",
			restored_at: expect.any(String),
		});
		expect(Object.values((await p.flags.list()).cookielessExperiments ?? {})).toEqual([
			{ mode: "control", control: "control" },
		]);
		const entry = (
			(await p.call("GET", `/v0/activity?scope=Experiment&item_id=${id}&limit=1`)).body
				.entries as Json[]
		)[0];
		expect(entry).toMatchObject({ activity: "variant_restored", exposure: "increase" });

		// The same breach again: said, and nothing is cut.
		p.later(15 * MINUTE);
		const again = breaching();
		await p.check(again);
		expect(again.emitted).toHaveLength(0);
		const watch = (await p.call("GET", `/v0/experiments/${id}/guardrails`)).body.watch as Json;
		expect(watch).toMatchObject({ status: "watching" });
		expect((watch.last_check as { guardrails: Json[] }).guardrails[0]).toMatchObject({
			verdict: "breach",
			acknowledged: true,
		});
	});

	it("pauses at once where an alert fires in the same check a variant breaches, an alert's breach a pause", async () => {
		const p = setup();
		const id = await threeArms(p);
		const named = await p.call("POST", `/v0/experiments/${id}/guardrails`, { alerts: ["a1"] });
		expect(named.status, JSON.stringify(named.body)).toBe(200);
		p.later(15 * MINUTE);
		await p.check(
			p.kitOf(
				(question) =>
					exceptionsAsked(question)
						? answer(600, [
								{ key: "b", delta: 0.05, significant: true },
								{ key: "c", delta: 0 },
							])
						: answer(600, [{ key: "b" }, { key: "c" }]),
				{ a1: { name: "Checkout errors", state: "Firing", firing_started_at: p.now() - MINUTE } },
			),
		);
		// The alert speaks of the whole run, not of b: paused now, for a person, not a check later.
		const read = (await p.call("GET", `/v0/experiments/${id}`)).body;
		expect(read.status).toBe("paused");
		const watch = (await p.call("GET", `/v0/experiments/${id}/guardrails`)).body.watch as Json;
		expect(watch).toMatchObject({ rollback: { action: "paused" } });
	});

	it("ships a cut variant only where its shipper says they know, a limited credential's ship of one asked of a person", async () => {
		const p = setup();
		const agent = await p.token(AGENT, true);
		const id = await threeArms(p);
		p.later(15 * MINUTE);
		await p.check(
			p.kitOf((question) =>
				exceptionsAsked(question)
					? answer(600, [
							{ key: "b", delta: 0.05, significant: true },
							{ key: "c", delta: 0 },
						])
					: answer(600, [{ key: "b" }, { key: "c" }]),
			),
		);
		expect((await p.call("GET", `/v0/experiments/${id}`)).body.cut_variants).toHaveLength(1);
		// A person's ship of it, or its dry run, says it was cut and ships nothing.
		for (const body of [{ variant_key: "b" }, { variant_key: "b", dry_run: true }]) {
			const refused = await p.call("POST", `/v0/experiments/${id}/ship_variant`, body);
			expect(refused.status, JSON.stringify(refused.body)).toBe(409);
			expect(refused.body).toMatchObject({
				code: "variant_cut",
				attr: "acknowledge_cut",
				extra: { cut: [{ key: "b", restored_at: null }] },
			});
		}
		// An agent's too; and with `acknowledge_cut`, a person's to decide, asked of one.
		const unsaid = await p.call(
			"POST",
			`/v0/experiments/${id}/ship_variant`,
			{ variant_key: "b" },
			agent,
		);
		expect(unsaid.status, JSON.stringify(unsaid.body)).toBe(409);
		const asked = await p.call(
			"POST",
			`/v0/experiments/${id}/ship_variant`,
			{ variant_key: "b", acknowledge_cut: true },
			agent,
		);
		expect(asked.status, JSON.stringify(asked.body)).toBe(202);
		const checks = ((asked.body.request as Json).evidence as Json).checks as Json[];
		expect(checks.map((one) => one.id)).toContain("agent_policy.agent_guardrail_breached");
		expect((await p.call("GET", `/v0/experiments/${id}`)).body.end_date).toBeNull();
		// A person approves it: shipped as sent, its soak b's.
		const approved = await p.call(
			"POST",
			`/v0/approvals/${(asked.body.request as Json).id}/approve`,
			{ note: "the errors were a logging change" },
		);
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
		const read = (await p.call("GET", `/v0/experiments/${id}`)).body;
		expect(read.end_date).not.toBeNull();
		expect(read.soak).toMatchObject({ variant: "b" });
		// Another variant, never cut, needs no word: c ships as any variant does.
		const other = await threeArms(p, { feature_flag_key: "other-page", name: "Other page" });
		// An agent's ship of a run its guardrails have not checked yet waits on its first check.
		const early = await p.call(
			"POST",
			`/v0/experiments/${other}/ship_variant`,
			{ variant_key: "c" },
			agent,
		);
		const earlyChecks = ((early.body.request as Json).evidence as Json).checks as Json[];
		expect(earlyChecks.map((one) => one.id)).toContain("agent_policy.agent_guardrail_pending");
		const shipped = await p.call("POST", `/v0/experiments/${other}/ship_variant`, {
			variant_key: "c",
		});
		expect(shipped.status, JSON.stringify(shipped.body)).toBe(200);
	});

	it("ends an A/B test with its control shipped where it says to roll back, and pauses a broken split instead", async () => {
		const p = setup();
		const made = await p.call("POST", "/v0/experiments", {
			name: "Hero copy",
			feature_flag_key: "hero-copy",
			metrics: [{ type: "mean", source: { event: "purchase" }, name: "Purchases" }],
		});
		const id = made.body.id as number;
		const set = await p.call("POST", `/v0/experiments/${id}/guardrails`, { ab_action: "rollback" });
		expect(set.body).toMatchObject({
			config: { ab_action: "rollback" },
			effective: { ab_action: "rollback" },
		});
		expect((await p.call("POST", `/v0/experiments/${id}/launch`, {})).status).toBe(200);
		p.later(15 * MINUTE);
		// The primary metric 30% down, its whole interval past the 10% margin: a clear loser.
		const kit = p.kitOf((question) =>
			exceptionsAsked(question)
				? answer(2000, [{ key: "test" }])
				: answer(2000, [{ key: "test", delta: -0.3, significant: true }]),
		);
		await p.check(kit);
		const read = (await p.call("GET", `/v0/experiments/${id}`)).body;
		expect(read).toMatchObject({ status: "stopped", conclusion: "stopped_early" });
		expect(read.conclusion_comment).toContain("Rolled back by its guardrails");
		expect(kit.emitted[0]?.properties).toMatchObject({
			action: "ended",
			guardrail_kind: "primary",
		});
		const flag = (await p.call("GET", "/v0/flags/hero-copy")).body;
		const rule = (flag.filters as { rules: Json[] }).rules.find(
			(one) => one.rule_type === "experiment",
		) as { variants: Json[] };
		expect(rule.variants.map((one) => [one.key, one.weight])).toEqual([
			["control", 100],
			["test", 0],
		]);

		// A split 56 to 44 where 50 to 50 was asked: paused, never rolled back, whatever it says.
		const split = await p.call("POST", "/v0/experiments", {
			name: "Broken split",
			feature_flag_key: "broken-split",
		});
		const other = split.body.id as number;
		await p.call("POST", `/v0/experiments/${other}/guardrails`, { ab_action: "rollback" });
		expect((await p.call("POST", `/v0/experiments/${other}/launch`, {})).status).toBe(200);
		p.later(15 * MINUTE);
		const broken = p.kitOf(() => answer(5600, [{ key: "test", n: 4400 }]));
		await p.check(broken);
		expect((await p.call("GET", `/v0/experiments/${other}`)).body.status).toBe("paused");
		expect(broken.emitted[0]?.properties).toMatchObject({
			action: "paused",
			guardrail_kind: "srm",
			severity: "pause",
		});
	});

	it("is watched from its next alarm where it ran before whole runs were watched", async () => {
		const p = setup();
		expect(
			(
				await p.call("PATCH", "/v0/project/settings", {
					guardrails: { whole_run: false, full_access: false },
				})
			).status,
		).toBe(200);
		const id = await threeArms(p);
		expect((await p.call("GET", `/v0/experiments/${id}/guardrails`)).body.watch).toBeNull();
		expect(
			(await p.call("PATCH", "/v0/project/settings", { guardrails: { whole_run: true } })).status,
		).toBe(200);
		const due = await p.check(p.kitOf(() => answer(600, [{ key: "b" }, { key: "c" }])));
		expect(due).toHaveLength(1);
		expect((await p.call("GET", `/v0/experiments/${id}/guardrails`)).body.watch).toMatchObject({
			status: "watching",
			whole_run: true,
			checked: 1,
		});
	});

	it("is soaked after a ship by the alerts named for it, told and never put back; and said unwatched without one", async () => {
		const p = setup();
		const id = await threeArms(p);
		const shipped = await p.call("POST", `/v0/experiments/${id}/ship_variant`, {
			variant_key: "c",
		});
		expect(shipped.status, JSON.stringify(shipped.body)).toBe(200);
		expect((await p.call("GET", `/v0/experiments/${id}/guardrails`)).body.watch).toMatchObject({
			status: "stopped",
			phase: "soak",
			reason: expect.stringContaining("global holdout"),
		});

		const second = await threeArms(p, { feature_flag_key: "pricing-two", name: "Pricing two" });
		await p.call("POST", `/v0/experiments/${second}/guardrails`, { alerts: ["a1"] });
		const at = p.now();
		expect(
			(await p.call("POST", `/v0/experiments/${second}/ship_variant`, { variant_key: "c" })).status,
		).toBe(200);
		p.later(15 * MINUTE);
		const kit = p.kitOf(() => answer(600, []), {
			a1: { name: "Checkout errors", state: "Firing", firing_started_at: at + MINUTE },
		});
		await p.check(kit);
		// Only its alerts are read in the soak: nothing asked, the firing told, the ship left as it is.
		expect(kit.asked).toHaveLength(0);
		expect(kit.emitted[0]?.properties).toMatchObject({ action: "alerted", soak: true });
		expect((await p.call("GET", `/v0/experiments/${second}`)).body).toMatchObject({
			status: "stopped",
		});
	});

	it("checks the split of a run whose cut variant a person restored by stretch, so the restore pauses nothing a broken split still would", async () => {
		const p = setup();
		const id = await threeArms(p);
		p.later(15 * MINUTE);
		await p.check(
			p.kitOf((question) =>
				exceptionsAsked(question)
					? answer(600, [
							{ key: "b", delta: 0.05, significant: true },
							{ key: "c", delta: 0 },
						])
					: answer(600, [{ key: "b" }, { key: "c" }]),
			),
		);
		const cutAt = ((await p.call("GET", `/v0/experiments/${id}`)).body.cut_variants as Json[])[0]
			?.at as string;
		expect(cutAt).toEqual(expect.any(String));
		// Its exposures by stretch, as the deployment answers them; the exceptions' totals b short.
		const totals = () =>
			answer(8_500, [
				{ key: "b", n: 1_350 },
				{ key: "c", n: 8_250 },
			]);
		const before = {
			from: null,
			to: cutAt,
			variants: ["control", "b", "c"],
			draws: { control: 340, b: 330, c: 330 },
		};
		const kitOf = (periods: () => Json[]) =>
			p.kitOf((question) =>
				question.kind === "experiment_exposures"
					? { kind: "experiment_exposures", results: { split_periods: periods() } }
					: totals(),
			);
		const srmOf = async () =>
			(
				((await p.call("GET", `/v0/experiments/${id}/guardrails`)).body.watch as Json)
					.last_check as {
					guardrails: Json[];
				}
			).guardrails.find((one) => one.kind === "srm");

		// While b is cut: its exposures asked by stretch, against the split as launched.
		p.later(15 * MINUTE);
		const cut = kitOf(() => [
			before,
			{ from: cutAt, to: null, variants: ["control", "c"], draws: { control: 1_020, c: 990 } },
		]);
		await p.check(cut);
		expect(cut.asked.find((question) => question.kind === "experiment_exposures")).toMatchObject({
			flag: "pricing-page",
			weights: [34, 33, 33],
			cut_variants: [{ key: "b", at: new Date(cutAt).toISOString(), restored_at: null }],
		});
		expect(await srmOf()).toMatchObject({
			verdict: "clear",
			exposures: { control: 1_360, b: 330, c: 1_320 },
		});

		// A week on, a person restores b, and a day after that the run is checked.
		p.later(7 * 24 * 60 * MINUTE);
		const restored = await p.call("POST", `/v0/experiments/${id}/guardrails`, { restore: ["b"] });
		expect(restored.status, JSON.stringify(restored.body)).toBe(200);
		const restoredAt = (
			(await p.call("GET", `/v0/experiments/${id}`)).body.cut_variants as Json[]
		)[0]?.restored_at as string;
		p.later(24 * 60 * MINUTE);
		const kitWith = (after: Record<string, number>) =>
			kitOf(() => [
				before,
				{
					from: cutAt,
					to: restoredAt,
					variants: ["control", "c"],
					draws: { control: 7_140, c: 6_930 },
				},
				{ from: restoredAt, to: null, variants: ["control", "b", "c"], draws: after },
			]);
		// Its exposures unanswered: the split unjudged, never judged by the exceptions' totals instead.
		const unanswered = p.kitOf((question) => {
			if (question.kind === "experiment_exposures") throw new Error("the engine is down");
			return totals();
		});
		await p.check(unanswered);
		expect((await p.call("GET", `/v0/experiments/${id}`)).body.status).toBe("running");
		expect(await srmOf()).toMatchObject({ verdict: "failed" });
		p.later(15 * MINUTE);
		const sound = kitWith({ control: 1_020, b: 1_020, c: 990 });
		await p.check(sound);
		// Its exposures asked by stretch, as its own results ask them: the split as launched, its cut.
		const split = sound.asked.find((question) => question.kind === "experiment_exposures");
		expect(split).toMatchObject({
			flag: "pricing-page",
			weights: [34, 33, 33],
			cut_variants: [
				{
					key: "b",
					at: new Date(cutAt).toISOString(),
					restored_at: new Date(restoredAt).toISOString(),
				},
			],
		});
		expect(split?.metric).toBeUndefined();
		expect((await p.call("GET", `/v0/experiments/${id}`)).body.status).toBe("running");
		expect(await srmOf()).toMatchObject({
			verdict: "clear",
			exposures: { control: 8_500, b: 1_350, c: 8_250 },
		});

		// Then b reaches a fifth where it should reach a third: paused, as a broken split is.
		p.later(15 * MINUTE);
		const broken = kitWith({ control: 3_400, b: 2_000, c: 3_300 });
		await p.check(broken);
		expect((await p.call("GET", `/v0/experiments/${id}`)).body.status).toBe("paused");
		expect(broken.emitted[0]?.properties).toMatchObject({
			action: "paused",
			guardrail_kind: "srm",
		});
	});
});
