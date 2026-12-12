/**
 * A bandit's contextual policy (API.md §5.59's contextual): once each arm has
 * converted enough, the visitors it can score are
 * shown the arm a model of their request's context draws for them, read
 * honestly against a holdout that never moves and a uniform slice that
 * never learns. Pure: what the policy is, how a visitor is scored, how it
 * is trained and how it is read; `evaluate.ts` scores, `banditrun.ts`
 * trains it in the bandit's own update, `experimentdesk.ts` keeps it.
 *
 * - **The model**: per arm, Bayesian logistic regression of a conversion on
 *   33 one-hot features of the request (`CONTEXT_GROUPS`) and an
 *   intercept, its prior N(0, 1) on each feature, its posterior Laplace's:
 *   the mode by Newton's method on the full Hessian, each coefficient's
 *   spread its diagonal's, as Chapelle and Li's Thompson sampling for
 *   display ads keeps it (NeurIPS 2011, Algorithm 3), so a version is a
 *   mean and a spread a feature, about half a kilobyte an arm.
 * - **Its features** are `$request.*` alone (FLAGS.md §3): device, referrer class,
 *   region, language, returning, UTM source and medium, the kind of click
 *   id, and the part of the week the visitor's id was made in. Never a
 *   person's properties. A visitor in a strict-consent country
 *   (`consent_strict_countries`) is not scored and has nothing of their
 *   request logged: they are split as the plain bandit splits them.
 * - **Scoring**: each arm's score is Normal (its features' means summed, and
 *   their variances), drawn by a generator seeded with the experiment, the
 *   version and the visitor, so `/flags`, the site's Worker and a replay of
 *   the logs give the same arm; the arm drawn highest is shown. Its chance
 *   of being drawn, the policy's propensity, is the one-dimensional integral
 *   of each arm's density over the others' distribution functions.
 * - **Stickiness, decided**: by visitor, as the plain bandit is: scored by
 *   the version current when their id was made (a UUIDv7's time,
 *   `@plovent/query`'s `madeAtOf`), with a draw of their own, so the same
 *   visitor in the same context sees the same arm across visits. An id that
 *   says no time, a cookieless or carried visitor's, is the plain bandit's.
 *   A visit's later page reads its own referrer (`internal`), so it may be
 *   scored apart; session stickiness waits on the same id-less session
 *   context cookie as a router's, an open question.
 * - **The split** of those it scores: a fixed holdout (5%) shown the
 *   control, a uniform slice (10%) shown an arm at random, and the policy
 *   the rest, by the experiment's own hash. Each exposure logs its version,
 *   its allocation, its context and its propensity, the uniform and the
 *   policy's mixed as they were served, clipped to [0.02, 0.98].
 * - **The gate**: the policy scores only once every live arm has
 *   `min_conversions` (1,000) in the lookback (14 days); until then, and
 *   once it falls under, the plain bandit splits everyone, said plainly.
 * - **Its reading**: the policy against the holdout by a plain two-sample
 *   test; each arm for everyone, the policy as learned, and the best single
 *   arm, each by a doubly robust estimate, cross-fitted on two halves of
 *   the visitors, so whether context adds anything is read from data its
 *   model never saw.
 */

import { BANDIT, normalDraw, seeded } from "./bandit.ts";
import { normalCdf } from "./optimizer.ts";

/** A contextual policy's settings and limits (API.md §5.59's contextual). */
export const CONTEXTUAL = {
	/** Percent of those it scores held in the control, unsplit: the policy's A/B baseline. */
	holdout_share: 5,
	/** Percent shown an arm uniformly at random: what the estimates lean on, never steered. */
	uniform_share: 10,
	/** Each share's bounds. */
	min_share: 5,
	max_share: 20,
	/** Conversions each live arm has in the lookback before the policy scores anyone. */
	min_conversions: 1_000,
	/** That setting's bounds: a lower gate is for a test project, never a recommendation. */
	least_conversions: 100,
	most_conversions: 100_000,
	/** Days of exposures each training reads, and their bounds. */
	lookback_days: 14,
	min_lookback_days: 7,
	max_lookback_days: 28,
	/** A logged propensity's bounds: an estimate's weights are at most 50. */
	clip_low: 0.02,
	clip_high: 0.98,
	/** Versions evaluation carries; an id made before the oldest is scored by it. */
	kept_versions: 28,
	/** The least time between two versions: 28 span a week at least. */
	version_gap_ms: 6 * 3_600_000,
	/** The prior's precision on each feature's coefficient, N(0, 1) on the logit scale. */
	prior_precision: 1,
	/** And on the intercept: nearly flat. */
	intercept_precision: 0.01,
	/** Newton's steps at most, and when it has converged. */
	newton_steps: 60,
	newton_tolerance: 1e-9,
	/** Simpson's points over a standard normal's ±8 for a propensity. */
	quadrature_points: 161,
	/** The fewest exposed in the holdout and the policy each before their test reads anything. */
	least_ab: 100,
	/** Cells a training reads at most: its query's rows, the busiest kept. */
	most_cells: 20_000,
} as const;

/** How one exposed was allocated: the plain bandit's split, or the policy's three. */
export const ALLOCATIONS = ["plain", "holdout", "uniform", "policy"] as const;
export type Allocation = (typeof ALLOCATIONS)[number];

/** The allocations the policy's own split makes: what the bandit's own reading leaves out. */
export const POLICY_ALLOCATIONS: readonly Allocation[] = ["holdout", "uniform", "policy"];

// ---------------------------------------------------------------------------
// Features.

/**
 * The context's features, one group a request property, each one-hot over
 * its levels: a request with none of a group's levels has none of its
 * features, the intercept carrying it. 33 in all, beside the intercept.
 */
export const CONTEXT_GROUPS = [
	{ name: "device", levels: ["mobile", "tablet", "desktop"] },
	{
		name: "referrer_class",
		levels: ["paid", "search", "social", "email", "referral", "direct", "internal"],
	},
	{ name: "region", levels: ["eu", "us", "anglo", "other"] },
	{ name: "language", levels: ["en", "es", "de", "fr"] },
	{ name: "returning", levels: ["yes", "no"] },
	{ name: "utm_source", levels: ["google", "meta", "other"] },
	{ name: "utm_medium", levels: ["paid", "email", "social"] },
	{ name: "click_id", levels: ["google", "meta", "other"] },
	{ name: "made", levels: ["weekday_day", "weekday_night", "weekend_day", "weekend_night"] },
] as const;

/** Each group's first feature's index; the intercept is 0. */
const OFFSETS: readonly number[] = CONTEXT_GROUPS.reduce<number[]>((offsets, group, i) => {
	offsets.push(
		i === 0
			? 1
			: (offsets[i - 1] as number) +
					(CONTEXT_GROUPS[i - 1] as { levels: readonly string[] }).levels.length,
	);
	return offsets;
}, []);

/** The model's dimensions: the intercept and every feature. */
export const FEATURE_COUNT =
	1 + CONTEXT_GROUPS.reduce((sum, group) => sum + group.levels.length, 0);

/** Each feature's name, in the model's order: `intercept`, then `device=mobile` and on. */
export const FEATURE_NAMES: readonly string[] = [
	"intercept",
	...CONTEXT_GROUPS.flatMap((group) => group.levels.map((level) => `${group.name}=${level}`)),
];

/** A context's code: one digit a group, its level's place from 1, 0 for none. */
const CODE = new RegExp(
	`^${CONTEXT_GROUPS.map((group) => `[0-${group.levels.length}]`).join("")}$`,
	"u",
);

const PAID_MEDIUMS = new Set([
	"cpc",
	"ppc",
	"cpm",
	"cpv",
	"cpa",
	"display",
	"banner",
	"paid",
	"paidsearch",
	"paid_search",
	"paid-search",
	"paidsocial",
	"paid_social",
	"paid-social",
]);
const EMAIL_MEDIUMS = new Set(["email", "e-mail", "e_mail", "newsletter"]);
const SOCIAL_MEDIUMS = new Set(["social", "social-media", "social_media", "organic_social", "sm"]);
const GOOGLE_SOURCES = new Set(["google", "adwords", "googleads", "google_ads", "google-ads"]);
const META_SOURCES = new Set(["facebook", "fb", "instagram", "ig", "meta", "messenger"]);
const GOOGLE_CLICKS = new Set(["gclid", "gbraid", "wbraid", "dclid", "gclsrc"]);
const META_CLICKS = new Set(["fbclid", "igshid"]);
const ANGLO = new Set(["GB", "CA", "AU", "NZ"]);

/** A request property's text, trimmed and lower case; null for none. */
function textOf(request: Readonly<Record<string, unknown>>, name: string): string | null {
	const value = request[`$request.${name}`];
	if (typeof value !== "string") return null;
	const text = value.trim().toLowerCase();
	return text === "" ? null : text;
}

/** A level's place in its group, from 1; 0 for none. */
const place = (group: number, level: string | null): number =>
	level === null
		? 0
		: (CONTEXT_GROUPS[group] as { levels: readonly string[] }).levels.indexOf(level) + 1;

/** The part of the week an id was made in, UTC: weekday or weekend, 06:00 to 18:00 or not. */
function madeLevel(madeAt: number | null): string | null {
	if (madeAt === null || !Number.isFinite(madeAt)) return null;
	const at = new Date(madeAt);
	const weekend = at.getUTCDay() === 0 || at.getUTCDay() === 6;
	const day = at.getUTCHours() >= 6 && at.getUTCHours() < 18;
	return `${weekend ? "weekend" : "weekday"}_${day ? "day" : "night"}`;
}

/**
 * A request's context, as its code: its `$request.*` properties
 * (`request.ts`), and the time the visitor's id was made, which a
 * visitor keeps across their visits. Nine digits, what an exposure logs.
 */
export function contextCodeOf(
	request: Readonly<Record<string, unknown>>,
	madeAt: number | null,
): string {
	const device = textOf(request, "device");
	const referrer = textOf(request, "referrer_class");
	const country = textOf(request, "country")?.toUpperCase() ?? null;
	const region =
		request["$request.is_eu"] === true
			? "eu"
			: country === "US"
				? "us"
				: country !== null && ANGLO.has(country)
					? "anglo"
					: country !== null
						? "other"
						: null;
	const returning = request["$request.returning"];
	const source = textOf(request, "utm_source");
	const medium = textOf(request, "utm_medium");
	const click = textOf(request, "click_id_kind");
	const levels = [
		device === "mobile" || device === "tablet" || device === "desktop" ? device : null,
		referrer,
		region,
		textOf(request, "language"),
		returning === true ? "yes" : returning === false ? "no" : null,
		source === null
			? null
			: GOOGLE_SOURCES.has(source)
				? "google"
				: META_SOURCES.has(source)
					? "meta"
					: "other",
		medium === null
			? null
			: PAID_MEDIUMS.has(medium) || medium.startsWith("paid")
				? "paid"
				: EMAIL_MEDIUMS.has(medium)
					? "email"
					: SOCIAL_MEDIUMS.has(medium)
						? "social"
						: null,
		click === null
			? null
			: GOOGLE_CLICKS.has(click)
				? "google"
				: META_CLICKS.has(click)
					? "meta"
					: "other",
		madeLevel(madeAt),
	];
	return levels.map((level, i) => String(Math.max(0, place(i, level)))).join("");
}

/** A code's features, as indices into the model, the intercept's first; null for no code. */
export function featuresOf(code: string): number[] | null {
	if (!CODE.test(code)) return null;
	const features = [0];
	for (let i = 0; i < code.length; i++) {
		const level = code.charCodeAt(i) - 48;
		if (level > 0) features.push((OFFSETS[i] as number) + level - 1);
	}
	return features;
}

/** A code read back as its levels, by group: what the state shows of a context. */
export function contextOfCode(code: string): Record<string, string> | null {
	if (!CODE.test(code)) return null;
	const out: Record<string, string> = {};
	for (const [i, group] of CONTEXT_GROUPS.entries()) {
		const level = code.charCodeAt(i) - 48;
		if (level > 0) out[group.name] = group.levels[level - 1] as string;
	}
	return out;
}

// ---------------------------------------------------------------------------
// The model: Bayesian logistic regression, Laplace's posterior.

/** One arm's model as a version keeps it: each feature's posterior mean and spread. */
export interface ArmModel {
	key: string;
	/** Means, in `FEATURE_NAMES`' order. */
	m: number[];
	/** Standard deviations, likewise. */
	s: number[];
}

/** Binomial counts of one context: its features, its exposed and its conversions. */
export interface TrainingRow {
	features: readonly number[];
	n: number;
	y: number;
}

/** A Gaussian prior, mean and precision a feature. */
export interface GaussianPrior {
	mean: readonly number[];
	precision: readonly number[];
}

/** What a fit comes to: the posterior's mode and the Hessian of its negative log there. */
export interface ArmFit {
	m: number[];
	/** The negative log posterior's Hessian at the mode, full: the Laplace precision. */
	hessian: number[][];
	steps: number;
	converged: boolean;
}

/** The neutral prior: N(0, 1) a feature, nearly flat on the intercept. */
export function neutralPrior(dims: number = FEATURE_COUNT): GaussianPrior {
	return {
		mean: Array.from({ length: dims }, () => 0),
		precision: Array.from({ length: dims }, (_, i) =>
			i === 0 ? CONTEXTUAL.intercept_precision : CONTEXTUAL.prior_precision,
		),
	};
}

const sigmoid = (eta: number) =>
	eta >= 0 ? 1 / (1 + Math.exp(-eta)) : Math.exp(eta) / (1 + Math.exp(eta));

/** log(1 + eᵗ), without overflow. */
const softplus = (eta: number) =>
	eta > 0 ? eta + Math.log1p(Math.exp(-eta)) : Math.log1p(Math.exp(eta));

/** A linear predictor over a row's features. */
const linear = (m: readonly number[], features: readonly number[]) =>
	features.reduce((sum, i) => sum + (m[i] as number), 0);

/** The log posterior, up to its constant. */
export function logPosterior(
	m: readonly number[],
	rows: readonly TrainingRow[],
	prior: GaussianPrior,
): number {
	let total = 0;
	for (const row of rows) {
		const eta = linear(m, row.features);
		total += row.y * eta - row.n * softplus(eta);
	}
	for (let i = 0; i < m.length; i++) {
		const d = (m[i] as number) - (prior.mean[i] as number);
		total -= 0.5 * (prior.precision[i] as number) * d * d;
	}
	return total;
}

/** A symmetric positive definite system solved by Cholesky's; null where it is not. */
export function solveSpd(
	matrix: readonly (readonly number[])[],
	rhs: readonly number[],
): number[] | null {
	const n = rhs.length;
	// The factor, row by row: l[i * n + j] for j ≤ i.
	const l = new Float64Array(n * n);
	const at = (i: number, j: number) => l[i * n + j] as number;
	for (let i = 0; i < n; i++) {
		for (let j = 0; j <= i; j++) {
			let sum = matrix[i]?.[j] ?? 0;
			for (let k = 0; k < j; k++) sum -= at(i, k) * at(j, k);
			if (i === j) {
				if (!(sum > 0)) return null;
				l[i * n + i] = Math.sqrt(sum);
			} else {
				l[i * n + j] = sum / at(j, j);
			}
		}
	}
	const z = new Float64Array(n);
	for (let i = 0; i < n; i++) {
		let sum = rhs[i] as number;
		for (let k = 0; k < i; k++) sum -= at(i, k) * (z[k] as number);
		z[i] = sum / at(i, i);
	}
	const x = new Float64Array(n);
	for (let i = n - 1; i >= 0; i--) {
		let sum = z[i] as number;
		for (let k = i + 1; k < n; k++) sum -= at(k, i) * (x[k] as number);
		x[i] = sum / at(i, i);
	}
	return [...x];
}

/**
 * An arm's posterior mode by Newton's method on the full Hessian, each
 * step halved until the log posterior rises, from the prior's mean; and
 * the Hessian at the mode, Laplace's precision.
 */
export function fitArm(
	rows: readonly TrainingRow[],
	prior: GaussianPrior = neutralPrior(),
): ArmFit {
	const dims = prior.mean.length;
	let m = [...prior.mean];
	let current = logPosterior(m, rows, prior);
	const hessianAt = (at: readonly number[]) => {
		const h: number[][] = Array.from({ length: dims }, (_, i) =>
			Array.from({ length: dims }, (_, j) => (i === j ? (prior.precision[i] as number) : 0)),
		);
		const g = at.map(
			(value, i) => -(prior.precision[i] as number) * (value - (prior.mean[i] as number)),
		);
		for (const row of rows) {
			if (!(row.n > 0)) continue;
			const p = sigmoid(linear(at, row.features));
			const weight = row.n * p * (1 - p);
			for (const i of row.features) {
				g[i] = (g[i] as number) + (row.y - row.n * p);
				const hi = h[i] as number[];
				for (const j of row.features) hi[j] = (hi[j] as number) + weight;
			}
		}
		return { h, g };
	};
	let steps = 0;
	let converged = false;
	for (; steps < CONTEXTUAL.newton_steps; steps++) {
		const { h, g } = hessianAt(m);
		const delta = solveSpd(h, g);
		if (!delta) break;
		let scale = 1;
		let next = m.map((value, i) => value + (delta[i] as number));
		let value = logPosterior(next, rows, prior);
		while (!(value >= current) && scale > 1e-6) {
			scale /= 2;
			next = m.map((one, i) => one + scale * (delta[i] as number));
			value = logPosterior(next, rows, prior);
		}
		const moved = Math.max(...delta.map((one) => Math.abs(one * scale)));
		if (value >= current) {
			m = next;
			current = value;
		}
		if (moved < CONTEXTUAL.newton_tolerance) {
			converged = true;
			steps++;
			break;
		}
	}
	return { m, hessian: hessianAt(m).h, steps, converged };
}

/** Three significant digits, or four: a version kept small. */
const significant = (value: number, digits: number) =>
	value === 0 || !Number.isFinite(value) ? 0 : Number(value.toPrecision(digits));

/** A fit as a version keeps it: its mode, and each feature's spread, 1/√Hᵢᵢ (Chapelle and Li). */
export function armModelOf(key: string, fit: ArmFit): ArmModel {
	return {
		key,
		m: fit.m.map((value) => significant(value, 4)),
		s: fit.hessian.map((row, i) => significant(1 / Math.sqrt(row[i] as number), 3)),
	};
}

/** An arm's score for a context: Normal, its features' means summed and their variances. */
export function scoreOf(
	model: ArmModel,
	features: readonly number[],
): { mean: number; sd: number } {
	let mean = 0;
	let variance = 0;
	for (const i of features) {
		mean += model.m[i] ?? 0;
		const s = model.s[i] ?? 1;
		variance += s * s;
	}
	return { mean, sd: Math.sqrt(variance) };
}

/** An arm's chance of converting in a context, at its posterior's mean. */
export const conversionOf = (model: ArmModel, features: readonly number[]): number =>
	sigmoid(scoreOf(model, features).mean);

/**
 * Each arm's chance of being drawn highest, Thompson's propensity:
 * P(a) = ∫ φ(u) Πᵦ≠ₐ Φ((μₐ + σₐu − μᵦ)/σᵦ) du, by Simpson's rule over ±8,
 * to 1. The same numbers in every runtime.
 */
export function drawChances(scores: readonly { mean: number; sd: number }[]): number[] {
	const k = scores.length;
	if (k === 0) return [];
	if (k === 1) return [1];
	const points = CONTEXTUAL.quadrature_points;
	const half = 8;
	const h = (2 * half) / (points - 1);
	const out = scores.map((a, ai) => {
		if (!(a.sd > 0)) {
			// A certain score: the chance the others all draw under it.
			return scores.reduce(
				(product, b, bi) =>
					bi === ai
						? product
						: product * (b.sd > 0 ? normalCdf((a.mean - b.mean) / b.sd) : a.mean > b.mean ? 1 : 0),
				1,
			);
		}
		let total = 0;
		for (let i = 0; i < points; i++) {
			const u = -half + i * h;
			const t = a.mean + a.sd * u;
			let product = Math.exp(-0.5 * u * u) / Math.sqrt(2 * Math.PI);
			for (const [bi, b] of scores.entries()) {
				if (bi === ai) continue;
				product *= b.sd > 0 ? normalCdf((t - b.mean) / b.sd) : t > b.mean ? 1 : 0;
			}
			const simpson = i === 0 || i === points - 1 ? 1 : i % 2 === 1 ? 4 : 2;
			total += simpson * product;
		}
		return (total * h) / 3;
	});
	const sum = out.reduce((a, b) => a + b, 0);
	return sum > 0 ? out.map((one) => one / sum) : scores.map(() => 1 / k);
}

/** A propensity as an exposure logs it: within [`clip_low`, `clip_high`], to five places. */
export const clipped = (p: number): number =>
	Math.round(Math.min(CONTEXTUAL.clip_high, Math.max(CONTEXTUAL.clip_low, p)) * 1e5) / 1e5;

// ---------------------------------------------------------------------------
// Evaluation: whom it scores, and what it shows them.

/** A version of a policy: its arms' models, from when it applies to ids made. */
export interface PolicyVersion {
	/** 1 for the first, then one more each. */
	version: number;
	/** Ids made from when it applies, epoch ms. */
	from: number;
	/** When it was written. */
	at: number;
	/** Each live arm's model, the control's among them; null where the gate closed: the plain bandit's from here. */
	arms: ArmModel[] | null;
}

/** What evaluation reads of a bandit's policy (`banditSchedules`). */
export interface PolicyScheduleOf {
	holdout: number;
	uniform: number;
	/** The project's strict-consent countries: no one there is scored. */
	strict: readonly string[];
	/** Its kept versions, oldest first. */
	versions: readonly PolicyVersion[];
}

/**
 * Where a project's consent is read strictly enough that nothing of a
 * visitor's request is scored or logged before a yes: its
 * `consent_strict_countries`, else `@plovent/cookieless`' default, Germany.
 */
export const DEFAULT_STRICT_COUNTRIES: readonly string[] = ["DE"];

/**
 * A project's strict-consent countries, from its settings, upper case: none
 * unless it counts by country before an answer (`consent_before_answer:
 * "by_country"`, API.md §5.46), since no country is read apart otherwise.
 */
export function strictCountriesOf(settings: Readonly<Record<string, unknown>>): string[] {
	if (settings.consent_before_answer !== "by_country") return [];
	const set = settings.consent_strict_countries;
	return Array.isArray(set)
		? set
				.filter((code): code is string => typeof code === "string")
				.map((code) => code.toUpperCase())
		: [...DEFAULT_STRICT_COUNTRIES];
}

/** How an exposure was decided by a policy, as `/flags` says and the exposure logs. */
export interface PolicyOutcome {
	/** The policy's version; 0 for the plain bandit's split. */
	version: number;
	allocation: Allocation;
	/** Its chance of being shown that arm, clipped; null in the holdout, which is shown the control. */
	propensity: number | null;
	/** Its context's code (`contextCodeOf`). */
	context: string;
}

/** Who a policy may score, and with which version: what `policyFor` reads of the visitor. */
export interface PolicySubject {
	distinctId: string;
	request: Readonly<Record<string, unknown>>;
	/** A cookieless visitor, or one carried from a cookieless visit: never scored. */
	cookieless: boolean;
	/** When their id was made: a UUIDv7's time; null for an id that says none. */
	madeAt: number | null;
}

/** A visitor as the policy finds them: its version's arms, or the plain bandit's, logged. */
export type PolicyScoring =
	| { mode: "plain"; context: string }
	| {
			mode: "policy";
			version: number;
			context: string;
			features: number[];
			arms: readonly ArmModel[];
			holdout: number;
			uniform: number;
	  };

/**
 * The version an id is scored by: the last whose `from` is not after it
 * was made; the oldest kept where it was made before every kept one but
 * after the first was ever written; none where before the policy.
 */
function versionFor(versions: readonly PolicyVersion[], madeAt: number): PolicyVersion | null {
	for (let i = versions.length - 1; i >= 0; i--) {
		const version = versions[i] as PolicyVersion;
		if (madeAt >= version.from) return version;
	}
	const oldest = versions[0];
	return oldest && oldest.version > 1 ? oldest : null;
}

/**
 * How a policy finds a visitor, by their id's time and their request: not
 * at all (undefined: unlogged, the plain bandit's) where they are
 * cookieless, carried, in a strict-consent country or their id says no
 * time; the plain bandit's, logged with their context, before the policy's
 * first version or where the gate closed; else its version's arms, where
 * each is one of the rule's.
 */
export function policyFor(
	schedule: PolicyScheduleOf,
	subject: PolicySubject,
	keys: readonly string[],
): PolicyScoring | undefined {
	if (subject.cookieless || subject.madeAt === null) return undefined;
	const country = subject.request["$request.country"];
	if (typeof country === "string" && schedule.strict.includes(country.toUpperCase())) {
		return undefined;
	}
	const context = contextCodeOf(subject.request, subject.madeAt);
	const version = versionFor(schedule.versions, subject.madeAt);
	if (!version || !version.arms || version.arms.length < 2) return { mode: "plain", context };
	if (!version.arms.every((arm) => keys.includes(arm.key))) return { mode: "plain", context };
	const features = featuresOf(context);
	if (!features) return { mode: "plain", context };
	return {
		mode: "policy",
		version: version.version,
		context,
		features,
		arms: version.arms,
		holdout: schedule.holdout,
		uniform: schedule.uniform,
	};
}

/** What the policy shows one it scores: the arm, how it was allocated, and its logged propensity. */
export interface PolicyChoice {
	key: string;
	allocation: Exclude<Allocation, "plain">;
	propensity: number | null;
}

/**
 * The arm a scored visitor is shown: by the experiment's hash `h`, the
 * holdout the control, the uniform slice an arm by where `h` falls in it,
 * the policy the arm their seeded draw scores highest. The propensity is
 * the uniform slice's and the policy's mixed, as either may have shown it.
 */
export function choosePolicy(
	scoring: Extract<PolicyScoring, { mode: "policy" }>,
	control: string,
	h: number,
	seed: string,
): PolicyChoice {
	const holdout = scoring.holdout / 100;
	const uniform = scoring.uniform / 100;
	if (h < holdout) return { key: control, allocation: "holdout", propensity: null };
	const scores = scoring.arms.map((arm) => scoreOf(arm, scoring.features));
	const chances = drawChances(scores);
	const k = scoring.arms.length;
	const rest = 1 - holdout;
	const mixed = (i: number) =>
		uniform / rest / k + ((rest - uniform) / rest) * (chances[i] as number);
	if (h < holdout + uniform) {
		const i = Math.min(k - 1, Math.floor(((h - holdout) / uniform) * k));
		return {
			key: (scoring.arms[i] as ArmModel).key,
			allocation: "uniform",
			propensity: clipped(mixed(i)),
		};
	}
	const random = seeded(seed);
	let best = 0;
	let bestValue = Number.NEGATIVE_INFINITY;
	for (const [i, score] of scores.entries()) {
		const value = score.mean + score.sd * normalDraw(random);
		if (value > bestValue) {
			best = i;
			bestValue = value;
		}
	}
	return {
		key: (scoring.arms[best] as ArmModel).key,
		allocation: "policy",
		propensity: clipped(mixed(best)),
	};
}

/** The seed of a visitor's draw: the experiment, the version and their hashed id. */
export const drawSeed = (experimentId: number, version: number, identifier: string) =>
	`contextual:${experimentId}:${version}:${identifier}`;

// ---------------------------------------------------------------------------
// Settings.

/** A policy's settings and state, as a bandit keeps them. */
export interface ContextualDoc {
	holdout_share: number;
	uniform_share: number;
	lookback_days: number;
	min_conversions: number;
	/** Its kept versions, oldest first; none while a draft. */
	versions: PolicyVersion[];
	/** Versions written over the run. */
	version_count: number;
	/** What its last training came to. */
	last: ContextualStep | null;
}

/** A policy's settings as sent, checked: the doc, or the field and why. */
export function contextualOf(
	sent: unknown,
	current?: ContextualDoc,
): { doc: ContextualDoc } | { attr: string; detail: string } {
	if (sent === null || typeof sent !== "object" || Array.isArray(sent)) {
		return { attr: "bandit.contextual", detail: "Must be an object: `{}` for the defaults." };
	}
	const given = sent as Record<string, unknown>;
	const known = ["holdout_share", "uniform_share", "lookback_days", "min_conversions"];
	for (const key of Object.keys(given)) {
		if (!known.includes(key)) {
			return { attr: `bandit.contextual.${key}`, detail: "Not a contextual policy's setting." };
		}
	}
	const whole = (value: unknown, least: number, most: number) =>
		typeof value === "number" && Number.isInteger(value) && value >= least && value <= most;
	const holdout = given.holdout_share ?? current?.holdout_share ?? CONTEXTUAL.holdout_share;
	if (!whole(holdout, CONTEXTUAL.min_share, CONTEXTUAL.max_share)) {
		return {
			attr: "bandit.contextual.holdout_share",
			detail: `Percent of those it scores held in the control, ${CONTEXTUAL.min_share} to ${CONTEXTUAL.max_share}: the policy's A/B baseline.`,
		};
	}
	const uniform = given.uniform_share ?? current?.uniform_share ?? CONTEXTUAL.uniform_share;
	if (!whole(uniform, CONTEXTUAL.min_share, CONTEXTUAL.max_share)) {
		return {
			attr: "bandit.contextual.uniform_share",
			detail: `Percent shown an arm at random, ${CONTEXTUAL.min_share} to ${CONTEXTUAL.max_share}: what its estimates lean on.`,
		};
	}
	const lookback = given.lookback_days ?? current?.lookback_days ?? CONTEXTUAL.lookback_days;
	if (!whole(lookback, CONTEXTUAL.min_lookback_days, CONTEXTUAL.max_lookback_days)) {
		return {
			attr: "bandit.contextual.lookback_days",
			detail: `Days of exposures each training reads, ${CONTEXTUAL.min_lookback_days} to ${CONTEXTUAL.max_lookback_days}.`,
		};
	}
	const least = given.min_conversions ?? current?.min_conversions ?? CONTEXTUAL.min_conversions;
	if (!whole(least, CONTEXTUAL.least_conversions, CONTEXTUAL.most_conversions)) {
		return {
			attr: "bandit.contextual.min_conversions",
			detail: `Conversions each arm has in the lookback before it scores anyone, ${CONTEXTUAL.least_conversions} to ${CONTEXTUAL.most_conversions}: ${CONTEXTUAL.min_conversions} unless sent.`,
		};
	}
	return {
		doc: {
			holdout_share: holdout as number,
			uniform_share: uniform as number,
			lookback_days: lookback as number,
			min_conversions: least as number,
			versions: current?.versions ?? [],
			version_count: current?.version_count ?? 0,
			last: current?.last ?? null,
		},
	};
}

/**
 * Why a bandit's first primary metric cannot be a policy's: null where it
 * can. A policy learns one conversion, a funnel's one step after the
 * exposure, as logistic regression reads it.
 */
export function contextualMetricProblem(
	metric: Record<string, unknown> | undefined,
): string | null {
	if (!metric) return "A contextual policy learns its first primary metric: give it one.";
	const steps = metric.series ?? metric.steps;
	if (metric.type !== "funnel" || !Array.isArray(steps) || steps.length !== 1) {
		return "A contextual policy learns one conversion: its first primary metric must be a funnel of one step, its goal.";
	}
	return null;
}

// ---------------------------------------------------------------------------
// Training and reading.

/** A training's counts of one context, arm, allocation and half, as its query sums them. */
export interface PolicyCell {
	allocation: Allocation;
	context: string;
	variant: string;
	/** Which half of the visitors: cross-fitting's. */
	fold: 0 | 1;
	/** Exposed, conversions, and their sums weighted by 1/propensity (`w`) and its square. */
	n: number;
	y: number;
	sw: number;
	swy: number;
	sww: number;
	swwy: number;
}

/** An estimate, its 95% interval, and how many it read. */
export interface Estimate {
	value: number;
	interval: [number, number];
	n: number;
}

/** The policy against its holdout: a plain two-sample test of their conversion rates. */
export interface PolicyAb {
	policy: { n: number; rate: number | null };
	holdout: { n: number; rate: number | null };
	difference: number | null;
	interval: [number, number] | null;
	p_value: number | null;
	status: "better" | "worse" | "inconclusive" | "too_few";
}

/** What a training read: each estimate, and whether context adds anything. */
export interface ContextualEstimates {
	policy_vs_holdout: PolicyAb;
	/** Each live arm shown to everyone, doubly robust, cross-fitted. */
	arms: Array<{ key: string } & Estimate>;
	/** The policy as learned, shown to everyone, the same way. */
	policy: Estimate | null;
	/** The arm that would do best for everyone, by each half's own model. */
	best_arm: ({ key: string } & Estimate) | null;
	/** The policy less the best single arm: what context adds. */
	context_value: (Estimate & { said: string }) | null;
}

/** What a training came to. */
export interface ContextualStep {
	at: number;
	/** `learning`: the plain bandit splits everyone; `active`: the policy scores; `paused`. */
	status: "learning" | "active" | "paused";
	detail: string;
	/** Each live arm's conversions in the lookback, which the gate reads. */
	conversions: Record<string, number>;
	/** Contexts read. */
	contexts: number;
	estimates: ContextualEstimates | null;
}

const Z95 = 1.959963984540054;

/** A sum's mean and its interval, from Σψ and Σψ² over `n`. */
function estimateOf(sum: number, squares: number, n: number): Estimate {
	if (!(n > 0)) return { value: 0, interval: [0, 0], n: 0 };
	const value = sum / n;
	const variance = Math.max(0, squares / n - value * value) / n;
	const half = Z95 * Math.sqrt(variance);
	return { value, interval: [value - half, value + half], n };
}

/** The policy against its holdout: conversion rates, their difference, a z test. */
export function policyVsHoldout(cells: readonly PolicyCell[]): PolicyAb {
	const sum = (allocation: Allocation) =>
		cells
			.filter((cell) => cell.allocation === allocation)
			.reduce((acc, cell) => ({ n: acc.n + cell.n, y: acc.y + cell.y }), { n: 0, y: 0 });
	const policy = sum("policy");
	const holdout = sum("holdout");
	const rate = (one: { n: number; y: number }) => (one.n > 0 ? one.y / one.n : null);
	const base = {
		policy: { n: policy.n, rate: rate(policy) },
		holdout: { n: holdout.n, rate: rate(holdout) },
	};
	if (policy.n < CONTEXTUAL.least_ab || holdout.n < CONTEXTUAL.least_ab) {
		return { ...base, difference: null, interval: null, p_value: null, status: "too_few" };
	}
	const p1 = policy.y / policy.n;
	const p0 = holdout.y / holdout.n;
	const difference = p1 - p0;
	const se = Math.sqrt((p1 * (1 - p1)) / policy.n + (p0 * (1 - p0)) / holdout.n);
	if (!(se > 0)) {
		return {
			...base,
			difference,
			interval: [difference, difference],
			p_value: null,
			status: "inconclusive",
		};
	}
	const z = difference / se;
	const p_value = 2 * (1 - normalCdf(Math.abs(z)));
	return {
		...base,
		difference,
		interval: [difference - Z95 * se, difference + Z95 * se],
		p_value,
		status: p_value < 0.05 ? (difference > 0 ? "better" : "worse") : "inconclusive",
	};
}

/** Each arm's training rows from its cells, every allocation's: assignment is by context alone. */
export function trainingRows(
	cells: readonly PolicyCell[],
	key: string,
	fold?: 0 | 1,
): TrainingRow[] {
	const byContext = new Map<string, TrainingRow>();
	for (const cell of cells) {
		if (cell.variant !== key || (fold !== undefined && cell.fold !== fold)) continue;
		const features = featuresOf(cell.context);
		if (!features) continue;
		const row = byContext.get(cell.context) ?? { features, n: 0, y: 0 };
		row.n += cell.n;
		row.y += cell.y;
		byContext.set(cell.context, row);
	}
	return [...byContext.values()];
}

/** A target to estimate: an arm for everyone, or a policy, as each arm's share in a context. */
type Target = (features: readonly number[], context: string) => readonly number[];

/**
 * The doubly robust estimate of each target over `cells` (each unit's
 * ψ = Σₐ τ(a|x) q̂(x,a) + τ(b|x) w (y − q̂(x,b)), b the arm it was shown, w
 * its inverse logged propensity), and of their difference where two are
 * given, each cell's sums giving its units' Σψ and Σψ² exactly. The
 * holdout's cells are none of it: their arm was no propensity's.
 */
export function doublyRobust(
	cells: readonly PolicyCell[],
	models: readonly ArmModel[],
	target: Target,
	minus?: Target,
): { sum: number; squares: number; n: number } {
	let sum = 0;
	let squares = 0;
	let n = 0;
	const index = new Map(models.map((model, i) => [model.key, i]));
	for (const cell of cells) {
		if (cell.allocation === "holdout") continue;
		const b = index.get(cell.variant);
		const features = featuresOf(cell.context);
		if (b === undefined || !features || !(cell.n > 0)) continue;
		const q = models.map((model) => conversionOf(model, features));
		const t = target(features, cell.context);
		const u = minus?.(features, cell.context);
		let c = 0;
		for (let a = 0; a < q.length; a++) c += ((t[a] ?? 0) - (u?.[a] ?? 0)) * (q[a] as number);
		const d = (t[b] ?? 0) - (u?.[b] ?? 0);
		const qb = q[b] as number;
		const residual = cell.swy - qb * cell.sw;
		sum += cell.n * c + d * residual;
		squares +=
			cell.n * c * c +
			2 * c * d * residual +
			d * d * (cell.swwy * (1 - 2 * qb) + qb * qb * cell.sww);
		n += cell.n;
	}
	return { sum, squares, n };
}

/** One arm shown to everyone: its share 1, the rest none. */
const armTarget =
	(i: number, k: number): Target =>
	() =>
		Array.from({ length: k }, (_, a) => (a === i ? 1 : 0));

/** The policy as it serves: Thompson's chances under `models`. */
const policyTarget = (models: readonly ArmModel[]): Target => {
	const known = new Map<string, number[]>();
	return (features, context) => {
		let chances = known.get(context);
		if (!chances) {
			chances = drawChances(models.map((model) => scoreOf(model, features)));
			known.set(context, chances);
		}
		return chances;
	};
};

/** Each arm's model fitted on `cells`, in `keys`' order. */
export function fitModels(
	cells: readonly PolicyCell[],
	keys: readonly string[],
	fold?: 0 | 1,
): ArmModel[] {
	return keys.map((key) => armModelOf(key, fitArm(trainingRows(cells, key, fold))));
}

/**
 * Every estimate a training reads, cross-fitted: each half's models fitted
 * on it, and read on the other half, so neither the policy nor the best
 * arm is read on the data that chose it.
 */
export function contextualEstimates(
	cells: readonly PolicyCell[],
	keys: readonly string[],
): ContextualEstimates {
	const k = keys.length;
	const halves = ([0, 1] as const).map((fold) => {
		const models = fitModels(cells, keys, fold);
		const other = cells.filter((cell) => cell.fold !== fold);
		const own = cells.filter((cell) => cell.fold === fold && cell.allocation !== "holdout");
		// The best single arm by this half's own model, over this half's visitors.
		const predicted = keys.map((_, i) =>
			own.reduce((total, cell) => {
				const features = featuresOf(cell.context);
				return features ? total + cell.n * conversionOf(models[i] as ArmModel, features) : total;
			}, 0),
		);
		const best = predicted.indexOf(Math.max(...predicted));
		return { models, other, best, policy: policyTarget(models) };
	});
	const total = (
		make: (half: (typeof halves)[number]) => { sum: number; squares: number; n: number },
	) =>
		halves.map(make).reduce(
			(acc, one) => ({
				sum: acc.sum + one.sum,
				squares: acc.squares + one.squares,
				n: acc.n + one.n,
			}),
			{ sum: 0, squares: 0, n: 0 },
		);
	const arms = keys.map((key, i) => {
		const read = total((half) => doublyRobust(half.other, half.models, armTarget(i, k)));
		return { key, ...estimateOf(read.sum, read.squares, read.n) };
	});
	const policyRead = total((half) => doublyRobust(half.other, half.models, half.policy));
	const bestRead = total((half) => doublyRobust(half.other, half.models, armTarget(half.best, k)));
	const difference = total((half) =>
		doublyRobust(half.other, half.models, half.policy, armTarget(half.best, k)),
	);
	const named = halves[0]?.best === halves[1]?.best ? keys[halves[0]?.best ?? 0] : null;
	const value =
		difference.n > 0 ? estimateOf(difference.sum, difference.squares, difference.n) : null;
	return {
		policy_vs_holdout: policyVsHoldout(cells),
		arms: arms.filter((arm) => arm.n > 0),
		policy: policyRead.n > 0 ? estimateOf(policyRead.sum, policyRead.squares, policyRead.n) : null,
		best_arm:
			bestRead.n > 0
				? {
						key: named ?? "(differs by half)",
						...estimateOf(bestRead.sum, bestRead.squares, bestRead.n),
					}
				: null,
		context_value: value
			? {
					...value,
					said:
						value.interval[0] > 0
							? "Context adds conversions: the policy beats the best single arm for everyone."
							: value.interval[1] < 0
								? "The policy does worse than the best single arm for everyone: context costs conversions here."
								: "No evidence that context adds anything over the best single arm for everyone.",
				}
			: null,
	};
}

/** What a training reads. */
export interface ContextualInput {
	doc: ContextualDoc;
	/** The live arms, the control's among them, in the rule's order. */
	live: readonly string[];
	cells: readonly PolicyCell[];
	/** Whether adapting is paused. */
	paused: boolean;
	now: number;
}

/** What a training decides: its step, and the version to write, if any. */
export interface ContextualDecision {
	step: ContextualStep;
	version?: PolicyVersion;
}

/**
 * A training decided: each live arm's conversions in the lookback against
 * the gate; under it, the plain bandit's (a version without arms where the
 * policy had been scoring); past it, each arm fitted on every cell, the
 * estimates read, and a version written where the last is
 * `version_gap_ms` old.
 */
export function decideContextual(input: ContextualInput): ContextualDecision {
	const { doc, live, cells, now } = input;
	const conversions = Object.fromEntries(
		live.map((key) => [
			key,
			Math.round(
				cells.filter((cell) => cell.variant === key).reduce((sum, cell) => sum + cell.y, 0),
			),
		]),
	);
	const contexts = new Set(cells.map((cell) => cell.context)).size;
	const last = doc.versions.at(-1);
	const scoring = last?.arms != null;
	const nextVersion = () => (last?.version ?? doc.version_count) + 1;
	const fewest = live.reduce<{ key: string; n: number } | null>(
		(low, key) =>
			low === null || (conversions[key] as number) < low.n
				? { key, n: conversions[key] as number }
				: low,
		null,
	);
	if (input.paused) {
		return {
			step: {
				at: now,
				status: "paused",
				detail: "Adapting is paused: the policy keeps its last version.",
				conversions,
				contexts,
				estimates: null,
			},
		};
	}
	if (live.length < 2 || fewest === null || fewest.n < doc.min_conversions) {
		const detail = `Plain bandit: the contextual policy scores visitors once every arm has ${doc.min_conversions.toLocaleString("en-US")} conversions in the last ${doc.lookback_days} days; the fewest now is ${fewest?.key ?? "none"}'s, ${(fewest?.n ?? 0).toLocaleString("en-US")}.`;
		return {
			step: { at: now, status: "learning", detail, conversions, contexts, estimates: null },
			// The gate closed on a scoring policy: new visitors are the plain bandit's again.
			...(scoring
				? { version: { version: nextVersion(), from: now + BANDIT.lead_ms, at: now, arms: null } }
				: {}),
		};
	}
	const models = fitModels(cells, live);
	const estimates = contextualEstimates(cells, live);
	const due = !scoring || last === undefined || now - last.at >= CONTEXTUAL.version_gap_ms;
	return {
		step: {
			at: now,
			status: "active",
			detail: `Contextual policy: ${doc.holdout_share}% of those it scores held in the control, ${doc.uniform_share}% shown an arm at random, the rest the arm its model draws. ${estimates.context_value?.said ?? "Too few read yet to say whether context adds anything."}`,
			conversions,
			contexts,
			estimates,
		},
		...(due
			? { version: { version: nextVersion(), from: now + BANDIT.lead_ms, at: now, arms: models } }
			: {}),
	};
}
