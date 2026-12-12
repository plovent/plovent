/**
 * A bandit's contextual policy (API.md §5.59's contextual; `contextual.ts`):
 * its features read from `$request.*` alone, its posterior against exact
 * ones, its seeded draw and its propensities, the three-way split, the
 * doubly robust estimate against one unit at a time, the gate, the
 * strict-consent rule, and `/flags`' evaluation logging what it decided.
 */

import { idPrefixOf } from "@plovent/query";
import { describe, expect, it } from "vitest";
import { BANDIT, type BanditScheduleOf, seeded } from "./bandit.ts";
import {
	type ArmModel,
	CONTEXT_GROUPS,
	CONTEXTUAL,
	choosePolicy,
	clipped,
	contextCodeOf,
	contextOfCode,
	type ContextualDoc,
	contextualMetricProblem,
	contextualOf,
	decideContextual,
	doublyRobust,
	drawChances,
	drawSeed,
	FEATURE_COUNT,
	FEATURE_NAMES,
	featuresOf,
	fitArm,
	logPosterior,
	neutralPrior,
	type PolicyCell,
	policyFor,
	type PolicyScheduleOf,
	type PolicyVersion,
	type PolicyScoring,
	policyVsHoldout,
	scoreOf,
	solveSpd,
	strictCountriesOf,
} from "./contextual.ts";
import { evaluateFlags } from "./evaluate.ts";
import { requestPropertiesOf } from "./request.ts";
import type { FlagDefinition } from "./types.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// A Wednesday.
const START = Date.parse("2026-11-04T00:00:00Z");

/** A UUIDv7 made at `ms`, its random part from `n`. */
const idAt = (ms: number, n: number) =>
	`${idPrefixOf(ms)}-7${(n % 4096).toString(16).padStart(3, "0")}-8${(n % 4096).toString(16).padStart(3, "0")}-${n.toString(16).padStart(12, "0")}`;

const IPHONE =
	"Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const MAC =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";

/** A request as the deployment reads one: its headers, Cloudflare's place, and its page. */
const requestOf = (over: {
	ua?: string;
	language?: string;
	country?: string;
	url?: string;
	referrer?: string;
	returning?: boolean;
}) =>
	requestPropertiesOf({
		headers: new Headers({
			...(over.ua ? { "user-agent": over.ua } : {}),
			...(over.language ? { "accept-language": over.language } : {}),
		}),
		...(over.country ? { place: { country: over.country } } : {}),
		page: {
			url: over.url ?? "https://shop.example/",
			...(over.referrer !== undefined ? { referrer: over.referrer } : {}),
			...(over.returning !== undefined ? { returning: over.returning } : {}),
		},
	});

describe("a policy's context", () => {
	it("has 33 one-hot features and an intercept, each named", () => {
		expect(FEATURE_COUNT).toBe(34);
		expect(FEATURE_NAMES).toHaveLength(34);
		expect(FEATURE_NAMES[0]).toBe("intercept");
		expect(FEATURE_NAMES[1]).toBe("device=mobile");
		expect(FEATURE_NAMES.at(-1)).toBe("made=weekend_night");
		expect(CONTEXT_GROUPS.every((group) => group.levels.length <= 9)).toBe(true);
	});

	it("is read from `$request.*` alone, and the time the id was made", () => {
		// A phone from a paid Google click, in Germany, German first, new, made Wednesday 10:00 UTC.
		const paid = requestOf({
			ua: IPHONE,
			language: "de-DE,de;q=0.9,en;q=0.8",
			country: "DE",
			url: "https://shop.example/?utm_source=google&utm_medium=cpc&gclid=abc",
			referrer: "https://www.google.com/",
			returning: false,
		});
		const code = contextCodeOf(paid, START + 10 * HOUR);
		expect(contextOfCode(code)).toEqual({
			device: "mobile",
			referrer_class: "paid",
			region: "eu",
			language: "de",
			returning: "no",
			utm_source: "google",
			utm_medium: "paid",
			click_id: "google",
			made: "weekday_day",
		});
		// A Mac reached from a newsletter in the US, returning, made Saturday at 22:00 UTC.
		const email = requestOf({
			ua: MAC,
			language: "en-US",
			country: "US",
			url: "https://shop.example/?utm_source=Newsletter&utm_medium=email",
			returning: true,
		});
		expect(contextOfCode(contextCodeOf(email, START + 3 * DAY + 22 * HOUR))).toEqual({
			device: "desktop",
			referrer_class: "email",
			region: "us",
			language: "en",
			returning: "yes",
			utm_source: "other",
			utm_medium: "email",
			made: "weekend_night",
		});
		// Nothing known: every group none, the intercept alone.
		const none = contextCodeOf({}, null);
		expect(none).toBe("000000000");
		expect(featuresOf(none)).toEqual([0]);
		// A person's property is never read, whatever it says.
		expect(contextCodeOf({ $browser: "Chrome", country: "US", device: "mobile" }, null)).toBe(
			"000000000",
		);
		// Each code's features: the intercept and one a group it names.
		expect(featuresOf(code)).toHaveLength(10);
		expect(featuresOf("9x")).toBeNull();
		expect(featuresOf("400000000")).toBeNull();
	});

	it("reads Britain, Canada and the rest apart, and Meta's clicks", () => {
		const of = (country: string) =>
			contextOfCode(contextCodeOf(requestOf({ country }), null))?.region;
		expect([of("GB"), of("CA"), of("FR"), of("JP")]).toEqual(["anglo", "anglo", "eu", "other"]);
		const meta = requestOf({ url: "https://shop.example/?utm_source=ig&fbclid=x" });
		expect(contextOfCode(contextCodeOf(meta, null))).toMatchObject({
			utm_source: "meta",
			click_id: "meta",
		});
	});
});

describe("a policy's posterior", () => {
	it("solves a positive definite system, and refuses one that is not", () => {
		expect(
			solveSpd(
				[
					[4, 2],
					[2, 3],
				],
				[2, 1],
			),
		).toEqual([0.5, 0]);
		expect(
			solveSpd(
				[
					[1, 2],
					[2, 1],
				],
				[1, 1],
			),
		).toBeNull();
	});

	it.each([
		[50, 7, 0.04],
		[500, 70, 0.01],
	])(
		"finds an intercept's exact mode at %i exposed, its Laplace spread near the exact posterior's",
		(n, y, within) => {
			const rows = [{ features: [0], n, y }];
			const prior = { mean: [0], precision: [0.01] };
			const fit = fitArm(rows, prior);
			expect(fit.converged).toBe(true);
			// The exact posterior on a fine grid: its mode, mean and spread.
			const grid: number[] = [];
			const density: number[] = [];
			for (let t = -8; t <= 4; t += 0.0005) {
				grid.push(t);
				density.push(Math.exp(logPosterior([t], rows, prior) - logPosterior(fit.m, rows, prior)));
			}
			const mass = density.reduce((a, b) => a + b, 0);
			const mean = grid.reduce((sum, t, i) => sum + t * (density[i] as number), 0) / mass;
			const variance =
				grid.reduce((sum, t, i) => sum + (t - mean) ** 2 * (density[i] as number), 0) / mass;
			const mode = grid[density.indexOf(Math.max(...density))] as number;
			expect(fit.m[0]).toBeCloseTo(mode, 3);
			// Its mode is where the score is nothing: the log odds less the prior's pull, a hair.
			expect(fit.m[0]).toBeCloseTo(Math.log(y / (n - y)), 1);
			// Skewed at 7 of 50 (3.1% narrow), near exact at ten times as many.
			const laplace = 1 / Math.sqrt((fit.hessian[0] as number[])[0] as number);
			expect(Math.abs(laplace / Math.sqrt(variance) - 1)).toBeLessThan(within);
			expect(Math.abs((fit.m[0] as number) - mean)).toBeLessThan(0.1);
		},
	);

	it("matches the exact two-dimensional posterior's mean, and its spread by the full Hessian", () => {
		// An intercept and one feature: 200 without it converting 10%, 100 with it 25%.
		const rows = [
			{ features: [0], n: 200, y: 20 },
			{ features: [0, 1], n: 100, y: 25 },
		];
		const prior = { mean: [0, 0], precision: [0.01, 1] };
		const fit = fitArm(rows, prior);
		const top = logPosterior(fit.m, rows, prior);
		let mass = 0;
		const mean = [0, 0];
		const square = [0, 0];
		const step = 0.01;
		for (let a = -4; a <= 0; a += step) {
			for (let b = -1.5; b <= 2.5; b += step) {
				const d = Math.exp(logPosterior([a, b], rows, prior) - top);
				mass += d;
				mean[0] = (mean[0] as number) + a * d;
				mean[1] = (mean[1] as number) + b * d;
				square[0] = (square[0] as number) + a * a * d;
				square[1] = (square[1] as number) + b * b * d;
			}
		}
		const exact = mean.map((one) => one / mass);
		const sd = square.map((one, i) => Math.sqrt(one / mass - (exact[i] as number) ** 2));
		expect(Math.abs((fit.m[0] as number) - (exact[0] as number))).toBeLessThan(0.03);
		expect(Math.abs((fit.m[1] as number) - (exact[1] as number))).toBeLessThan(0.03);
		// The full Laplace covariance, H⁻¹: its marginal spreads within 5% of the exact ones.
		const h = fit.hessian;
		const det = (h[0]?.[0] as number) * (h[1]?.[1] as number) - (h[0]?.[1] as number) ** 2;
		const marginal = [
			Math.sqrt((h[1]?.[1] as number) / det),
			Math.sqrt((h[0]?.[0] as number) / det),
		];
		expect(Math.abs((marginal[0] as number) / (sd[0] as number) - 1)).toBeLessThan(0.05);
		expect(Math.abs((marginal[1] as number) / (sd[1] as number) - 1)).toBeLessThan(0.05);
		// What a version keeps, Chapelle and Li's 1/√Hᵢᵢ, is each spread given the others: no wider.
		expect(1 / Math.sqrt(h[1]?.[1] as number)).toBeLessThanOrEqual(marginal[1] as number);
	});

	it("is at the log posterior's peak, its Hessian the curvature there", () => {
		const random = seeded("peak");
		const rows = Array.from({ length: 40 }, () => {
			const features = [0, ...[1, 4, 12, 20].filter(() => random() < 0.5)];
			const n = 20 + Math.floor(random() * 80);
			return { features, n, y: Math.floor(random() * n * 0.3) };
		});
		const fit = fitArm(rows);
		const prior = neutralPrior();
		const f = (m: number[]) => logPosterior(m, rows, prior);
		const e = 1e-4;
		for (const i of [0, 1, 4, 12, 20, 33]) {
			const up = [...fit.m];
			const down = [...fit.m];
			up[i] = (up[i] as number) + e;
			down[i] = (down[i] as number) - e;
			// The score is nothing at the mode, and the second difference is the Hessian's diagonal.
			expect(Math.abs((f(up) - f(down)) / (2 * e))).toBeLessThan(1e-4);
			const curvature = -(f(up) - 2 * f(fit.m) + f(down)) / (e * e);
			expect(curvature).toBeCloseTo((fit.hessian[i] as number[])[i] as number, 0);
		}
		// A feature none of its rows has is its prior's: centred on nothing, spread 1.
		expect(fit.m[33]).toBeCloseTo(0, 6);
		expect((fit.hessian[33] as number[])[33]).toBeCloseTo(1, 9);
	});

	it("recovers coefficients it was drawn from", () => {
		const random = seeded("recover");
		const truth = Array.from({ length: FEATURE_COUNT }, () => 0);
		truth[0] = -2.2;
		truth[1] = 0.8; // device=mobile
		truth[11] = -0.6; // region=eu
		const rows: Array<{ features: number[]; n: number; y: number }> = [];
		for (let i = 0; i < 400; i++) {
			const features = [0, ...(random() < 0.5 ? [1] : [3]), ...(random() < 0.4 ? [11] : [12])];
			const p = 1 / (1 + Math.exp(-features.reduce((sum, j) => sum + (truth[j] as number), 0)));
			const n = 200;
			let y = 0;
			for (let k = 0; k < n; k++) if (random() < p) y++;
			rows.push({ features, n, y });
		}
		const fit = fitArm(rows);
		// The intercept and each group's levels are one sum apart: their contrasts are what is told.
		expect((fit.m[1] as number) - (fit.m[3] as number)).toBeCloseTo(0.8, 1);
		expect((fit.m[11] as number) - (fit.m[12] as number)).toBeCloseTo(-0.6, 1);
	});
});

/** A model whose arm `key` scores its intercept `base`, and `mobile` more on a phone. */
const model = (key: string, base: number, mobile = 0, s = 0.1): ArmModel => ({
	key,
	m: Array.from({ length: FEATURE_COUNT }, (_, i) => (i === 0 ? base : i === 1 ? mobile : 0)),
	s: Array.from({ length: FEATURE_COUNT }, () => s),
});

const SCORING: Extract<PolicyScoring, { mode: "policy" }> = {
	mode: "policy",
	version: 3,
	context: "100000000",
	features: [0, 1],
	arms: [model("control", -2, 0, 0.3), model("a", -2.1, 0.2, 0.3), model("b", -2.3, 0, 0.3)],
	holdout: 5,
	uniform: 10,
};

describe("a policy's draw", () => {
	it("is the same for the same visitor and version, and another's for another", () => {
		const one = choosePolicy(SCORING, "control", 0.6, drawSeed(9, 3, "v1"));
		expect(choosePolicy(SCORING, "control", 0.6, drawSeed(9, 3, "v1"))).toEqual(one);
		const seen = new Set<string>();
		for (let i = 0; i < 200; i++)
			seen.add(choosePolicy(SCORING, "control", 0.6, drawSeed(9, 3, `v${i}`)).key);
		expect(seen.size).toBe(3);
	});

	it("draws each arm as often as its propensity says", () => {
		const chances = drawChances(SCORING.arms.map((arm) => scoreOf(arm, SCORING.features)));
		expect(chances.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 12);
		const counts: Record<string, number> = { control: 0, a: 0, b: 0 };
		const draws = 40_000;
		for (let i = 0; i < draws; i++) {
			const chosen = choosePolicy(SCORING, "control", 0.99, drawSeed(9, 3, `visitor-${i}`));
			counts[chosen.key] = (counts[chosen.key] as number) + 1;
		}
		for (const [i, arm] of SCORING.arms.entries()) {
			expect(Math.abs((counts[arm.key] as number) / draws - (chances[i] as number))).toBeLessThan(
				0.01,
			);
		}
	});

	it("logs the uniform slice's and the policy's chances mixed, clipped, and none for the holdout", () => {
		const chances = drawChances(SCORING.arms.map((arm) => scoreOf(arm, SCORING.features)));
		const mixed = (i: number) => 0.1 / 0.95 / 3 + (0.85 / 0.95) * (chances[i] as number);
		expect(choosePolicy(SCORING, "control", 0.01, "s")).toEqual({
			key: "control",
			allocation: "holdout",
			propensity: null,
		});
		// The uniform slice's thirds: [0.05, 0.0833), [0.0833, 0.1167), [0.1167, 0.15).
		const uniform = [0.06, 0.1, 0.14].map((h) => choosePolicy(SCORING, "control", h, "s"));
		expect(uniform.map((one) => one.key)).toEqual(["control", "a", "b"]);
		expect(uniform.map((one) => one.allocation)).toEqual(["uniform", "uniform", "uniform"]);
		expect(uniform.map((one) => one.propensity)).toEqual([0, 1, 2].map((i) => clipped(mixed(i))));
		const policy = choosePolicy(SCORING, "control", 0.5, "s");
		expect(policy.allocation).toBe("policy");
		expect(policy.propensity).toBe(
			clipped(mixed(SCORING.arms.findIndex((one) => one.key === policy.key))),
		);
		expect([clipped(0.001), clipped(0.999), clipped(0.123456789)]).toEqual([0.02, 0.98, 0.12346]);
	});

	it("clips where seven arms leave the uniform slice under 2% an arm", () => {
		const seven: typeof SCORING = {
			...SCORING,
			arms: Array.from({ length: 7 }, (_, i) => model(`v${i}`, i === 0 ? 0 : -6, 0, 0.01)),
		};
		const chosen = choosePolicy(seven, "v0", 0.06, "s");
		// (10/95)/7 is 1.5% for an arm the policy never draws: logged at 2%.
		expect(chosen.key).toBe("v0");
		const starved = choosePolicy(seven, "v0", 0.07, "s");
		expect(starved.key).not.toBe("v0");
		expect(starved.propensity).toBe(CONTEXTUAL.clip_low);
	});

	it("splits those it scores 5%, 10% and 85% by the experiment's hash, the uniform slice evenly", () => {
		const random = seeded("split");
		const counts: Record<string, number> = { holdout: 0, uniform: 0, policy: 0 };
		const arms: Record<string, number> = { control: 0, a: 0, b: 0 };
		const n = 60_000;
		for (let i = 0; i < n; i++) {
			const chosen = choosePolicy(SCORING, "control", random(), `s${i}`);
			counts[chosen.allocation] = (counts[chosen.allocation] as number) + 1;
			if (chosen.allocation === "uniform") arms[chosen.key] = (arms[chosen.key] as number) + 1;
		}
		expect((counts.holdout as number) / n).toBeCloseTo(0.05, 2);
		expect((counts.uniform as number) / n).toBeCloseTo(0.1, 2);
		expect((counts.policy as number) / n).toBeCloseTo(0.85, 2);
		for (const one of Object.values(arms))
			expect(one / (counts.uniform as number)).toBeCloseTo(1 / 3, 1);
	});
});

const POLICY_DOC: ContextualDoc = {
	holdout_share: 5,
	uniform_share: 10,
	lookback_days: 14,
	min_conversions: 1_000,
	versions: [],
	version_count: 0,
	last: null,
};

describe("a policy's settings", () => {
	it("takes its defaults and its bounds", () => {
		expect(contextualOf({})).toEqual({ doc: POLICY_DOC });
		expect(contextualOf({ min_conversions: 100, lookback_days: 7 })).toMatchObject({
			doc: { min_conversions: 100, lookback_days: 7 },
		});
		expect(contextualOf({ holdout_share: 2 })).toMatchObject({
			attr: "bandit.contextual.holdout_share",
		});
		expect(contextualOf({ uniform_share: 25 })).toMatchObject({
			attr: "bandit.contextual.uniform_share",
		});
		expect(contextualOf({ lookback_days: 60 })).toMatchObject({
			attr: "bandit.contextual.lookback_days",
		});
		expect(contextualOf({ min_conversions: 10 })).toMatchObject({
			attr: "bandit.contextual.min_conversions",
		});
		expect(contextualOf({ person: true })).toMatchObject({ attr: "bandit.contextual.person" });
		expect(contextualOf([])).toMatchObject({ attr: "bandit.contextual" });
	});

	it("learns one conversion: a funnel of one step", () => {
		expect(contextualMetricProblem({ type: "funnel", steps: [{ event: "buy" }] })).toBeNull();
		expect(contextualMetricProblem({ type: "funnel", steps: [{}, {}] })).toMatch(/one step/);
		expect(contextualMetricProblem({ type: "mean", source: {} })).toMatch(/one step/);
		expect(contextualMetricProblem(undefined)).toMatch(/give it one/);
	});

	it("reads a project's strict-consent countries where it counts by country, Germany unless it says", () => {
		const byCountry = { consent_before_answer: "by_country" };
		expect(strictCountriesOf(byCountry)).toEqual(["DE"]);
		expect(strictCountriesOf({ ...byCountry, consent_strict_countries: ["fr", "AT", 3] })).toEqual([
			"FR",
			"AT",
		]);
		expect(strictCountriesOf({ ...byCountry, consent_strict_countries: [] })).toEqual([]);
	});

	it("reads none where the project counts as PostHog's cookieless mode does, the default, whatever its list", () => {
		expect(strictCountriesOf({})).toEqual([]);
		expect(strictCountriesOf({ consent_before_answer: "hash" })).toEqual([]);
		expect(strictCountriesOf({ consent_strict_countries: ["DE", "AT"] })).toEqual([]);
	});
});

const KEYS = ["control", "a", "b"];

const SCHEDULE = (
	versions: PolicyVersion[] = [
		{ version: 1, from: START + DAY, at: START + DAY, arms: [...SCORING.arms] },
	],
): PolicyScheduleOf => ({
	holdout: 5,
	uniform: 10,
	strict: ["DE"],
	versions,
});

describe("whom a policy scores", () => {
	const subject = (over: Partial<Parameters<typeof policyFor>[1]> = {}) => ({
		distinctId: idAt(START + 2 * DAY, 1),
		request: requestOf({ ua: IPHONE, country: "US" }),
		cookieless: false,
		madeAt: START + 2 * DAY,
		...over,
	});

	it("scores an id made under its version by that version's arms", () => {
		const found = policyFor(SCHEDULE(), subject(), KEYS);
		expect(found).toMatchObject({ mode: "policy", version: 1, holdout: 5, uniform: 10 });
	});

	it("logs the plain split of an id made before its first version, or after the gate closed", () => {
		expect(policyFor(SCHEDULE(), subject({ madeAt: START + HOUR }), KEYS)).toMatchObject({
			mode: "plain",
		});
		const closed = SCHEDULE([
			{ version: 1, from: START + DAY, at: START + DAY, arms: [...SCORING.arms] },
			{ version: 2, from: START + 3 * DAY, at: START + 3 * DAY, arms: null },
		]);
		expect(policyFor(closed, subject({ madeAt: START + 4 * DAY }), KEYS)).toMatchObject({
			mode: "plain",
		});
		expect(policyFor(closed, subject(), KEYS)).toMatchObject({ mode: "policy", version: 1 });
	});

	it("scores an id older than every kept version by the oldest kept, once the first is gone", () => {
		const kept = SCHEDULE([
			{ version: 7, from: START + DAY, at: START + DAY, arms: [...SCORING.arms] },
		]);
		expect(policyFor(kept, subject({ madeAt: START }), KEYS)).toMatchObject({
			mode: "policy",
			version: 7,
		});
	});

	it("scores no one in a strict-consent country, cookieless, carried or whose id says no time, nor logs them", () => {
		const german = subject({ request: requestOf({ ua: IPHONE, country: "DE" }) });
		expect(policyFor(SCHEDULE(), german, KEYS)).toBeUndefined();
		expect(policyFor({ ...SCHEDULE(), strict: ["US"] }, subject(), KEYS)).toBeUndefined();
		expect(policyFor({ ...SCHEDULE(), strict: [] }, german, KEYS)).toMatchObject({
			mode: "policy",
		});
		expect(policyFor(SCHEDULE(), subject({ cookieless: true }), KEYS)).toBeUndefined();
		expect(policyFor(SCHEDULE(), subject({ madeAt: null }), KEYS)).toBeUndefined();
	});

	it("leaves a rule whose variants are not its arms' to the plain split", () => {
		expect(policyFor(SCHEDULE(), subject(), ["control", "a"])).toMatchObject({ mode: "plain" });
	});
});

const FLAG: FlagDefinition = {
	id: 1,
	key: "hero",
	active: true,
	version: 1,
	filters: {
		version: 2,
		return_type: "string",
		default_value: null,
		rules: [
			{
				id: "rule-hero",
				rule_type: "experiment",
				targeting: { properties: [] },
				experiment_id: 9,
				paused: false,
				rollout_percentage: 100,
				on_rollout_miss: "return_default",
				assignment_algorithm: "sha1_60_v1",
				seed: "hero-seed",
				variants: [
					{ key: "control", weight: 20, value: "control" },
					{ key: "a", weight: 40, value: "a" },
					{ key: "b", weight: 40, value: "b" },
				],
			},
		],
	},
};

const BANDITS: Record<string, BanditScheduleOf> = {
	"9": {
		keys: KEYS,
		versions: [{ version: 1, from: null, weights: [20, 40, 40] }],
		contextual: SCHEDULE(),
	},
};

async function outcomeOf(distinctId: string, request: Record<string, unknown>, extra: object = {}) {
	const { flags } = await evaluateFlags(
		[FLAG],
		{ distinctId, personProperties: {}, complete: true, request, ...extra },
		{ timezone: "UTC", now: START + 5 * DAY, explicitExactMatching: true, bandits: BANDITS },
	);
	return flags.get("hero")?.outcome;
}

describe("`/flags` under a policy", () => {
	const us = requestOf({ ua: IPHONE, country: "US", language: "en" });

	it("says how it decided, the same for the same visitor, and its arm is one of the rule's", async () => {
		const id = idAt(START + 2 * DAY, 5);
		const first = await outcomeOf(id, us);
		expect(first).toMatchObject({
			reason: "experiment_split",
			policy: { version: 1, context: contextCodeOf(us, START + 2 * DAY) },
		});
		expect(await outcomeOf(id, us)).toEqual(first);
		const allocations = new Set<string>();
		for (let i = 0; i < 300; i++) {
			const outcome = await outcomeOf(idAt(START + 2 * DAY, i), us);
			if (outcome?.reason !== "experiment_split" || !outcome.policy)
				throw new Error("a policy's split expected");
			allocations.add(outcome.policy.allocation);
			if (outcome.policy.allocation === "holdout") {
				expect(outcome.variant_key).toBe("control");
				expect(outcome.policy.propensity).toBeNull();
			} else {
				expect(outcome.policy.propensity).toBeGreaterThanOrEqual(CONTEXTUAL.clip_low);
			}
		}
		expect([...allocations].sort()).toEqual(["holdout", "policy", "uniform"]);
	});

	it("logs the plain split's share as the propensity of one it does not score yet", async () => {
		const outcome = await outcomeOf(idAt(START + HOUR, 3), us);
		if (outcome?.reason !== "experiment_split") throw new Error("a split expected");
		expect(outcome.weights_version).toBe(1);
		expect(outcome.policy).toEqual({
			version: 0,
			allocation: "plain",
			propensity: outcome.variant_key === "control" ? 0.2 : 0.4,
			context: contextCodeOf(us, START + HOUR),
		});
	});

	it("neither scores nor logs one in a strict-consent country, a cookieless or carried visitor or a bot", async () => {
		const german = requestOf({ ua: IPHONE, country: "DE" });
		const id = idAt(START + 2 * DAY, 5);
		const there = await outcomeOf(id, german);
		expect(there).toMatchObject({ reason: "experiment_split", weights_version: 1 });
		expect(there).not.toHaveProperty("policy");
		const cookieless = await outcomeOf(id, us, { cookieless: true });
		expect(cookieless).not.toHaveProperty("policy");
		// One carried from a cookieless visit is hashed as that visit's day: never scored nor logged.
		const carried = await outcomeOf(id, us, { hashKey: "cookieless-day-hash" });
		expect(carried).toMatchObject({ reason: "experiment_split" });
		expect(carried).not.toHaveProperty("policy");
		const bot = await outcomeOf(id, us, { bot: true });
		expect(bot?.reason).toBe("bot_control");
		// An id made ahead of the clock says no time until its time comes: the plain split's.
		const ahead = await outcomeOf(idAt(START + 7 * DAY, 5), us);
		expect(ahead).toMatchObject({ reason: "experiment_split", weights_version: 1 });
		expect(ahead).not.toHaveProperty("policy");
	});

	it("shows the control, unlogged, where the policy's arm was cut since", async () => {
		const cut = async (id: string) => {
			const { flags } = await evaluateFlags(
				[FLAG],
				{ distinctId: id, personProperties: {}, complete: true, request: us },
				{
					timezone: "UTC",
					now: START + 5 * DAY,
					explicitExactMatching: true,
					bandits: BANDITS,
					endedCuts: { "9": ["a", "b"] },
				},
			);
			return flags.get("hero")?.outcome;
		};
		const reasons = new Set<string>();
		for (let i = 0; i < 100; i++) {
			const outcome = await cut(idAt(START + 2 * DAY, i));
			reasons.add(outcome?.reason ?? "");
			if (outcome?.reason === "arm_cut") expect(outcome.variant_key).toBe("control");
		}
		expect(reasons.has("arm_cut")).toBe(true);
	});
});

/** Units one at a time, each its context, arm, allocation, half, propensity and outcome. */
interface Unit {
	context: string;
	arm: string;
	allocation: PolicyCell["allocation"];
	fold: 0 | 1;
	p: number | null;
	y: 0 | 1;
}

/** Units summed into cells as the query sums them. */
function cellsOfUnits(units: readonly Unit[]): PolicyCell[] {
	const cells = new Map<string, PolicyCell>();
	for (const unit of units) {
		const key = `${unit.allocation}/${unit.context}/${unit.arm}/${unit.fold}`;
		const cell = cells.get(key) ?? {
			allocation: unit.allocation,
			context: unit.context,
			variant: unit.arm,
			fold: unit.fold,
			n: 0,
			y: 0,
			sw: 0,
			swy: 0,
			sww: 0,
			swwy: 0,
		};
		const w = unit.p === null ? 0 : 1 / unit.p;
		cell.n += 1;
		cell.y += unit.y;
		cell.sw += w;
		cell.swy += w * unit.y;
		cell.sww += w * w;
		cell.swwy += w * w * unit.y;
		cells.set(key, cell);
	}
	return [...cells.values()];
}

describe("a doubly robust estimate", () => {
	it("is each unit's ψ summed, its square too, from the cells alone", () => {
		const random = seeded("dr");
		const contexts = ["100000000", "300000000", "120000000"];
		const units: Unit[] = Array.from({ length: 500 }, () => {
			const allocation = (["plain", "uniform", "policy", "holdout"] as const)[
				Math.floor(random() * 4)
			] as Unit["allocation"];
			return {
				context: contexts[Math.floor(random() * 3)] as string,
				arm: allocation === "holdout" ? "control" : (KEYS[Math.floor(random() * 3)] as string),
				allocation,
				fold: random() < 0.5 ? 0 : 1,
				p: allocation === "holdout" ? null : 0.1 + random() * 0.6,
				y: random() < 0.2 ? 1 : 0,
			};
		});
		const models = SCORING.arms;
		const q = (context: string, arm: number) => {
			const features = featuresOf(context) as number[];
			return 1 / (1 + Math.exp(-scoreOf(models[arm] as ArmModel, features).mean));
		};
		const policy = (context: string) =>
			drawChances(models.map((one) => scoreOf(one, featuresOf(context) as number[])));
		for (const [target, minus] of [
			[(_context: string) => [0, 1, 0], undefined],
			[policy, undefined],
			[policy, (_context: string) => [0, 0, 1]],
		] as const) {
			let sum = 0;
			let squares = 0;
			let n = 0;
			for (const unit of units) {
				if (unit.allocation === "holdout") continue;
				const t = target(unit.context);
				const u = minus?.(unit.context) ?? [0, 0, 0];
				const b = KEYS.indexOf(unit.arm);
				const w = 1 / (unit.p as number);
				let psi = 0;
				for (let a = 0; a < 3; a++)
					psi += ((t[a] as number) - (u[a] as number)) * q(unit.context, a);
				psi += ((t[b] as number) - (u[b] as number)) * w * (unit.y - q(unit.context, b));
				sum += psi;
				squares += psi * psi;
				n++;
			}
			const read = doublyRobust(
				cellsOfUnits(units),
				models,
				(features, context) => target(context),
				minus ? (features, context) => minus(context) : undefined,
			);
			expect(read.n).toBe(n);
			expect(read.sum).toBeCloseTo(sum, 8);
			expect(read.squares).toBeCloseTo(squares, 6);
		}
	});

	it("reads the policy against its holdout by a plain two-sample test", () => {
		const cells = (allocation: PolicyCell["allocation"], n: number, y: number): PolicyCell => ({
			allocation,
			context: "000000000",
			variant: "control",
			fold: 0,
			n,
			y,
			sw: 0,
			swy: 0,
			sww: 0,
			swwy: 0,
		});
		const ab = policyVsHoldout([cells("policy", 10_000, 1_200), cells("holdout", 1_000, 100)]);
		expect(ab.status).toBe("better");
		expect(ab.difference).toBeCloseTo(0.02, 10);
		const se = Math.sqrt((0.12 * 0.88) / 10_000 + (0.1 * 0.9) / 1_000);
		expect(ab.interval?.[0]).toBeCloseTo(0.02 - 1.959963984540054 * se, 10);
		expect(policyVsHoldout([cells("policy", 50, 5), cells("holdout", 50, 5)]).status).toBe(
			"too_few",
		);
	});
});

describe("a policy's gate", () => {
	const cell = (variant: string, y: number, fold: 0 | 1 = 0): PolicyCell => ({
		allocation: "uniform",
		context: "100000000",
		variant,
		fold,
		n: y * 10,
		y,
		sw: y * 10 * 3,
		swy: y * 3,
		sww: y * 10 * 9,
		swwy: y * 9,
	});
	const full = (y: number) => KEYS.flatMap((key) => [cell(key, y / 2, 0), cell(key, y / 2, 1)]);

	it("keeps the plain bandit, said plainly, until every arm has its conversions", () => {
		const under = decideContextual({
			doc: POLICY_DOC,
			live: KEYS,
			cells: full(998),
			paused: false,
			now: START,
		});
		expect(under.version).toBeUndefined();
		expect(under.step.status).toBe("learning");
		expect(under.step.detail).toMatch(
			/^Plain bandit: .*1,000 conversions in the last 14 days; the fewest now is control's, 998\./u,
		);
		expect(under.step.conversions).toEqual({ control: 998, a: 998, b: 998 });
	});

	it("opens past it, writing a version every arm's model is in, applied after the bandit's lead", () => {
		const open = decideContextual({
			doc: POLICY_DOC,
			live: KEYS,
			cells: full(1_000),
			paused: false,
			now: START,
		});
		expect(open.step.status).toBe("active");
		expect(open.version).toMatchObject({ version: 1, from: START + BANDIT.lead_ms, at: START });
		expect(open.version?.arms?.map((arm) => arm.key)).toEqual(KEYS);
		expect(open.version?.arms?.[0]?.m).toHaveLength(FEATURE_COUNT);
		// Its estimates, the best single arm always beside the policy.
		expect(open.step.estimates?.best_arm).not.toBeNull();
		expect(open.step.estimates?.context_value?.said).toBeTypeOf("string");
		// A version a week of six-hour gaps: none again before the gap.
		const doc = {
			...POLICY_DOC,
			versions: [open.version as NonNullable<typeof open.version>],
			version_count: 1,
		};
		expect(
			decideContextual({ doc, live: KEYS, cells: full(1_000), paused: false, now: START + HOUR })
				.version,
		).toBeUndefined();
		expect(
			decideContextual({
				doc,
				live: KEYS,
				cells: full(1_000),
				paused: false,
				now: START + CONTEXTUAL.version_gap_ms,
			}).version?.version,
		).toBe(2);
		// Fallen under it, new visitors are the plain bandit's: a version with no arms.
		const closed = decideContextual({
			doc,
			live: KEYS,
			cells: full(400),
			paused: false,
			now: START + DAY,
		});
		expect(closed.step.status).toBe("learning");
		expect(closed.version).toMatchObject({ version: 2, arms: null });
		// Paused, nothing is written.
		expect(
			decideContextual({ doc, live: KEYS, cells: full(400), paused: true, now: START + DAY }),
		).toEqual({
			step: expect.objectContaining({ status: "paused" }),
		});
	});

	it("counts only live arms, and each one's every allocation", () => {
		const cells = [...full(1_200), { ...cell("c", 10), allocation: "policy" as const }];
		const read = decideContextual({
			doc: POLICY_DOC,
			live: ["control", "a"],
			cells,
			paused: false,
			now: START,
		});
		expect(read.step.conversions).toEqual({ control: 1_200, a: 1_200 });
		expect(read.step.status).toBe("active");
	});
});
