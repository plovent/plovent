/**
 * How long an experiment needs, through the API (API.md §5.39): PostHog's
 * calculator endpoint's cases (`test_presentation_api.py`'s
 * `TestCalculateRunningTimeEndpoint`, MIT, (c) PostHog Inc., at
 * 7010e51660030249f57b81af64b48e408be9fff5), as Plovent sizes them; then an
 * estimate measured over a project's events in DuckDB — its eligible traffic,
 * its metric's baseline, test traffic left out — a kept experiment's, a
 * create's and a launch's, real and dry; and the verdict its results give
 * on traffic as small as the live principlestash experiment's.
 */

import { execFileSync } from "node:child_process";
import { LOCAL_CATALOG } from "@plovent/query";
import { type Made, madeEngine } from "@plovent/query/made";
import { afterAll, describe, expect, it } from "vitest";
import { type Json, project } from "./savedexperiments.fixture.ts";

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

const NOW = "2026-03-01T12:00:00Z";
const DAY = 86_400_000;

/** `days` after the window's first whole day, at 10:00 UTC. */
const on = (days: number, minutes = 0) =>
	new Date(Date.parse("2026-02-16T10:00:00Z") + days * DAY + minutes * 60_000).toISOString();

const view = (person: string, at: string, page: string, host = "example.com"): Made => ({
	person,
	event: "$pageview",
	at,
	properties: { $pathname: page, $host: host },
});

/**
 * Fourteen days of a small site: 140 visitors view `/pricing`, ten a day, and
 * one in twenty of them signs up after; 60 more view only `/`; two of those
 * subscribe. And a developer's preview on `localhost`: ten visitors, each of
 * whom signs up, who are test traffic. 28 of the pricing visitors were asked
 * the flag `called-flag` already.
 */
const EVENTS: Made[] = [
	...Array.from({ length: 140 }, (_, i) => [
		view(`p${i}`, on(i % 14), "/pricing"),
		...(i % 20 === 0 ? [{ person: `p${i}`, event: "signup", at: on(i % 14, 10) }] : []),
		...(i % 5 === 0
			? [
					{
						person: `p${i}`,
						event: "$feature_flag_called",
						at: on(i % 14, 1),
						properties: { $feature_flag: "called-flag", $feature_flag_response: false },
					},
				]
			: []),
	]).flat(),
	...Array.from({ length: 60 }, (_, i) => [
		view(`h${i}`, on(i % 14, 30), "/"),
		...(i < 2 ? [{ person: `h${i}`, event: "subscribe", at: on(i % 14, 40) }] : []),
	]).flat(),
	...Array.from({ length: 10 }, (_, i) => [
		view(`dev${i}`, on(i, 5), "/pricing", "localhost:5173"),
		{ person: `dev${i}`, event: "signup", at: on(i, 15), properties: { $host: "localhost:5173" } },
	]).flat(),
];

const PRICING = {
	event: "$pageview",
	properties: [{ type: "event", key: "$pathname", operator: "exact", value: "/pricing" }],
};
const SIGNUPS = { type: "funnel", name: "Signups", steps: [{ event: "signup" }] };

function site(events: Made[] = EVENTS, more: Parameters<typeof project>[0] = {}) {
	const { engine, done } = madeEngine(events);
	cleanups.push(done);
	return project({
		now: NOW,
		...more,
		options: { engine, build: { catalog: LOCAL_CATALOG, dialect: "duckdb" }, ...more.options },
	});
}

type Estimate = Json & {
	traffic: Json | null;
	guardrails: Json & { rollout: Json[] };
	sample_size_per_variant: number | null;
	days: number | null;
};

describe("PostHog's TestCalculateRunningTimeEndpoint, as Plovent sizes it", () => {
	const estimate = async (body: Json) => {
		const p = project({ now: NOW });
		return p.call("POST", "/v0/experiments/estimate", body);
	};

	it("sizes from a baseline value, at the experiment's level: 2(z₀.₉₇₅ + z₀.₈)² = 15.70 where PostHog rounds to 16", async () => {
		for (const [body, perVariant] of [
			// PostHog: 6400, 3200 and 1152 in all, at 16.
			[{ metric_type: "mean_count", baseline_value: 4, minimum_detectable_effect: 5 }, 3140],
			[{ metric_type: "mean_sum_or_avg", baseline_value: 50, minimum_detectable_effect: 5 }, 1570],
			[{ metric_type: "funnel", baseline_value: 0.1, minimum_detectable_effect: 50 }, 566],
		] as const) {
			const got = await estimate(body);
			expect(got.status, JSON.stringify(got.body)).toBe(200);
			expect(got.body.estimate).toMatchObject({
				sample_size_per_variant: perVariant,
				recommended_sample_size: perVariant * 2,
				recommended_running_time_days: null,
				baseline_source: "given",
				traffic: null,
			});
		}
	});

	it("includes the running time where an exposure rate is given", async () => {
		const got = await estimate({
			metric_type: "mean_count",
			baseline_value: 4,
			minimum_detectable_effect: 5,
			exposure_rate_per_day: 100,
		});
		// PostHog's: 6,400 at 16 over 100 a day, 64.
		expect(got.body.estimate).toMatchObject({
			recommended_sample_size: 6280,
			recommended_running_time_days: 63,
			days: 63,
		});
	});

	it("sizes a ratio from its baseline stats, and a funnel from its step counts", async () => {
		const ratio = await estimate({
			metric_type: "ratio",
			minimum_detectable_effect: 10,
			baseline_stats: {
				number_of_samples: 10000,
				sum: 500000,
				sum_squares: 30000000,
				denominator_sum: 50000,
				denominator_sum_squares: 300000,
				numerator_denominator_sum_product: 2600000,
			},
		});
		const r = ratio.body.estimate as Json;
		expect(r.baseline_value as number).toBeCloseTo(10, 4);
		expect(r.variance as number).toBeCloseTo(32, 1);
		// PostHog's 1,024 at 16: 503 a variant at 15.70.
		expect(r.sample_size_per_variant).toBe(503);
		const funnel = await estimate({
			metric_type: "funnel",
			minimum_detectable_effect: 50,
			baseline_stats: { number_of_samples: 1000, sum: 100, step_counts: [1000, 100] },
		});
		expect(funnel.body.estimate).toMatchObject({
			baseline_value: 0.1,
			variance: null,
			sample_size_per_variant: 566,
		});
	});

	it("refuses what PostHog refuses: no baseline, no effect, a ratio without its variance or denominator", async () => {
		for (const body of [
			{ metric_type: "funnel", minimum_detectable_effect: 5 },
			{ metric_type: "funnel", baseline_value: 0.1, minimum_detectable_effect: 0 },
			{ metric_type: "ratio", baseline_value: 10, minimum_detectable_effect: 10 },
			{
				metric_type: "ratio",
				minimum_detectable_effect: 10,
				baseline_stats: { number_of_samples: 10000, sum: 500000, sum_squares: 30000000 },
			},
		]) {
			const got = await estimate(body);
			expect(got.status, JSON.stringify(body)).toBe(400);
		}
	});
});

describe.skipIf(!hasDuckDb())("an estimate over the project's events", () => {
	it("counts the eligible traffic and the metric over it, test traffic left out, and says it cannot conclude", async () => {
		const p = site();
		const got = await p.call("POST", "/v0/experiments/estimate", {
			metric: SIGNUPS,
			traffic: PRICING,
		});
		expect(got.status, JSON.stringify(got.body)).toBe(200);
		const estimate = got.body.estimate as Estimate;
		expect(estimate.traffic).toMatchObject({
			source: "proxy",
			days: 14,
			units: 140,
			per_day: 10,
		});
		// 7 of 140 sign up: 5%; a 30% change, 15.70 × 0.0475 / 0.015², 3,314 a variant.
		expect(estimate).toMatchObject({
			metric_type: "funnel",
			baseline_value: 0.05,
			baseline_source: "measured",
			sample_size_per_variant: 3314,
			// 5 a variant a day.
			days: 663,
			days_at_full_rollout: 663,
			concludes: false,
			recommendation: "guarded_rollout",
		});
		expect(estimate.warning).toMatch(/^On this traffic it cannot conclude within 28 days/);
		expect(estimate.warning).toContain("guarded rollout");
		// Its guardrails: 100 a variant in 20 days; a flag rung by rung, served and missed each 100.
		expect(estimate.guardrails).toMatchObject({ min_exposures: 100, days: 20 });
		expect(estimate.guardrails.detectable_exceptions as number).toBeCloseTo(0.2064, 3);
		expect(estimate.guardrails.rollout).toEqual([
			{ rollout_percentage: 1, days: 1000 },
			{ rollout_percentage: 5, days: 200 },
			{ rollout_percentage: 10, days: 100 },
			{ rollout_percentage: 25, days: 40 },
			{ rollout_percentage: 50, days: 20 },
		]);
		// Asked to keep test traffic: the developer's ten, each signed up.
		const kept = await p.call("POST", "/v0/experiments/estimate", {
			metric: SIGNUPS,
			traffic: PRICING,
			filter_test_accounts: false,
		});
		expect((kept.body.estimate as Estimate).traffic).toMatchObject({ units: 150 });
		expect((kept.body.estimate as Json).baseline_value as number).toBeCloseTo(17 / 150, 10);
	});

	it("reads its flag's calls where it is asked yet, and every page viewed where not", async () => {
		const p = site();
		const called = await p.call("POST", "/v0/experiments/estimate", {
			metric: SIGNUPS,
			feature_flag_key: "called-flag",
		});
		expect((called.body.estimate as Estimate).traffic).toMatchObject({ source: "flag", units: 28 });
		const unasked = await p.call("POST", "/v0/experiments/estimate", {
			metric: SIGNUPS,
			feature_flag_key: "new-flag",
		});
		expect((unasked.body.estimate as Estimate).traffic).toMatchObject({
			source: "pageviews",
			units: 200,
		});
	});

	it("says an experiment can conclude where the effect is large, and needs widening where its rollout is small", async () => {
		const p = site();
		const big = await p.call("POST", "/v0/experiments/estimate", {
			metric: SIGNUPS,
			traffic: PRICING,
			minimum_detectable_effect: 400,
		});
		expect(big.body.estimate).toMatchObject({ concludes: true, recommendation: "experiment" });
		const narrow = await p.call("POST", "/v0/experiments/estimate", {
			metric: SIGNUPS,
			traffic: PRICING,
			minimum_detectable_effect: 400,
			rollout_percentage: 5,
		});
		const estimate = narrow.body.estimate as Estimate;
		expect(estimate).toMatchObject({ concludes: false, recommendation: "experiment" });
		expect(estimate.warning).toMatch(/^At its 5% rollout it needs about/);
	});

	it("prices its measurement in a dry run, reading nothing", async () => {
		// The tables' manifests, as pricing reads them: none, here.
		const p = site(EVENTS, {
			options: { tableFiles: async () => ({ snapshot_id: null, files: [] }) },
		});
		const got = await p.call("POST", "/v0/experiments/estimate", {
			metric: SIGNUPS,
			traffic: PRICING,
			dry_run: true,
		});
		expect(got.status, JSON.stringify(got.body)).toBe(200);
		expect(got.body).toMatchObject({ dry_run: true, estimate: null, meta: { estimate: {} } });
	});

	it("needs `query:read` to measure, and nothing more for PostHog's inputs alone", async () => {
		const p = site();
		const issued = await p.call("POST", "/v0/tokens", {
			label: "reader",
			scopes: ["experiment:read"],
		});
		const token = issued.body.token as string;
		const measured = await p.call(
			"POST",
			"/v0/experiments/estimate",
			{ metric: SIGNUPS, traffic: PRICING },
			token,
		);
		expect(measured.status).toBe(403);
		const given = await p.call(
			"POST",
			"/v0/experiments/estimate",
			{ metric_type: "funnel", baseline_value: 0.05, exposure_rate_per_day: 10 },
			token,
		);
		expect(given.status, JSON.stringify(given.body)).toBe(200);
	});

	it("refuses a NUL in what it is sent, as every body is refused one (§3.6), before it measures anything", async () => {
		const p = site();
		for (const [body, attr] of [
			[{ metric: SIGNUPS, traffic: { event: "$page\u0000view" } }, "traffic.event"],
			[
				{ metric: { ...SIGNUPS, steps: [{ event: "sign\u0000up" }] }, traffic: PRICING },
				"metric.steps[0].event",
			],
		] as const) {
			const refused = await p.call("POST", "/v0/experiments/estimate", body);
			expect([attr, refused.status]).toEqual([attr, 400]);
			expect(refused.body).toMatchObject({
				type: "validation_error",
				code: "invalid_value",
				attr,
			});
		}
	});
});

describe.skipIf(!hasDuckDb())("a kept experiment's estimate, and its create's and launch's", () => {
	const draft = {
		name: "Pricing page",
		feature_flag_key: "pricing-test",
		metrics: [SIGNUPS],
	};

	it("estimates a draft from the traffic before now: its flag unasked, every page viewed, or the pages named", async () => {
		const p = site();
		const made = await p.create(draft);
		const got = await p.call("POST", `/v0/experiments/${made.id}/estimate`, {});
		expect(got.status, JSON.stringify(got.body)).toBe(200);
		expect((got.body.estimate as Estimate).traffic).toMatchObject({
			source: "pageviews",
			units: 200,
		});
		expect(got.body.estimate).toMatchObject({
			metric: { name: "Signups" },
			baseline_value: 7 / 200,
		});
		const named = await p.call("POST", `/v0/experiments/${made.id}/estimate`, { traffic: PRICING });
		expect(named.body.estimate).toMatchObject({
			baseline_value: 0.05,
			sample_size_per_variant: 3314,
		});
		// Sized for the effect it keeps, PostHog's `running_time_calculation`.
		await p.patch(made.id, { running_time_calculation: { minimum_detectable_effect: 400 } });
		const larger = await p.call("POST", `/v0/experiments/${made.id}/estimate`, {
			traffic: PRICING,
		});
		expect(larger.body.estimate).toMatchObject({ minimum_detectable_effect: 400 });
	});

	it("answers a create with its estimate, and a dry run makes nothing", async () => {
		const p = site();
		const dry = await p.call("POST", "/v0/experiments", { ...draft, dry_run: true });
		expect(dry.status, JSON.stringify(dry.body)).toBe(200);
		expect(dry.body).toMatchObject({
			dry_run: true,
			id: 0,
			name: "Pricing page",
			status: "draft",
			feature_flag: { key: "pricing-test", active: false },
		});
		expect(dry.body.estimate).toMatchObject({ recommendation: "guarded_rollout" });
		const listed = await p.call("GET", "/v0/experiments");
		expect(listed.body.experiments).toEqual([]);
		expect((await p.call("GET", "/v0/flags/pricing-test")).status).toBe(404);
		const made = await p.create(draft);
		expect(made.estimate).toMatchObject({
			traffic: { source: "pageviews" },
			recommendation: "guarded_rollout",
		});
		expect(made.running_time_calculation).toEqual({});
		expect(made.max_duration_days).toBe(null);
	});

	it("keeps a launch's estimate in `running_time_calculation`, and a dry run launches nothing", async () => {
		const p = site();
		const made = await p.create({ ...draft, max_duration_days: 21 });
		const dry = await p.action(made.id, "launch", { dry_run: true });
		expect(dry.status, JSON.stringify(dry.body)).toBe(200);
		expect(dry.body).toMatchObject({ dry_run: true, status: "running" });
		expect(dry.body.estimate).toMatchObject({ max_duration_days: 21, concludes: false });
		expect((await p.get(made.id)).status).toBe("draft");
		const launched = await p.action(made.id, "launch");
		expect(launched.status, JSON.stringify(launched.body)).toBe(200);
		const estimate = launched.body.estimate as Estimate;
		expect(launched.body.running_time_calculation).toEqual({
			minimum_detectable_effect: 30,
			recommended_sample_size: (estimate.sample_size_per_variant as number) * 2,
			recommended_running_time: estimate.days,
		});
	});

	it("counts a group experiment's groups as its eligible traffic, not their people", async () => {
		// Ten people of five organizations view a page; the experiment splits organizations.
		const p = site(
			Array.from({ length: 10 }, (_, i) => ({
				...view(`m${i}`, on(i), "/pricing"),
				groups: { organization: `org-${i % 5}` },
			})),
		);
		await p.flags.seeGroupTypes(["organization"], Date.parse(NOW));
		const made = await p.create({
			...draft,
			feature_flag_key: "org-test",
			aggregation_group_type_index: 0,
			metrics: [{ type: "mean", name: "Views", source: { event: "$pageview" } }],
		});
		const got = await p.call("POST", `/v0/experiments/${made.id}/estimate`, { traffic: PRICING });
		expect(got.status, JSON.stringify(got.body)).toBe(200);
		expect((got.body.estimate as Estimate).traffic).toMatchObject({ source: "proxy", units: 5 });
	});

	it("leaves a new experiment's test accounts out as the project's default says", async () => {
		const p = site();
		expect((await p.create(draft)).filter_test_accounts).toBe(true);
		await p.call("PATCH", "/v0/project/settings", { test_account_filters_default_checked: false });
		expect((await p.create({ ...draft, feature_flag_key: "second" })).filter_test_accounts).toBe(
			false,
		);
		expect(
			(await p.create({ ...draft, feature_flag_key: "third", filter_test_accounts: true }))
				.filter_test_accounts,
		).toBe(true);
	});
});

describe.skipIf(!hasDuckDb())("the verdict on a kept experiment's results", () => {
	/** The live principlestash experiment: 4 exposed in 6.5 hours, 3 control and 1 test, none subscribing. */
	const exposed = (person: string, variant: string, minutes: number): Made => ({
		person,
		event: "$feature_flag_called",
		at: new Date(Date.parse(NOW) + minutes * 60_000).toISOString(),
		properties: {
			$feature_flag: "post-end-subscribe",
			$feature_flag_response: variant,
			$feature_flag_variant: variant,
		},
	});
	const LIVE = [
		...EVENTS,
		exposed("x1", "control", 10),
		exposed("x2", "control", 60),
		exposed("x3", "test", 180),
		exposed("x4", "control", 360),
	];

	it("is inconclusive on tiny traffic, sized by the estimate its launch kept, and says what to do instead", async () => {
		const p = site(LIVE);
		const made = await p.create({
			name: "post-end-subscribe",
			feature_flag_key: "post-end-subscribe",
			metrics: [{ type: "mean", name: "Subscribes", source: { event: "subscribe" } }],
		});
		const launched = await p.action(made.id, "launch");
		expect(launched.status, JSON.stringify(launched.body)).toBe(200);
		// Two of the 200 visitors before it subscribed: about 17,000 a variant for a 30% change.
		const kept = launched.body.running_time_calculation as Json;
		expect(kept.recommended_sample_size as number).toBeGreaterThan(30_000);
		p.clock.now = Date.parse(NOW) + 6.5 * 3_600_000;
		const results = await p.call("GET", `/v0/experiments/${made.id}/results`);
		expect(results.status, JSON.stringify(results.body)).toBe(200);
		const verdict = results.body.verdict as Json & { sized_for: Json; variants: Json[] };
		expect(verdict).toMatchObject({
			decision: "inconclusive",
			final: false,
			reason: "not_enough_traffic",
			metric: { name: "Subscribes" },
		});
		expect(verdict.sized_for).toMatchObject({ source: "launch" });
		expect(verdict.variants).toEqual([
			expect.objectContaining({ key: "test", outcome: "insufficient", exposures: 1 }),
		]);
		expect(verdict.recommendation).toContain("guarded rollout");
		// The MCP server's `saved_experiment_results` answers the same body.
		expect(verdict.projected_days as number).toBeGreaterThan(1000);
	});

	it("is a final inconclusive past its `max_duration_days`", async () => {
		const p = site(LIVE);
		const made = await p.create({
			name: "post-end-subscribe",
			feature_flag_key: "post-end-subscribe",
			metrics: [{ type: "mean", name: "Subscribes", source: { event: "subscribe" } }],
			max_duration_days: 1,
		});
		await p.action(made.id, "launch");
		p.clock.now = Date.parse(NOW) + 2 * DAY;
		const results = await p.call("GET", `/v0/experiments/${made.id}/results`);
		expect(results.body.verdict).toMatchObject({
			decision: "inconclusive",
			final: true,
			reason: "past_max_duration",
		});
	});
});

describe.skipIf(!hasDuckDb())("a sampled project's estimate (API.md §3.10)", () => {
	/** The events with their visitors kept at one in `n`: each standing for `n`. */
	const sampled = (events: Made[], n: number): Made[] =>
		events.map((event) => ({ ...event, sample_interval: n }));
	/** Each visitor `n` times over, unsampled: as many people as `sampled`'s stand for. */
	const copied = (events: Made[], n: number): Made[] =>
		Array.from({ length: n }, (_, c) =>
			events.map((event) => ({ ...event, person: `${event.person}~${c}` })),
		).flat();
	const asked = async (events: Made[]) => {
		const got = await site(events).call("POST", "/v0/experiments/estimate", {
			metric: SIGNUPS,
			traffic: PRICING,
		});
		expect(got.status, JSON.stringify(got.body)).toBe(200);
		return got.body.estimate as Estimate & { sampled?: Json; guardrails: Json };
	};

	it("sizes its sample in the kept and counts it in people: at 1 in 8, eight times the days of as many people unsampled", async () => {
		const kept = await asked(sampled(EVENTS, 8));
		const copies = await asked(copied(EVENTS, 8));
		// Both: 1,120 people, 80 a day, 5% signing up; 3,314 draws a variant for a 30% change.
		for (const estimate of [kept, copies]) {
			expect(estimate.traffic).toMatchObject({ units: 1120, per_day: 80 });
			expect(estimate.baseline_value as number).toBeCloseTo(0.05, 10);
		}
		// Unsampled, each person a draw: 3,314 people, at 40 a variant a day.
		expect(copies).toMatchObject({
			sample_size_per_variant: 3314,
			recommended_sample_size: 6628,
			days: Math.ceil(3314 / 40),
			guardrails: { min_exposures: 100, days: Math.ceil(100 / 40) },
		});
		expect(copies.sampled).toBeUndefined();
		// Kept 1 in 8, each a draw standing for 8: 3,314 kept, 26,512 people, at 40 a variant a day.
		expect(kept).toMatchObject({
			sample_size_per_variant: 3314 * 8,
			recommended_sample_size: 3314 * 8 * 2,
			days: Math.ceil((3314 * 8) / 40),
			sampled: { people_per_kept: 8, kept_per_variant: 3314 },
			guardrails: { min_exposures: 100, days: Math.ceil((100 * 8) / 40) },
		});
		expect((kept.days as number) / (copies.days as number)).toBeCloseTo(8, 1);
		// As long as an unsampled project with only its kept traffic: 140 people, 10 a day.
		expect(kept.days).toBe((await asked(EVENTS)).days);
		expect(kept.warning).toContain("until each variant has 100 kept, about 800 exposed");
	});

	/** Exposed to `flag`'s `variant` `minutes` after NOW. */
	const exposed = (flag: string, person: string, variant: string, minutes: number): Made => ({
		person,
		event: "$feature_flag_called",
		at: new Date(Date.parse(NOW) + minutes * 60_000).toISOString(),
		properties: {
			$feature_flag: flag,
			$feature_flag_response: variant,
			$feature_flag_variant: variant,
		},
	});
	const SUBSCRIBES = { type: "funnel", name: "Subscribes", steps: [{ event: "subscribe" }] };

	it("keeps the launch's sample in people, which its verdict reads as it is, not counted again", async () => {
		const flag = "sampled-launch";
		const p = site(
			sampled([...EVENTS, exposed(flag, "x1", "control", 10), exposed(flag, "x2", "test", 60)], 8),
		);
		const made = await p.create({
			name: "Sampled launch",
			feature_flag_key: flag,
			metrics: [SUBSCRIBES],
		});
		const launched = await p.action(made.id, "launch");
		expect(launched.status, JSON.stringify(launched.body)).toBe(200);
		const estimate = launched.body.estimate as Estimate & { sampled: Json };
		expect(estimate.sampled).toMatchObject({ people_per_kept: 8 });
		const perVariant = estimate.sample_size_per_variant as number;
		expect(perVariant).toBe((estimate.sampled.kept_per_variant as number) * 8);
		expect(launched.body.running_time_calculation).toMatchObject({
			recommended_sample_size: perVariant * 2,
		});
		// One kept a variant, no statistic: the launch's, in people as kept.
		p.clock.now = Date.parse(NOW) + DAY;
		const results = await p.call("GET", `/v0/experiments/${made.id}/results`);
		expect(results.status, JSON.stringify(results.body)).toBe(200);
		expect(results.body.verdict).toMatchObject({
			sized_for: { source: "launch", sample_per_variant: perVariant },
		});
	});

	it("sizes one running as its verdict does: the kept its control needs, in the people they stand for", async () => {
		// 100 kept a variant over two days, each standing for 8; 10 and 14 of them subscribe.
		const flag = "sampled-running";
		const arm = (variant: string, converts: number): Made[] =>
			Array.from({ length: 100 }, (_, i) => [
				exposed(flag, `${variant}${i}`, variant, i * 28),
				...(i < converts
					? [
							{
								person: `${variant}${i}`,
								event: "subscribe",
								at: exposed(flag, "", "", i * 28 + 5).at,
							},
						]
					: []),
			]).flat();
		const p = site(sampled([...EVENTS, ...arm("control", 10), ...arm("test", 14)], 8));
		const made = await p.create({
			name: "Sampled running",
			feature_flag_key: flag,
			metrics: [SUBSCRIBES],
		});
		expect((await p.action(made.id, "launch")).status).toBe(200);
		p.clock.now = Date.parse(NOW) + 3 * DAY;
		const got = await p.call("POST", `/v0/experiments/${made.id}/estimate`, {});
		expect(got.status, JSON.stringify(got.body)).toBe(200);
		const estimate = got.body.estimate as Estimate & { sampled: Json };
		const results = await p.call("GET", `/v0/experiments/${made.id}/results`);
		expect(results.status, JSON.stringify(results.body)).toBe(200);
		const verdict = results.body.verdict as Json & { sized_for: Json };
		// 10% converting, a 30% change: 1,570 kept a variant (15.70 × 0.09 / 0.03²), 12,560 people.
		expect(estimate).toMatchObject({
			baseline_source: "results",
			sample_size_per_variant: 12_560,
			sampled: { people_per_kept: 8, kept_per_variant: 1570 },
			traffic: { source: "experiment", units: 1600 },
		});
		expect(verdict.sized_for).toMatchObject({ source: "results", sample_per_variant: 12_560 });
		// 800 people a variant of 12,560, at 800 a variant over 3 days.
		expect(estimate.days_remaining).toBe(Math.ceil((12_560 - 800) / (800 / 3)));
	});
});
