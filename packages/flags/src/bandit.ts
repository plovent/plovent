/**
 * Bandits (API.md §5.59; internal-plan E1): an experiment whose split
 * moves toward its better variants as it runs, batched Thompson sampling
 * over its first primary metric, read honestly against a control that
 * never moves. Pure: what a bandit is, how its split is decided, and which
 * version of it a visitor is split by; `experimentdesk.ts` keeps it, the
 * flags object's alarm starts its updates, and `banditrun.ts` runs each.
 *
 * - **Its split** is versioned: launch writes the opening version, the
 *   control its fixed share and the test variants the rest evenly; each
 *   update that moves a weight writes another, kept on the experiment and
 *   on the rule's weights, recorded as the system's change.
 * - **A visitor is sticky**: hashed as any experiment hashes them, but
 *   through the weights of the version current when their distinct id was
 *   made, which a UUIDv7 says (`@plovent/query`'s `bandit-epochs.ts`): the
 *   same answer from `/flags`, the site's Worker and the results, nothing
 *   kept on their side. An id that says no time — a person's own, a
 *   cookieless visitor's daily hash — is split by the opening version all
 *   run, as is one made before the second: only new visitors are adapted
 *   for. A version applies to ids made `BANDIT.lead_ms` after it is
 *   written, by when every copy of the definitions has it.
 * - **The control** keeps max(5%, its share) of everyone throughout: the
 *   concurrent baseline the verdict rests on. The test variants share the
 *   rest by each one's chance of being the best of them.
 * - **Burn-in**: the opening split until every live variant and the control
 *   has `BANDIT.burn_in_units` matured units and the run is a day old.
 * - **Each update** reads only those whose attribution window has closed
 *   (`only_matured`), by version, stratified (`experiment-bandit.ts`);
 *   floors every live test variant at 2%; never more than doubles one; and
 *   writes a version only where one moves a point or more. A variant its
 *   guardrails cut is retired, its weight none from the next version; the
 *   control never.
 * - **Cadence**: hourly where it exposes `BANDIT.hourly_units` a day,
 *   daily below, unless set.
 */

import { BANDIT_WINNER_DAYS, epochIndexOf, madeAtOf } from "@plovent/query";
import type { ContextualDoc, PolicyScheduleOf } from "./contextual.ts";
import type { OptimizerDoc } from "./optimizer.ts";
import { priorFromTriage } from "./triageprior.ts";

/** A bandit's settings and limits, as decided for E1. */
export const BANDIT = {
	/** The control's least share, percent. */
	min_control: 5,
	/** Its most: a bandit with a control above half is an A/B test. */
	max_control: 50,
	/** Each live test variant's least share, percent. */
	floor: 2,
	/** No weight more than doubles in an update. */
	growth: 2,
	/** Burn-in: matured units each live arm has before any update moves the split. */
	burn_in_units: 100,
	/** And the run's least age. */
	burn_in_ms: 24 * 3_600_000,
	/** The attribution window unless set, hours; and its bounds. */
	attribution_hours: 1,
	max_attribution_hours: 168,
	/** Exposed a day from which `auto` updates hourly: a hundred an hour. */
	hourly_units: 2_400,
	/** A version is written only where some weight moves this many points. */
	min_move: 1,
	/** A version applies to ids made this long after it is written: past every copy's staleness. */
	lead_ms: 15 * 60_000,
	/** Versions a bandit keeps at most: a month of hourly ones; it stops adapting there. */
	max_versions: 720,
	/** Thompson's draws an update takes. */
	draws: 10_000,
	/** No variant is called the winner before this many days (the verdict's). */
	winner_days: BANDIT_WINNER_DAYS,
	/** A prior is worth this many observations at most (D2's triage). */
	max_prior_weight: 10,
} as const;

export const BANDIT_CADENCES = ["auto", "hourly", "daily"] as const;
export type BanditCadence = (typeof BANDIT_CADENCES)[number];

/**
 * What triage says of an arm before it has traffic: D2's `TriagePrior`
 * (`varianttriage.ts`, `{lift, n}`) under its variant's key, so a
 * prediction's prior is given as it is kept. Its rate or mean a share above
 * or below the control's, worth `n` observations, at most
 * `BANDIT.max_prior_weight`, as `priorFromTriage` reads it: it moves where
 * Thompson starts, never whether an arm gets traffic.
 */
export interface ArmPrior {
	key: string;
	/** −0.05 for 5% below the control's rate; 0 for none. */
	lift: number;
	/** Pseudo-observations. */
	n: number;
}

/** A version of a bandit's split. */
export interface BanditVersion {
	/** 1 for the opening, then one more each. */
	version: number;
	/** Ids made from when it applies, epoch ms; null for the opening, every id before the next. */
	from: number | null;
	/** When it was written. */
	at: number;
	/** Each variant's share, in the rule's order, to 100. */
	weights: number[];
	/**
	 * Why it was written: an optimizer's (`optimizer.ts`) also `added` (an
	 * arm entered), `dropped` (an arm retired by its drop rule) and
	 * `graduated` (an arm's confirmatory read starts with it).
	 */
	reason: "opening" | "update" | "retired" | "added" | "dropped" | "graduated";
	/** Each variant's chance of being the best test variant, where an update drew it. */
	p_best?: number[];
	/** An optimizer's: the arm that entered with it. */
	added?: string;
	/** An optimizer's: the arms its drop rule retired with it. */
	dropped?: string[];
	/** An optimizer's: the arm whose confirmatory read starts with it, its people the first of it. */
	graduated?: string;
}

/** What an update came to. */
export interface BanditStep {
	at: number;
	outcome: "written" | "burn_in" | "unchanged" | "paused" | "failed" | "full";
	detail: string;
	/** Matured units the update read, every arm. */
	units?: number;
	arms?: Array<{
		key: string;
		units: number;
		mean: number | null;
		p_best: number | null;
		/** An optimizer's: its chance of beating the control over its own lifetime. */
		p_control?: number | null;
	}>;
}

/** A bandit as an experiment keeps it. */
export interface BanditDoc {
	/** The control's share, percent, fixed for the run. */
	control_share: number;
	attribution_hours: number;
	cadence: BanditCadence;
	/** Adapting stopped by a person: the split stays at its last version. */
	paused: boolean;
	priors: ArmPrior[];
	/** None while a draft. */
	versions: BanditVersion[];
	/** When the next update is due; null while it does not run. */
	next_at: number | null;
	last: BanditStep | null;
	/**
	 * Its arms replaced as it runs (`optimizer.ts`, internal-plan E2): a
	 * slot experiment's alone. Absent for a plain bandit.
	 */
	optimizer?: OptimizerDoc;
	/**
	 * Its contextual policy (`contextual.ts`, internal-plan E3): visitors it
	 * can score shown the arm a model of their request draws, once every arm
	 * has converted enough. Absent for a plain bandit.
	 */
	contextual?: ContextualDoc;
}

/** What evaluation reads of a bandit: its rule's keys, and each version's start and weights. */
export interface BanditScheduleOf {
	keys: string[];
	versions: Array<{ version: number; from: number | null; weights: number[] }>;
	/** Its contextual policy (`contextual.ts`, E3), where it has one: its shares and kept versions. */
	contextual?: PolicyScheduleOf;
}

/** The fields a write sends for a bandit. */
export interface BanditFields {
	control_share?: number;
	attribution_hours?: number;
	cadence?: BanditCadence;
	priors?: ArmPrior[];
	paused?: boolean;
	/** An optimizer's settings (`optimizer.ts`): `{}` for the defaults, null for none. */
	optimizer?: { max_arms?: number } | null;
	/** A contextual policy's settings (`contextual.ts`): `{}` for the defaults, null for none. */
	contextual?: Record<string, unknown> | null;
}

/** The control's share unless set: the even split's, within the bounds. */
export function defaultControlShare(variants: number): number {
	const even = Math.round((100 / variants) * 100) / 100;
	return Math.min(BANDIT.max_control, Math.max(BANDIT.min_control, even));
}

/** A bandit's settings as sent, checked: the doc, or the field and why. */
export function banditDocOf(
	sent: unknown,
	keys: readonly string[],
	control: string,
	current?: BanditDoc,
): { doc: BanditDoc } | { attr: string; detail: string } {
	if (sent === null || typeof sent !== "object" || Array.isArray(sent)) {
		return { attr: "bandit", detail: "Must be an object: `{}` for the defaults." };
	}
	const given = sent as Record<string, unknown>;
	for (const key of Object.keys(given)) {
		// An optimizer's and a policy's settings are read by `withBandit`, which knows the experiment.
		if (
			![
				"control_share",
				"attribution_hours",
				"cadence",
				"priors",
				"paused",
				"optimizer",
				"contextual",
			].includes(key)
		) {
			return { attr: `bandit.${key}`, detail: "Not a bandit's setting." };
		}
	}
	const tests = keys.filter((key) => key !== control);
	if (tests.length < 2) {
		return {
			attr: "bandit",
			detail:
				"A bandit needs at least two test variants beside its control: with one, run an A/B test.",
		};
	}
	const share = given.control_share ?? current?.control_share ?? defaultControlShare(keys.length);
	if (
		typeof share !== "number" ||
		!Number.isFinite(share) ||
		share < BANDIT.min_control ||
		share > BANDIT.max_control ||
		Math.round(share * 100) !== share * 100
	) {
		return {
			attr: "bandit.control_share",
			detail: `The control's fixed share, ${BANDIT.min_control} to ${BANDIT.max_control} percent in hundredths: the concurrent baseline the verdict rests on.`,
		};
	}
	if ((100 - share) / tests.length < BANDIT.floor) {
		return {
			attr: "bandit.control_share",
			detail: `Each test variant keeps at least ${BANDIT.floor}%: the control's share leaves too little for ${tests.length}.`,
		};
	}
	const hours = given.attribution_hours ?? current?.attribution_hours ?? BANDIT.attribution_hours;
	if (
		typeof hours !== "number" ||
		!Number.isInteger(hours) ||
		hours < 1 ||
		hours > BANDIT.max_attribution_hours
	) {
		return {
			attr: "bandit.attribution_hours",
			detail: `Whole hours, 1 to ${BANDIT.max_attribution_hours}: how long after their exposure an outcome counts.`,
		};
	}
	const cadence = given.cadence ?? current?.cadence ?? "auto";
	if (!BANDIT_CADENCES.includes(cadence as BanditCadence)) {
		return { attr: "bandit.cadence", detail: "auto, hourly or daily." };
	}
	const priors: ArmPrior[] = [];
	const sentPriors = given.priors ?? current?.priors ?? [];
	if (!Array.isArray(sentPriors)) return { attr: "bandit.priors", detail: "Must be an array." };
	for (const [i, one] of sentPriors.entries()) {
		const prior = one as Partial<ArmPrior> | null;
		const at = `bandit.priors[${i}]`;
		if (!prior || typeof prior !== "object") return { attr: at, detail: "Must be an object." };
		if (typeof prior.key !== "string" || !tests.includes(prior.key)) {
			return { attr: `${at}.key`, detail: "One of the test variants: the control has no prior." };
		}
		if (priors.some((other) => other.key === prior.key)) {
			return { attr: `${at}.key`, detail: "One prior a variant." };
		}
		if (typeof prior.lift !== "number" || !(prior.lift >= -0.5 && prior.lift <= 0.5)) {
			return { attr: `${at}.lift`, detail: "A share of the control's rate, −0.5 to 0.5." };
		}
		if (typeof prior.n !== "number" || !(prior.n >= 0 && prior.n <= BANDIT.max_prior_weight)) {
			return {
				attr: `${at}.n`,
				detail: `Observations it is worth, 0 to ${BANDIT.max_prior_weight}: triage orders arms, it never decides one.`,
			};
		}
		priors.push({ key: prior.key, lift: prior.lift, n: prior.n });
	}
	return {
		doc: {
			control_share: share,
			attribution_hours: hours,
			cadence: cadence as BanditCadence,
			paused: typeof given.paused === "boolean" ? given.paused : (current?.paused ?? false),
			priors,
			versions: current?.versions ?? [],
			next_at: current?.next_at ?? null,
			last: current?.last ?? null,
			...(current?.optimizer ? { optimizer: current.optimizer } : {}),
			...(current?.contextual ? { contextual: current.contextual } : {}),
		},
	};
}

/** Shares to hundredths, to `total` exactly: the largest remainders rounded up. */
export function inHundredths(shares: readonly number[], total: number): number[] {
	const want = Math.round(total * 100);
	// To a millionth of a hundredth first: a share a float rounding put a hair over stays itself.
	const raw = shares.map((share) => Math.round(share * 100 * 1e6) / 1e6);
	const floors = raw.map(Math.floor);
	let left = want - floors.reduce((sum, one) => sum + one, 0);
	const order = raw
		.map((value, i) => ({ i, rest: value - (floors[i] as number) }))
		.sort((a, b) => b.rest - a.rest || a.i - b.i);
	for (const { i } of order) {
		if (left <= 0) break;
		floors[i] = (floors[i] as number) + 1;
		left--;
	}
	return floors.map((one) => one / 100);
}

/**
 * The opening split, and the burn-in's over the live variants: the control
 * its share, the live test variants the rest evenly, the retired none.
 */
export function openingWeights(
	keys: readonly string[],
	control: string,
	share: number,
	retired: readonly string[] = [],
): number[] {
	const live = keys.filter((key) => key !== control && !retired.includes(key));
	const each = (100 - share) / live.length;
	const tests = inHundredths(
		live.map(() => each),
		100 - share,
	);
	return keys.map((key) =>
		key === control ? share : live.includes(key) ? (tests[live.indexOf(key)] as number) : 0,
	);
}

/**
 * When an id was made, as a bandit's split reads it at `now`: a UUIDv7's
 * time, but none (the opening version's) for one more than
 * `BANDIT.lead_ms` ahead of the clock, made by a visitor's clock that runs
 * fast. Read by its own time, such an id would take each version written
 * while the clock catches up, and move at every update; read as saying no
 * time, it moves at most once, when its time comes within the lead. Null
 * for any other id.
 */
export function splitTimeOf(distinctId: string, now: number): number | null {
	const made = madeAtOf(distinctId);
	return made !== null && made > now + BANDIT.lead_ms ? null : made;
}

/**
 * The version a distinct id is split by at `now`, as its index among the
 * versions (`splitTimeOf`): without `now`, by its time alone, as the
 * results read an id whose exposure reported no version.
 */
export function versionIndexFor(
	distinctId: string,
	schedule: Pick<BanditScheduleOf, "versions">,
	now?: number,
): number {
	return epochIndexOf(
		now === undefined ? madeAtOf(distinctId) : splitTimeOf(distinctId, now),
		schedule.versions.map((one) => one.from),
	);
}

/** Each version's start, as the results read them (`bandit_epochs`). */
export function epochsOf(doc: Pick<BanditDoc, "versions">, keys: readonly string[]) {
	return doc.versions.map((one) => ({
		from: one.from === null ? null : new Date(one.from).toISOString(),
		weights: keys.map((_, i) => one.weights[i] ?? 0),
		// An optimizer's arm graduated with it: its confirmatory read starts here (E2).
		...(one.graduated ? { graduated: [one.graduated] } : {}),
	}));
}

// ---------------------------------------------------------------------------
// Thompson sampling.

/** Mulberry32 seeded by a string's FNV-1a: the same draws for the same update. */
export function seeded(seed: string): () => number {
	let h = 0x811c9dc5;
	for (let i = 0; i < seed.length; i++) {
		h ^= seed.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	let a = h >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
	};
}

/** A standard normal draw: Box–Muller. */
export function normalDraw(random: () => number): number {
	const u = 1 - random();
	const v = random();
	return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/** A gamma draw of shape `a`, scale 1: Marsaglia and Tsang's, boosted below 1. */
export function gammaDraw(a: number, random: () => number): number {
	if (a < 1) return gammaDraw(a + 1, random) * random() ** (1 / a);
	const d = a - 1 / 3;
	const c = 1 / Math.sqrt(9 * d);
	for (;;) {
		let x: number;
		let v: number;
		do {
			x = normalDraw(random);
			v = 1 + c * x;
		} while (v <= 0);
		v = v * v * v;
		const u = random();
		if (u < 1 - 0.0331 * x ** 4) return d * v;
		if (Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
	}
}

/** A beta draw. */
export function betaDraw(a: number, b: number, random: () => number): number {
	const x = gammaDraw(a, random);
	const y = gammaDraw(b, random);
	return x / (x + y);
}

/** An arm's posterior: a Beta of a conversion, or a Normal of a mean. */
export type Posterior =
	| { kind: "beta"; a: number; b: number }
	| { kind: "normal"; mean: number; sd: number };

/** What an update reads of a live arm: its matured units and its stratified estimate. */
export interface ArmReading {
	key: string;
	/** Its matured exposed, as draws. */
	units: number;
	/** Its mean by version (`armEstimates`): null with none. */
	mean: number | null;
	/** The variance of that mean. */
	variance: number | null;
}

/**
 * An arm's posterior from its stratified estimate and its prior: a binary
 * metric's Beta(1, 1) taking the estimate's rate over as many observations
 * as its variance is worth (no more than its units), its prior's
 * pseudo-counts at the control's rate times its lift added, as
 * `priorFromTriage` makes them; a mean's Normal of the estimate, shrunk
 * toward its prior's mean by its weight.
 */
export function posteriorOf(
	reading: ArmReading,
	binary: boolean,
	baseline: number,
	prior?: ArmPrior,
	/**
	 * Pseudo-observations at the control's own rate or mean, beside triage's:
	 * an optimizer's new arm's 20 (`OPTIMIZER.prior_n`), neutral, so a
	 * newcomer with little data is not drawn as a likely winner for its width.
	 * A conversion's Beta(1, 1) is replaced by them, whose half a success would
	 * centre it above a rate under a half.
	 */
	neutral = 0,
): Posterior {
	const given = prior ? { lift: prior.lift, n: prior.n } : null;
	const mean = reading.mean ?? baseline;
	const variance = reading.variance ?? 0;
	if (binary) {
		const p = Math.min(1, Math.max(0, mean));
		const worth = variance > 0 ? Math.min(reading.units, (p * (1 - p)) / variance) : reading.units;
		// Triage's pseudo-counts at the control's rate, as D2 makes them (`priorFromTriage`).
		const counts = priorFromTriage(given, { rate: baseline }) ?? { alpha: 0, beta: 0 };
		const c = Math.min(1 - 1e-6, Math.max(1e-6, baseline));
		const base = neutral > 0 ? 0 : 1;
		return {
			kind: "beta",
			a: base + neutral * c + counts.alpha + p * worth,
			b: base + neutral * (1 - c) + counts.beta + (1 - p) * worth,
		};
	}
	const triaged = priorFromTriage(given, { mean: baseline }) ?? { mean: baseline, n: 0 };
	// The neutral observations and triage's summed: their mean, each worth its count.
	const shrunk =
		neutral > 0
			? {
					mean: (neutral * baseline + triaged.n * triaged.mean) / (neutral + triaged.n),
					n: neutral + triaged.n,
				}
			: triaged;
	if (!(reading.units > 1) || !(variance > 0)) {
		// Nothing read yet: as wide as the prior allows, centred on it.
		return { kind: "normal", mean: shrunk.mean, sd: Math.max(Math.abs(shrunk.mean), 1) };
	}
	const unit = variance * reading.units;
	const total = reading.units + shrunk.n;
	return {
		kind: "normal",
		mean: (reading.units * mean + shrunk.n * shrunk.mean) / total,
		sd: Math.sqrt(unit / total),
	};
}

/**
 * Each arm's chance of being the best of them, by `draws` joint draws of
 * their posteriors, `lower` where less is better: in their order, to 1.
 */
export function chanceOfBest(
	posteriors: readonly Posterior[],
	random: () => number,
	draws: number = BANDIT.draws,
	lower = false,
): number[] {
	const wins = posteriors.map(() => 0);
	if (posteriors.length === 0) return [];
	for (let n = 0; n < draws; n++) {
		let best = 0;
		let bestValue = Number.NaN;
		for (const [i, one] of posteriors.entries()) {
			const value =
				one.kind === "beta"
					? betaDraw(one.a, one.b, random)
					: one.mean + one.sd * normalDraw(random);
			const better = lower ? value < bestValue : value > bestValue;
			if (i === 0 || better) {
				best = i;
				bestValue = value;
			}
		}
		wins[best] = (wins[best] as number) + 1;
	}
	return wins.map((one) => one / draws);
}

/**
 * The test variants' shares from their targets: each clamped between the
 * floor and its cap (twice its last share; the floor from none), by one
 * multiplier found so they add up to `total`. Where the caps add up to less
 * (a retired variant's share passed on), the rest is shared out by target
 * past them: a retirement is no adaptation.
 */
export function capped(
	targets: readonly number[],
	previous: readonly number[],
	total: number,
	/** One floor for every arm, or each its own (an optimizer's protected arm's its entry share). */
	floor: number | readonly number[],
): number[] {
	const n = targets.length;
	if (n === 0) return [];
	const floors = typeof floor === "number" ? targets.map(() => floor) : [...floor];
	const floorSum = floors.reduce((a, b) => a + b, 0);
	// Floors that would take more than there is are shrunk alike; one floor, to an even share.
	const least =
		typeof floor === "number"
			? floors.map(() => Math.min(floor, total / n))
			: floorSum > total
				? floors.map((one) => (one * total) / floorSum)
				: floors;
	const caps = previous.map((one, i) => Math.max(least[i] as number, one * BANDIT.growth));
	const at = (lambda: number) =>
		targets.map((target, i) =>
			Math.min(caps[i] as number, Math.max(least[i] as number, lambda * target)),
		);
	const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);
	const room = sum(caps);
	if (room <= total) {
		const weight = sum(targets) > 0 ? targets : targets.map(() => 1);
		const totalWeight = sum(weight);
		return caps.map((cap, i) => cap + ((total - room) * (weight[i] as number)) / totalWeight);
	}
	let low = 0;
	let high = 1;
	while (sum(at(high)) < total && high < 1e12) high *= 2;
	for (let i = 0; i < 200; i++) {
		const mid = (low + high) / 2;
		if (sum(at(mid)) < total) low = mid;
		else high = mid;
	}
	const shares = at(high);
	// Where the leaders' caps hold back more than the rest's targets take (a variant the draws
	// all but ruled out, at its floor), what is left goes to those under their caps, by room.
	const left = total - sum(shares);
	if (left > 1e-9) {
		const room = shares.map((share, i) => (caps[i] as number) - share);
		const roomTotal = sum(room);
		return shares.map((share, i) => share + (left * (room[i] as number)) / roomTotal);
	}
	return shares;
}

/** What an update reads. */
export interface BanditInput {
	keys: readonly string[];
	control: string;
	doc: BanditDoc;
	/** The variants its guardrails cut, and those excluded from its results: none of the split. */
	retired: readonly string[];
	/** Each arm's reading, the control's among them. */
	arms: readonly ArmReading[];
	/** Whether its metric is a conversion: Beta, else Normal. */
	binary: boolean;
	/** Whether less of its metric is better. */
	lower: boolean;
	launched_at: number;
	now: number;
	/** What its draws are seeded with. */
	seed: string;
}

/** What an update decides: the split to write, if any, and why. */
export interface BanditDecision {
	step: BanditStep;
	/** The new version's weights, in the rule's order, where one is written. */
	weights?: number[];
	/** An optimizer's (`optimizer.ts`) also `dropped` and `graduated`. */
	reason?: "update" | "retired" | "dropped" | "graduated";
	p_best?: number[];
}

/** The split a version holds now: its last. */
export const currentWeights = (doc: Pick<BanditDoc, "versions">): number[] =>
	doc.versions.at(-1)?.weights ?? [];

/**
 * An update decided: burn-in's split until every live arm has its units and
 * the run its day, then Thompson's over the live test variants' posteriors,
 * floored and capped; a retirement written whatever else. A version only
 * where a weight moves a point, or a variant retires.
 */
export function decideUpdate(input: BanditInput): BanditDecision {
	const { keys, control, doc, now } = input;
	const previous = currentWeights(doc);
	const share = doc.control_share;
	const live = keys.filter((key) => key !== control && !input.retired.includes(key));
	const units = input.arms.reduce((sum, arm) => sum + arm.units, 0);
	const readingOf = (key: string) =>
		input.arms.find((arm) => arm.key === key) ?? { key, units: 0, mean: null, variance: null };
	const retiring = keys.some(
		(key, i) => key !== control && input.retired.includes(key) && (previous[i] ?? 0) > 0,
	);
	const said = (outcome: BanditStep["outcome"], detail: string, p?: number[]): BanditStep => ({
		at: now,
		outcome,
		detail,
		units,
		arms: keys.map((key, i) => {
			const reading = readingOf(key);
			return {
				key,
				units: reading.units,
				mean: reading.mean,
				p_best: p ? (p[i] ?? null) : null,
			};
		}),
	});
	if (doc.versions.length >= BANDIT.max_versions) {
		return {
			step: said(
				"full",
				`${BANDIT.max_versions} versions written: the split stays as it is. End the experiment, or ship its best variant.`,
			),
		};
	}
	if (live.length === 0) {
		return { step: said("unchanged", "No test variant is live: the split stays as it is.") };
	}
	const short = [control, ...live].filter((key) => readingOf(key).units < BANDIT.burn_in_units);
	const young = now - input.launched_at < BANDIT.burn_in_ms;
	if (short.length > 0 || young) {
		const why = [
			...(short.length > 0
				? [
						`${short.join(", ")} ${short.length === 1 ? "has" : "have"} fewer than ${BANDIT.burn_in_units} matured units`,
					]
				: []),
			...(young ? ["the run is under a day old"] : []),
		].join(", and ");
		if (retiring) {
			const weights = openingWeights(keys, control, share, input.retired);
			return {
				step: said("written", `Burning in (${why}): a retired variant's share is split evenly.`),
				weights,
				reason: "retired",
			};
		}
		return { step: said("burn_in", `Burning in: ${why}. The split stays even.`) };
	}
	// The rate or mean the priors are a share of: the control's.
	const baseline = readingOf(control).mean ?? 0;
	const posteriors = live.map((key) =>
		posteriorOf(
			readingOf(key),
			input.binary,
			baseline,
			doc.priors.find((prior) => prior.key === key),
		),
	);
	const chances = chanceOfBest(posteriors, seeded(input.seed), BANDIT.draws, input.lower);
	const total = 100 - share;
	const prior = live.map((key) => previous[keys.indexOf(key)] ?? 0);
	const shares = inHundredths(
		capped(
			chances.map((chance) => chance * total),
			prior,
			total,
			BANDIT.floor,
		),
		total,
	);
	const weights = keys.map((key) =>
		key === control ? share : live.includes(key) ? (shares[live.indexOf(key)] as number) : 0,
	);
	const pBest = keys.map((key) =>
		live.includes(key) ? (chances[live.indexOf(key)] as number) : 0,
	);
	const moved = Math.max(...weights.map((weight, i) => Math.abs(weight - (previous[i] ?? 0))));
	if (doc.paused) {
		return { step: said("paused", "Adapting is paused: the split stays as it is.", pBest) };
	}
	if (!retiring && moved < BANDIT.min_move) {
		return {
			step: said(
				"unchanged",
				`No weight would move ${BANDIT.min_move} point or more: the split stays as it is.`,
				pBest,
			),
		};
	}
	return {
		step: said(
			"written",
			`Split by each test variant's chance of being the best: ${live
				.map((key, i) => `${key} ${((chances[i] as number) * 100).toFixed(1)}%`)
				.join(", ")}.`,
			pBest,
		),
		weights,
		reason: retiring ? "retired" : "update",
		p_best: pBest,
	};
}

/** How often it updates: `auto` hourly at `BANDIT.hourly_units` exposed a day, else daily. */
export function cadenceOf(cadence: BanditCadence, unitsPerDay: number): "hourly" | "daily" {
	if (cadence !== "auto") return cadence;
	return unitsPerDay >= BANDIT.hourly_units ? "hourly" : "daily";
}

/**
 * When the update after one at `now` is due. An update that counted no one
 * (its read failed, or it was paused) keeps the cadence it was due by: its
 * interval since the last, `auto`'s hourly where it was due within half a
 * day of it, never a day's wait for a read that said nothing of traffic.
 */
export function nextUpdateAt(
	doc: Pick<BanditDoc, "cadence" | "last" | "next_at">,
	step: BanditStep,
	launchedAt: number,
	now: number,
): number {
	if (step.units === undefined && doc.cadence === "auto") {
		const since = doc.last?.at ?? launchedAt;
		const kept = doc.next_at === null ? 0 : doc.next_at - since;
		return now + (kept < 12 * 3_600_000 ? 3_600_000 : 86_400_000);
	}
	const units = step.units ?? 0;
	const since = doc.last?.units !== undefined ? doc.last.at : launchedAt;
	const before = doc.last?.units ?? 0;
	const hours = Math.max(1, (now - since) / 3_600_000);
	const perDay = (Math.max(0, units - before) / hours) * 24;
	return now + (cadenceOf(doc.cadence, perDay) === "hourly" ? 3_600_000 : 86_400_000);
}

/** A new version, from a decision that writes one. */
export function versionOf(
	doc: Pick<BanditDoc, "versions">,
	decision: { weights: number[]; reason: BanditVersion["reason"]; p_best?: number[] },
	now: number,
): BanditVersion {
	return {
		version: (doc.versions.at(-1)?.version ?? 0) + 1,
		from: now + BANDIT.lead_ms,
		at: now,
		weights: decision.weights,
		reason: decision.reason,
		...(decision.p_best ? { p_best: decision.p_best } : {}),
	};
}

/** Whether a metric as an experiment keeps it is one a bandit reads as a conversion. */
export function isBinaryMetric(metric: Record<string, unknown>): boolean {
	return metric.type === "funnel" || (metric.type === "mean" && metric.threshold !== undefined);
}

/** Why a metric cannot be a bandit's: null where it can. */
export function banditMetricProblem(metric: Record<string, unknown> | undefined): string | null {
	if (!metric) return "A bandit optimizes its first primary metric: give it one.";
	if (metric.type !== "mean" && metric.type !== "funnel") {
		return "A bandit optimizes a mean or a funnel's conversion: its first primary metric is a ratio or a retention.";
	}
	return null;
}
