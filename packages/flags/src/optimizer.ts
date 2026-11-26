/**
 * Optimizers (API.md §5.59's optimizer): a slot
 * experiment's bandit that keeps testing, its weak arms dropped and new ones
 * added as it runs. Pure: what an optimizer is, which arms it holds, when one
 * drops, how one enters, and what each update decides; `banditplan.ts` keeps
 * its settings, `experiments.ts` writes its candidates, entries and drops,
 * and `banditrun.ts` runs its updates as a bandit's.
 *
 * - **Epochs.** Its run is a sequence of the bandit's weights versions:
 *   any arm added, dropped or reweighted opens one, and each visitor stays
 *   in the version their id was made under (`bandit.ts`). An arm is read
 *   only against the fixed control over its own lifetime, the versions both
 *   had someone in (`@plovent/query`'s `stratifiedPair`), never against an
 *   arm that is gone: an update's Thompson draws an arm at the control's
 *   whole-run mean plus its own lifetime difference from the control.
 * - **Drop rule.** Past its protection — five days in the split and 200
 *   matured units, both — an arm whose chance of beating the control is
 *   under 5%, or whose chance of being the best is under 1%, at three
 *   updates in a row is dropped: cut as the guardrails cut (its people see
 *   the control from then, its windows ended there for the analysis), its
 *   weight none from that version. The last live arm is never dropped.
 * - **New arm.** The optimizer never makes one: it says it has room, an
 *   agent proposes a slot variant (through a proposal's gates), which waits as a
 *   **candidate** (in the rule, no one's share), and once its checks pass it
 *   is added (`add_arm`), entering at max(2%, 1/K of the test share), its
 *   entry share its floor while protected (those it launched with burn in
 *   together and adapt from there), its prior 20 observations at the
 *   control's own rate (neutral), with triage's (API.md §5.57, at most 10) summed in.
 * - **Caps.** At most 6 arms live, the control among them; at most one
 *   arm added a week; 3 candidates waiting; 20 variants in its rule over
 *   the run, as an experiment holds.
 * - **Graduation.** The leader graduates once, past its protection and the
 *   run's first week, its chance of being the best and of beating the
 *   control each 95% or more: a version opens with it, and its
 *   confirmatory read is its lifetime from that version on, people split
 *   after it was chosen, by the always-valid sequential test against the
 *   control (`banditAnswer`'s `confirmation`).
 */

import {
	type ArmPrior,
	type ArmReading,
	BANDIT,
	type BanditDecision,
	type BanditDoc,
	type BanditInput,
	type BanditStep,
	capped,
	chanceOfBest,
	currentWeights,
	inHundredths,
	openingWeights,
	posteriorOf,
	seeded,
} from "./bandit.ts";

const DAY_MS = 86_400_000;

/** An optimizer's rules (API.md §5.59's optimizer). */
export const OPTIMIZER = {
	/** Arms live at once, the control among them. */
	max_arms: 6,
	/** The least a run may be set to: the control and two test arms. */
	min_arms: 3,
	/** Variants its rule holds over the run, live, waiting and dropped: an experiment's most. */
	max_variants: 20,
	/** Candidates waiting at once. */
	max_candidates: 3,
	/** Protection: an arm is not dropped before this long in the split… */
	protect_ms: 5 * DAY_MS,
	/** …and this many matured units. */
	protect_units: 200,
	/** Dropped where its chance of beating the control is under this… */
	drop_vs_control: 0.05,
	/** …or its chance of being the best under this… */
	drop_best: 0.01,
	/** …at this many updates in a row. */
	strikes: 3,
	/** One arm added a week. */
	replace_ms: 7 * DAY_MS,
	/** A new arm's neutral pseudo-observations, at the control's rate. */
	prior_n: 20,
	/** Graduation: its chance of being the best… */
	graduate_best: 0.95,
	/** …and of beating the control. */
	graduate_vs_control: 0.95,
} as const;

/** Where an arm stands. */
export type OptimizerArmState = "candidate" | "live" | "dropped";

/** One arm of an optimizer. */
export interface OptimizerArm {
	key: string;
	state: OptimizerArmState;
	/** When it was proposed into the run, or launched with it. */
	proposed_at: number;
	/** When it entered the split; null while a candidate. */
	entered_at: number | null;
	/** The version it entered with: 1 for those it launched with. */
	entered_version: number | null;
	/** Its share as it entered: its floor while protected. */
	entry_weight: number | null;
	/** Updates in a row past its protection that read it a loser. */
	strikes: number;
	/** The last update's chance of it beating the control over its lifetime. */
	p_control: number | null;
	/** The last update's chance of it being the best live arm. */
	p_best: number | null;
	/** Its matured units at the last update. */
	units: number;
	dropped_at: number | null;
	/** Why it dropped. */
	reason: string | null;
	graduated_at: number | null;
	/** The version its confirmatory read starts with. */
	graduated_version: number | null;
}

/** An optimizer as a bandit keeps it. */
export interface OptimizerDoc {
	/** Arms live at once, the control among them: 3 to 6. */
	max_arms: number;
	arms: OptimizerArm[];
	/** When an arm last entered after launch: one a week. */
	last_added_at: number | null;
}

/** What an update reads of an arm against the control, over the versions both had someone in. */
export interface VsControl {
	/** The control's mean over those versions. */
	control: number;
	/** The arm's. */
	arm: number;
	/** The variance of their difference. */
	variance: number;
	/** The versions read. */
	strata: number;
}

/** An arm's reading for an optimizer's update: the bandit's, and its lifetime against the control. */
export interface OptimizerReading extends ArmReading {
	vs_control?: VsControl | null;
}

/** What an optimizer's update reads. */
export interface OptimizerInput extends BanditInput {
	arms: readonly OptimizerReading[];
}

/** What an update made of an arm, kept whether or not a version is written. */
export interface ArmStat {
	strikes: number;
	p_control: number | null;
	p_best: number | null;
	units: number;
}

/** What an optimizer's update decides: the bandit's, and its drops, graduation and arms' reads. */
export interface OptimizerDecision extends BanditDecision {
	drops?: Array<{ key: string; reason: string }>;
	graduate?: string;
	stats?: Record<string, ArmStat>;
}

/** An optimizer's settings as sent, checked against a draft's variants: the doc, or the field and why. */
export function optimizerOf(
	sent: unknown,
	keys: readonly string[],
	control: string,
	current?: OptimizerDoc,
): { doc: OptimizerDoc } | { attr: string; detail: string } {
	if (sent === null || typeof sent !== "object" || Array.isArray(sent)) {
		return { attr: "bandit.optimizer", detail: "Must be an object: `{}` for the defaults." };
	}
	const given = sent as Record<string, unknown>;
	for (const key of Object.keys(given)) {
		if (key !== "max_arms") {
			return { attr: `bandit.optimizer.${key}`, detail: "Not an optimizer's setting." };
		}
	}
	const most = given.max_arms ?? current?.max_arms ?? OPTIMIZER.max_arms;
	if (
		typeof most !== "number" ||
		!Number.isInteger(most) ||
		most < OPTIMIZER.min_arms ||
		most > OPTIMIZER.max_arms
	) {
		return {
			attr: "bandit.optimizer.max_arms",
			detail: `Arms live at once, the control among them: ${OPTIMIZER.min_arms} to ${OPTIMIZER.max_arms}.`,
		};
	}
	const tests = keys.filter((key) => key !== control);
	if (tests.length + 1 > most) {
		return {
			attr: "bandit.optimizer.max_arms",
			detail: `It launches with ${tests.length + 1} arms, the control among them: more than its ${most}. Take variants out, or raise \`max_arms\`.`,
		};
	}
	return { doc: { max_arms: most, arms: [], last_added_at: null } };
}

/** An optimizer as it launches: each test variant split an arm, entered with the opening version. */
export function openedOptimizer(
	doc: OptimizerDoc,
	keys: readonly string[],
	control: string,
	weights: readonly number[],
	retired: readonly string[],
	now: number,
): OptimizerDoc {
	return {
		...doc,
		last_added_at: null,
		arms: keys
			.filter((key) => key !== control && !retired.includes(key))
			.map((key) => ({
				...blankArm(key, now),
				state: "live",
				entered_at: now,
				entered_version: 1,
				entry_weight: weights[keys.indexOf(key)] ?? null,
			})),
	};
}

const blankArm = (key: string, now: number): OptimizerArm => ({
	key,
	state: "candidate",
	proposed_at: now,
	entered_at: null,
	entered_version: null,
	entry_weight: null,
	strikes: 0,
	p_control: null,
	p_best: null,
	units: 0,
	dropped_at: null,
	reason: null,
	graduated_at: null,
	graduated_version: null,
});

/** The arms in its split: live, and not cut by its guardrails nor excluded. */
export function liveArms(doc: OptimizerDoc, retired: readonly string[]): string[] {
	return doc.arms
		.filter((arm) => arm.state === "live" && !retired.includes(arm.key))
		.map((arm) => arm.key);
}

/** The candidates waiting to be added. */
export const candidatesOf = (doc: OptimizerDoc): string[] =>
	doc.arms.filter((arm) => arm.state === "candidate").map((arm) => arm.key);

/** Whether an arm is still protected from its drop rule: under five days in the split, or 200 units. */
export function isProtected(arm: OptimizerArm, units: number, now: number): boolean {
	return (
		arm.entered_at === null ||
		now - arm.entered_at < OPTIMIZER.protect_ms ||
		units < OPTIMIZER.protect_units
	);
}

/** Where an optimizer stands for a new arm: room for how many, and from when one may enter. */
export interface OptimizerRoom {
	/** New arms it has room for now, past those waiting: 0 where full. */
	arms: number;
	/** When the next may enter, a week after the last did; null where it may now. */
	next_add_at: number | null;
	/** Why it has none, where it has none. */
	full: string | null;
}

/** Its room for a new arm. */
export function roomOf(
	doc: OptimizerDoc,
	keys: readonly string[],
	retired: readonly string[],
	now: number,
): OptimizerRoom {
	const live = liveArms(doc, retired).length;
	const waiting = candidatesOf(doc).length;
	const free = doc.max_arms - 1 - live - waiting;
	const next =
		doc.last_added_at !== null && now - doc.last_added_at < OPTIMIZER.replace_ms
			? doc.last_added_at + OPTIMIZER.replace_ms
			: null;
	const ruleLeft = OPTIMIZER.max_variants - keys.length;
	const arms = Math.max(0, Math.min(free, ruleLeft, OPTIMIZER.max_candidates - waiting));
	const full =
		arms > 0
			? null
			: ruleLeft <= 0
				? `Its rule holds ${OPTIMIZER.max_variants} variants, the most an experiment holds: ship its best arm or end it, and start another.`
				: free <= 0
					? `${live + 1} of ${doc.max_arms} arms live${waiting > 0 ? `, ${waiting} waiting` : ""}: an arm enters once one drops.`
					: `${waiting} candidates wait: add or replace them first.`;
	return { arms, next_add_at: next, full };
}

/**
 * Why a proposal may not be kept as a candidate under `key`, or null: a
 * live or dropped arm's key is never reused (its people's versions name
 * it); a new key needs room.
 */
export function candidateProblem(
	doc: OptimizerDoc,
	keys: readonly string[],
	control: string,
	key: string,
	retired: readonly string[],
	now: number,
): string | null {
	if (key === control) return "The control is the code's own: propose a test arm.";
	const arm = doc.arms.find((one) => one.key === key);
	if (arm && arm.state !== "candidate") {
		return `\`${key}\` is ${arm.state === "live" ? "a live" : "a dropped"} arm's key: its people's versions name it. Propose under a new key.`;
	}
	if (arm || keys.includes(key)) {
		return arm ? null : `\`${key}\` is a variant of its rule already: propose under a new key.`;
	}
	const room = roomOf(doc, keys, retired, now);
	return room.arms > 0 ? null : `No room for a new arm: ${room.full}`;
}

/** An optimizer's arms with a candidate kept: added, or its proposal written again. */
export function withCandidate(doc: OptimizerDoc, key: string, now: number): OptimizerDoc {
	const arm = doc.arms.find((one) => one.key === key);
	if (arm) {
		return {
			...doc,
			arms: doc.arms.map((one) => (one.key === key ? { ...one, proposed_at: now } : one)),
		};
	}
	return { ...doc, arms: [...doc.arms, blankArm(key, now)] };
}

/** A candidate added: its version's weights and the optimizer after; or why not. */
export function plannedAdd(
	doc: BanditDoc,
	keys: readonly string[],
	control: string,
	key: string,
	retired: readonly string[],
	now: number,
): { weights: number[]; optimizer: OptimizerDoc; entry: number } | { problem: string } {
	const optimizer = doc.optimizer;
	if (!optimizer) return { problem: "This experiment is no optimizer: it adds no arms." };
	const arm = optimizer.arms.find((one) => one.key === key);
	if (!arm || arm.state !== "candidate") {
		return {
			problem: arm
				? `\`${key}\` is ${arm.state === "live" ? "live already" : "dropped"}: propose a new arm.`
				: `\`${key}\` is no candidate: propose it first (\`POST /v0/slots/{key}/proposals\`).`,
		};
	}
	if (!keys.includes(key)) return { problem: `\`${key}\` is not in its rule.` };
	const live = liveArms(optimizer, retired);
	if (live.length + 2 > optimizer.max_arms) {
		return {
			problem: `${live.length + 1} of ${optimizer.max_arms} arms are live: one enters once another drops.`,
		};
	}
	if (optimizer.last_added_at !== null && now - optimizer.last_added_at < OPTIMIZER.replace_ms) {
		return {
			problem: `One arm enters a week: the next from ${new Date(optimizer.last_added_at + OPTIMIZER.replace_ms).toISOString()}.`,
		};
	}
	if (doc.versions.length >= BANDIT.max_versions) {
		return { problem: `${BANDIT.max_versions} versions written: its split moves no more.` };
	}
	const total = 100 - doc.control_share;
	const entry = Math.round(Math.max(BANDIT.floor, total / (live.length + 1)) * 100) / 100;
	const previous = currentWeights(doc);
	const others = live.map((one) => previous[keys.indexOf(one)] ?? 0);
	// The others shrink alike to make its room, none under the floor.
	const rest = inHundredths(capped(others, others, total - entry, BANDIT.floor), total - entry);
	const weights = keys.map((one) =>
		one === control
			? doc.control_share
			: one === key
				? entry
				: live.includes(one)
					? (rest[live.indexOf(one)] as number)
					: 0,
	);
	const version = (doc.versions.at(-1)?.version ?? 0) + 1;
	return {
		weights,
		entry,
		optimizer: {
			...optimizer,
			last_added_at: now,
			arms: optimizer.arms.map((one) =>
				one.key === key
					? {
							...one,
							state: "live",
							entered_at: now,
							entered_version: version,
							entry_weight: entry,
							strikes: 0,
						}
					: one,
			),
		},
	};
}

/** The optimizer with an update's reads, drops and graduation kept, by key: an arm added meanwhile kept as it is. */
export function withStats(
	doc: OptimizerDoc,
	stats: Readonly<Record<string, ArmStat>>,
	drops: readonly { key: string; reason: string }[],
	graduate: { key: string; version: number } | null,
	now: number,
): OptimizerDoc {
	return {
		...doc,
		arms: doc.arms.map((arm) => {
			if (arm.state !== "live") return arm;
			const stat = stats[arm.key];
			const drop = drops.find((one) => one.key === arm.key);
			return {
				...arm,
				...stat,
				...(drop ? { state: "dropped" as const, dropped_at: now, reason: drop.reason } : {}),
				...(graduate?.key === arm.key
					? { graduated_at: now, graduated_version: graduate.version }
					: {}),
			};
		}),
	};
}

/** The standard normal's distribution function: Abramowitz and Stegun's 7.1.26, to 1.5e-7. */
export function normalCdf(z: number): number {
	const x = Math.abs(z) / Math.SQRT2;
	const t = 1 / (1 + 0.3275911 * x);
	const erf =
		1 -
		t *
			(0.254829592 +
				t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429)))) *
			Math.exp(-x * x);
	return z >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}

/**
 * An arm's chance of beating the control over its lifetime: its difference
 * from the control read as Normal, flat prior; less where less is better.
 * Null where it has none to read.
 */
export function chanceOfBeatingControl(
	vs: VsControl | null | undefined,
	lower: boolean,
): number | null {
	if (!vs || !(vs.variance > 0) || !Number.isFinite(vs.arm) || !Number.isFinite(vs.control)) {
		return null;
	}
	const z = (vs.arm - vs.control) / Math.sqrt(vs.variance);
	return normalCdf(lower ? -z : z);
}

/**
 * An arm as Thompson draws it: the control's whole-run mean plus its own
 * lifetime difference from the control, so an arm that entered late is
 * drawn against the same baseline as one that ran from the start, its
 * variance the difference's. Its own reading where it has none.
 */
export function lifetimeReading(reading: OptimizerReading, baseline: number): ArmReading {
	const vs = reading.vs_control;
	if (!vs || !(vs.variance > 0)) return reading;
	return {
		key: reading.key,
		units: reading.units,
		mean: baseline + (vs.arm - vs.control),
		variance: vs.variance,
	};
}

/**
 * An optimizer's update: a bandit's burn-in while its opening arms read
 * too few, then Thompson's over its live arms' lifetime readings, each
 * new arm's prior neutral; each arm past its protection given a strike
 * where it reads a loser, and dropped at three; the leader graduated where
 * it is sure of it; floors and caps as a bandit's, a protected arm added
 * since launch floored at its entry share. A version where an arm drops, graduates or retires, or
 * a weight moves a point.
 */
export function decideOptimizer(input: OptimizerInput): OptimizerDecision {
	const { keys, control, doc, now } = input;
	const optimizer = doc.optimizer as OptimizerDoc;
	const previous = currentWeights(doc);
	const share = doc.control_share;
	const armOf = (key: string) => optimizer.arms.find((arm) => arm.key === key);
	const live = liveArms(optimizer, input.retired).filter((key) => keys.includes(key));
	const idle = keys.filter((key) => key !== control && !live.includes(key));
	const readingOf = (key: string): OptimizerReading =>
		input.arms.find((arm) => arm.key === key) ?? { key, units: 0, mean: null, variance: null };
	const units = input.arms.reduce((sum, arm) => sum + arm.units, 0);
	const retiring = keys.some(
		(key, i) => key !== control && idle.includes(key) && (previous[i] ?? 0) > 0,
	);
	const said = (
		outcome: BanditStep["outcome"],
		detail: string,
		p?: Record<string, number>,
		pc?: Record<string, number | null>,
	): BanditStep => ({
		at: now,
		outcome,
		detail,
		units,
		arms: keys
			.filter((key) => key === control || live.includes(key))
			.map((key) => {
				const reading = readingOf(key);
				return {
					key,
					units: reading.units,
					mean: reading.mean,
					p_best: p ? (p[key] ?? null) : null,
					...(pc && key !== control ? { p_control: pc[key] ?? null } : {}),
				};
			}),
	});
	if (doc.versions.length >= BANDIT.max_versions) {
		return {
			step: said(
				"full",
				`${BANDIT.max_versions} versions written: the split stays as it is. Ship its best arm or end it, and start another.`,
			),
		};
	}
	if (live.length === 0) {
		return { step: said("unchanged", "No arm is live: the split stays as it is.") };
	}
	// Burn-in is the run's opening: its opening arms and the control read enough, and a day passed.
	const opening = live.filter((key) => armOf(key)?.entered_version === 1);
	const short = [control, ...opening].filter((key) => readingOf(key).units < BANDIT.burn_in_units);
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
			return {
				step: said("written", `Burning in (${why}): a retired arm's share is split evenly.`),
				weights: openingWeights(keys, control, share, idle),
				reason: "retired",
			};
		}
		return { step: said("burn_in", `Burning in: ${why}. The split stays even.`) };
	}
	const baseline = readingOf(control).mean ?? 0;
	const posteriors = live.map((key) => {
		const arm = armOf(key);
		return posteriorOf(
			lifetimeReading(readingOf(key), baseline),
			input.binary,
			baseline,
			doc.priors.find((prior: ArmPrior) => prior.key === key),
			// A new arm's neutral prior; those it launched with burned in together.
			(arm?.entered_version ?? 1) > 1 ? OPTIMIZER.prior_n : 0,
		);
	});
	const chances = chanceOfBest(posteriors, seeded(input.seed), BANDIT.draws, input.lower);
	const pBest: Record<string, number> = {};
	const pControl: Record<string, number | null> = {};
	const stats: Record<string, ArmStat> = {};
	for (const [i, key] of live.entries()) {
		const arm = armOf(key) as OptimizerArm;
		const reading = readingOf(key);
		const best = chances[i] as number;
		const beats = chanceOfBeatingControl(reading.vs_control, input.lower);
		pBest[key] = best;
		pControl[key] = beats;
		const losing =
			!isProtected(arm, reading.units, now) &&
			((beats !== null && beats < OPTIMIZER.drop_vs_control) || best < OPTIMIZER.drop_best);
		stats[key] = {
			// Paused, nothing counts toward a drop.
			strikes: doc.paused ? arm.strikes : losing ? arm.strikes + 1 : 0,
			p_control: beats,
			p_best: best,
			units: reading.units,
		};
	}
	if (doc.paused) {
		return {
			step: said("paused", "Adapting is paused: the split stays as it is.", pBest, pControl),
			stats,
		};
	}
	let dropping = live.filter((key) => (stats[key]?.strikes ?? 0) >= OPTIMIZER.strikes);
	if (dropping.length === live.length) {
		// The last arm standing stays: the best of them by its chance.
		const keep = [...dropping].sort((a, b) => (pBest[b] ?? 0) - (pBest[a] ?? 0))[0];
		dropping = dropping.filter((key) => key !== keep);
	}
	const drops = dropping.map((key) => ({
		key,
		reason: `Dropped by its optimizer: ${OPTIMIZER.strikes} updates in a row past its protection read its chance of beating the control at ${pct(pControl[key] ?? null)} (under ${OPTIMIZER.drop_vs_control * 100}%) or of being the best at ${pct(pBest[key] ?? null)} (under ${OPTIMIZER.drop_best * 100}%).`,
	}));
	const survivors = live.filter((key) => !dropping.includes(key));
	// Graduation: the leader, once, where it is sure of it past its protection and the run's first week.
	const graduated = optimizer.arms.some(
		(arm) => arm.graduated_at !== null && arm.state === "live" && survivors.includes(arm.key),
	);
	const leader = [...survivors].sort((a, b) => (pBest[b] ?? 0) - (pBest[a] ?? 0))[0];
	const graduate =
		!graduated &&
		leader !== undefined &&
		(pBest[leader] ?? 0) >= OPTIMIZER.graduate_best &&
		(pControl[leader] ?? 0) >= OPTIMIZER.graduate_vs_control &&
		!isProtected(armOf(leader) as OptimizerArm, readingOf(leader).units, now) &&
		now - input.launched_at >= BANDIT.winner_days * DAY_MS
			? leader
			: undefined;
	const total = 100 - share;
	const sum = survivors.reduce((acc, key) => acc + (pBest[key] ?? 0), 0);
	const targets = survivors.map((key) =>
		sum > 0 ? ((pBest[key] ?? 0) / sum) * total : total / survivors.length,
	);
	// An arm added since launch keeps its entry share while protected; those it launched with
	// burned in together and adapt from there, as a bandit's do: their entry shares, as floors,
	// would be the whole test share, and hold the split for their five days.
	const floors = survivors.map((key) => {
		const arm = armOf(key) as OptimizerArm;
		return (arm.entered_version ?? 1) > 1 &&
			isProtected(arm, readingOf(key).units, now) &&
			arm.entry_weight !== null
			? Math.max(BANDIT.floor, arm.entry_weight)
			: BANDIT.floor;
	});
	const shares = inHundredths(
		capped(
			targets,
			survivors.map((key) => previous[keys.indexOf(key)] ?? 0),
			total,
			floors,
		),
		total,
	);
	const weights = keys.map((key) =>
		key === control
			? share
			: survivors.includes(key)
				? (shares[survivors.indexOf(key)] as number)
				: 0,
	);
	const p_best = keys.map((key) => pBest[key] ?? 0);
	const moved = Math.max(...weights.map((weight, i) => Math.abs(weight - (previous[i] ?? 0))));
	if (drops.length === 0 && !graduate && !retiring && moved < BANDIT.min_move) {
		return {
			step: said(
				"unchanged",
				`No weight would move ${BANDIT.min_move} point or more: the split stays as it is.`,
				pBest,
				pControl,
			),
			stats,
		};
	}
	const reason =
		drops.length > 0 ? "dropped" : graduate ? "graduated" : retiring ? "retired" : "update";
	const detail = [
		`Split by each live arm's chance of being the best: ${survivors.map((key) => `${key} ${pct(pBest[key] ?? null)}`).join(", ")}.`,
		...(drops.length > 0 ? [`Dropped: ${dropping.join(", ")}.`] : []),
		...(graduate
			? [
					`Graduated: ${graduate}, its confirmatory read against the control starting with this version.`,
				]
			: []),
	].join(" ");
	return {
		step: said("written", detail, pBest, pControl),
		weights,
		reason,
		p_best,
		...(drops.length > 0 ? { drops } : {}),
		...(graduate ? { graduate } : {}),
		stats,
	};
}

const pct = (value: number | null) => (value === null ? "unread" : `${(value * 100).toFixed(1)}%`);

/** Updates left before an arm would drop, where it keeps reading a loser; null while protected or winning. */
export function dropCountdown(arm: OptimizerArm, now: number): number | null {
	if (arm.state !== "live" || arm.strikes === 0 || isProtected(arm, arm.units, now)) return null;
	return Math.max(0, OPTIMIZER.strikes - arm.strikes);
}
