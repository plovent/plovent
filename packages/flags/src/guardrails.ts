/**
 * Guardrails on a widening (API.md §5.45; research/agent-writes-design-2026-10-08.md
 * §9 and slice 5): while a flag's rollout or an experiment is widening, its
 * guardrails are checked every few minutes, and one that breaches puts the
 * change back on its own — the experiment paused, the flag returned to where
 * it was before the widening began — recorded as `system`, marked on the
 * charts and told to the project's destinations.
 *
 * What a guardrail is:
 * - **A metric of an experiment's,** by default its secondary metrics, where
 *   PostHog keeps guardrails ("Add guardrail metrics as secondary, not
 *   primary": `products/experiments/skills/diagnosing-experiment-health` at
 *   `f0b630d2ce`), judged against its goal.
 * - **Exceptions per exposed one:** an experiment's variants against its
 *   control; a plain flag's rollout against those its rollout misses, the
 *   flag's previous state for them, split by the same hash.
 * - **An insight alert** named for it, firing since the widening began.
 *
 * Each metric is judged by a frequentist sequential test, whose always-valid
 * p-values may be read every few minutes without the false alarms repeated
 * looks at a fixed-sample test give (the peeking PostHog's guidance warns
 * of: "Significance reached ... is not a green light"), at the project's
 * `alpha`, and only once each side has `min_exposures`. Unclear evidence —
 * too few exposures, no statistic — never rolls anything back, and a
 * rollback never widens anything.
 *
 * A watch begins with the first widening the guardrails apply to (an
 * agent's, on unless set; a person's where the project or the object asks)
 * and lasts `watch_hours` after the last one. A person's change since stops
 * it: the change is theirs then, and nothing is put back over it.
 */

import {
	calculatorMetricType,
	detectableShift,
	effectiveSamples,
	type Shift,
} from "@plovent/query";
import type { ActivityEntry, ActivityNote, ActivityScope } from "./activity.ts";
import type { ExperimentRead } from "./experimentdesk.ts";
import {
	armsOf,
	canonical,
	experimentQuestion,
	metricNameOf,
	resolvedMetrics,
} from "./experimentquestions.ts";
import { experimentStatus, type Json, ruleOf } from "./experiments.ts";
import type { FlagStore, StoredFlag } from "./store.ts";

// ---------------------------------------------------------------------------
// Settings.

/** The project's guardrails: project settings' `guardrails`. */
export interface GuardrailSettings {
	/** Whether widenings are watched at all. */
	enabled: boolean;
	/** Limited credentials' widenings: watched unless set. */
	limited: boolean;
	/** Widenings with full access: watched only where set, or where an object asks. */
	full_access: boolean;
	/** The sequential test's significance level. */
	alpha: number;
	/** Exposures each side needs before a metric is judged at all. */
	min_exposures: number;
	/** How often a widening's guardrails are checked. */
	check_minutes: number;
	/** How long after the last widening they are watched. */
	watch_hours: number;
	/** Whether exceptions per exposed one are a guardrail unless an object says. */
	exceptions: boolean;
}

export const GUARDRAIL_DEFAULTS: GuardrailSettings = {
	enabled: true,
	limited: true,
	full_access: false,
	alpha: 0.05,
	min_exposures: 100,
	check_minutes: 15,
	watch_hours: 24,
	exceptions: true,
};

const numberIn = (value: unknown, low: number, high: number, fallback: number) =>
	typeof value === "number" && Number.isFinite(value) && value >= low && value <= high
		? value
		: fallback;

const flagOr = (value: unknown, fallback: boolean) =>
	typeof value === "boolean" ? value : fallback;

/** The project's guardrails as kept, each one not kept, or not one, its default. */
export function guardrailSettingsOf(stored: unknown): GuardrailSettings {
	const kept =
		stored !== null && typeof stored === "object" && !Array.isArray(stored)
			? (stored as Record<string, unknown>)
			: {};
	const d = GUARDRAIL_DEFAULTS;
	return {
		enabled: flagOr(kept.enabled, d.enabled),
		limited: flagOr(kept.limited, d.limited),
		full_access: flagOr(kept.full_access, d.full_access),
		alpha: numberIn(kept.alpha, 0.0001, 0.5, d.alpha),
		min_exposures: Math.round(numberIn(kept.min_exposures, 50, 1_000_000, d.min_exposures)),
		check_minutes: Math.round(numberIn(kept.check_minutes, 5, 1_440, d.check_minutes)),
		watch_hours: numberIn(kept.watch_hours, 1, 720, d.watch_hours),
		exceptions: flagOr(kept.exceptions, d.exceptions),
	};
}

/** A flag's or an experiment's own guardrails, over the project's. */
export interface GuardrailConfig {
	/** `true`: watch every widening of it; `false`: none; null: as the project says for its maker. */
	enabled: boolean | null;
	/** An experiment's metrics that are guardrails, by uuid; null: its secondary metrics. */
	metrics: string[] | null;
	/** Exceptions per exposed one; null: as the project says. */
	exceptions: boolean | null;
	/** Insight alerts, by id, whose firing is a breach. */
	alerts: string[];
}

export const NO_CONFIG: GuardrailConfig = {
	enabled: null,
	metrics: null,
	exceptions: null,
	alerts: [],
};

const strings = (value: unknown): string[] =>
	Array.isArray(value) ? value.filter((one): one is string => typeof one === "string") : [];

export function configOf(stored: unknown): GuardrailConfig {
	const kept =
		stored !== null && typeof stored === "object" && !Array.isArray(stored)
			? (stored as Record<string, unknown>)
			: {};
	return {
		enabled: typeof kept.enabled === "boolean" ? kept.enabled : null,
		metrics: Array.isArray(kept.metrics) ? strings(kept.metrics) : null,
		exceptions: typeof kept.exceptions === "boolean" ? kept.exceptions : null,
		alerts: strings(kept.alerts),
	};
}

/** Whether a widening by a credential, limited or not, is watched, as the object and the project say. */
export function watched(
	settings: GuardrailSettings,
	config: GuardrailConfig,
	limited: boolean,
): boolean {
	if (!settings.enabled || config.enabled === false) return false;
	if (config.enabled === true) return true;
	return limited ? settings.limited : settings.full_access;
}

// ---------------------------------------------------------------------------
// Watches and checks.

export type WatchStatus = "watching" | "rolling_back" | "rolled_back" | "cleared" | "stopped";

/** How one guardrail stood at a check. */
export type Verdict = "breach" | "clear" | "insufficient" | "failed";

export interface GuardrailVerdict {
	/** The metric's name, `exceptions`, or the alert's. */
	name: string;
	kind: "metric" | "exceptions" | "alert";
	/** The metric's uuid, or the alert's id. */
	id: string | null;
	verdict: Verdict;
	/** Words a person or a model can act on. */
	detail: string;
	/** The variant that breached, or the worst. */
	variant?: string;
	/** The middle of its interval: the lift, taken as `difference` says. */
	delta?: number | null;
	/**
	 * How the lift is taken: exceptions' absolute, per exposed one, so a
	 * control with none is judged; a metric's relative unless its experiment says.
	 */
	difference?: "absolute" | "relative";
	/** What the guardrail could not see, said with its verdict. */
	warning?: string;
	/** A guardrail that can never answer as its object stands: its watch says `unwatched`. */
	unwatched?: boolean;
	p_value?: number | null;
	interval?: [number, number] | null;
	/** Exposures by variant. */
	exposures?: Record<string, number>;
	/** A clear or unclear check's sight: the smallest move against its goal it would call a breach. */
	detectable?: GuardrailSight;
}

/**
 * How far a check can see (`detectableShift`): what a metric would have to
 * move against its goal, as its lift is taken, for the sequential test to
 * call it a breach — at the exposures so far, or, short of `min_exposures`,
 * once the smaller side has them, the split as it is.
 */
export interface GuardrailSight {
	difference: "absolute" | "relative";
	way: "up" | "down";
	/** An amount per exposed one, or a share of the control's mean; null where nothing sizes it. */
	value: number | null;
	at: "now" | "min_exposures";
	/** The exposures it is said at. */
	exposures: Record<string, number>;
}

export interface GuardrailCheck {
	check: number;
	at: number;
	verdict: "breach" | "clear" | "insufficient";
	guardrails: GuardrailVerdict[];
}

/** What a rollback did. */
export interface GuardrailRollback {
	/** The entry the rollback was recorded as, `system`'s. */
	entry: number | null;
	action: "paused" | "turned_off" | "restored" | "already_narrowed";
	at: number;
	breach: GuardrailVerdict;
	/** The annotation made for it on the charts. */
	annotation: string | null;
}

/** A widening watched: what its checks read, and how it ended. */
export interface GuardrailWatch {
	scope: ActivityScope;
	item_id: string;
	/** The flag's key, or the experiment's name. */
	item_key: string;
	status: WatchStatus;
	/** Whether the last widening was a limited credential's. */
	limited: boolean;
	/** When the watch began: its first widening. */
	started_at: number;
	/** The entry of its first widening, whose `before` a flag returns to. */
	first_entry: number;
	last_increase_at: number;
	last_entry: number;
	/** When its next check is due; null when none is. */
	next_check_at: number | null;
	/** Checks started, and recorded. */
	checks: number;
	checked: number;
	last_check: GuardrailCheck | null;
	/**
	 * When a check last answered: one whose questions were not all failed, a
	 * budget's refusal or a query's error. Absent in a watch kept before it was.
	 */
	answered_at?: number | null;
	rollback: GuardrailRollback | null;
	/** Why it ended, where it did. */
	reason: string | null;
	updated_at: number;
}

/** What a check asks: a metric's question, and how it is judged. */
export interface GuardrailAsk {
	name: string;
	kind: "metric" | "exceptions";
	id: string | null;
	goal: "increase" | "decrease";
	question: Json;
	/** How its lift is asked: exceptions' absolute; a metric's as its experiment says. */
	difference?: "absolute" | "relative";
	/** What it cannot see, said with every verdict. */
	warning?: string;
	/** What each exposed one's value is, for its sight: 1 or 0, a count, or any amount. */
	shape?: Shift["shape"];
}

export interface GuardrailPlan {
	scope: ActivityScope;
	item_id: string;
	item_key: string;
	check: number;
	/** When the watch began: an alert firing since then is a breach. */
	since: number;
	asks: GuardrailAsk[];
	alerts: string[];
	min_exposures: number;
	/** The sequential test's level, which its sight is sized at: the project's `alpha`. */
	alpha?: number;
	/**
	 * Why a plain flag's exceptions cannot be asked at all: its rules give them
	 * no arms to compare (`flagArms`). A check says so, and answers nothing of them.
	 */
	blind?: string;
}

/** What a check's record answers: how it stood, and what was done. */
export interface GuardrailRecorded {
	status: WatchStatus | "none";
	check: GuardrailCheck | null;
	rollback: GuardrailRollback | null;
	/** The project's internal events to send: a rollback's. */
	events: { event: string; properties: Json }[];
	/** The words to mark the charts with, where a rollback wants them and none is made yet. */
	annotation: { content: string; at: number; entry: number } | null;
}

/** What a widening is watched on: a flag or an experiment; a cohort's change widens nothing of its own, nor a share link's. */
export type GuardedScope = Extract<ActivityScope, "FeatureFlag" | "Experiment">;

/** A check due: the watch, and the number it is given. */
export interface GuardrailDue {
	scope: GuardedScope;
	item_id: string;
	check: number;
	instance: string;
}

/** Who a rollback is recorded as. */
export const GUARDRAIL_PRINCIPAL = { id: "system", label: "Plovent guardrails" } as const;

/** The internal event a rollback sends to the project's destinations. */
export const GUARDRAIL_ROLLBACK_EVENT = "$guardrail_rollback";

/** The arm those a plain flag's rollout missed are counted in. */
export const NOT_SERVED = "not_served";

/**
 * Exceptions per exposed one: the count each has of `$exception`, the
 * client's, and of `$cloudflare_issue_occurrence`, its requests' errors in
 * the project's Workers, which a Cloudflare connection records under the
 * person and session `@plovent/worker` put on the span (API.md §5.22). As
 * `/v0/query` reads a metric: no `name` in its source.
 */
export const EXCEPTIONS_METRIC: Json = {
	type: "mean",
	source: {
		event: null,
		filters: [
			{
				type: "event_metadata",
				key: "event",
				operator: "exact",
				value: ["$exception", "$cloudflare_issue_occurrence"],
			},
		],
	},
};

/**
 * What an exceptions guardrail says where the project's browsers capture no
 * uncaught errors (`autocapture_exceptions_opt_in: false`): it still counts
 * the exceptions a site captures itself and its Workers' issues, but a change
 * that breaks a page unseen would measure as nothing against nothing.
 */
export const EXCEPTIONS_UNSEEN =
	"Exception autocapture is off for this project (`autocapture_exceptions_opt_in: false`), so uncaught browser errors are not counted, only exceptions the site captures itself and its Workers' issues: turn it on for this guardrail to see a page that breaks.";

export type GuardrailCall =
	| { op: "status"; scope: ActivityScope; item_id: string }
	| {
			op: "configure";
			scope: ActivityScope;
			item_id: string;
			config: Partial<GuardrailConfig>;
	  }
	| { op: "plan"; scope: ActivityScope; item_id: string; check: number; now: number }
	| {
			op: "record";
			scope: ActivityScope;
			item_id: string;
			check: number;
			results: GuardrailVerdict[];
			now: number;
	  }
	| { op: "annotated"; scope: ActivityScope; item_id: string; annotation: string }
	| { op: "due"; now: number };

export type GuardrailAnswer<C extends GuardrailCall> = C extends { op: "status" }
	? {
			config: GuardrailConfig;
			watch: GuardrailWatch | null;
			settings: GuardrailSettings;
			/** Whether the project's browsers capture uncaught errors, which an exceptions guardrail reads. */
			exceptions_captured: boolean;
		}
	: C extends { op: "configure" }
		? GuardrailConfig
		: C extends { op: "plan" }
			? GuardrailPlan | null
			: C extends { op: "record" }
				? GuardrailRecorded
				: C extends { op: "annotated" }
					? boolean
					: C extends { op: "due" }
						? GuardrailDue[]
						: never;

// ---------------------------------------------------------------------------
// Judging.

interface VariantNumbers {
	key: string;
	number_of_samples?: number;
	/** The metric's sum over the variant's exposed: a mean's numerator. */
	sum?: number;
	sum_squares?: number;
	/** A sampled project's: its exposed one's weights squared (`effectiveSamples`). */
	weight_sum_squares?: number;
	significant?: boolean | null;
	delta?: number | null;
	p_value?: number | null;
	confidence_interval?: [number, number] | null;
	credible_interval?: [number, number] | null;
	validation_failures?: string[];
}

/** Whether a variant's lift goes against its metric's goal. */
const harmful = (delta: number | null | undefined, goal: "increase" | "decrease") =>
	typeof delta === "number" && (goal === "decrease" ? delta > 0 : delta < 0);

const percent = (delta: number) => `${delta > 0 ? "+" : ""}${(delta * 100).toFixed(1)}%`;

/**
 * A side's exposed as the sequential test counts them: each kept person
 * once, however many a sampled project's stand for; its exposed where none
 * was sampled.
 */
const drawnOf = (side: VariantNumbers): number =>
	effectiveSamples({
		number_of_samples: side.number_of_samples ?? 0,
		...(side.weight_sum_squares === undefined
			? {}
			: { weight_sum_squares: side.weight_sum_squares }),
	});

/** A side's mean, where its sum is told: what an absolute lift is the difference of. */
const meanOfSide = (side: VariantNumbers): number | null =>
	typeof side.sum === "number" && (side.number_of_samples ?? 0) > 0
		? side.sum / (side.number_of_samples as number)
		: null;

/** A small amount as people read it: two significant figures, no exponent. */
const amount = (value: number) =>
	Math.abs(value) >= 0.01 || value === 0
		? Number(value.toPrecision(2)).toString()
		: value.toExponential(1);

/** How far a breaching variant moved, as its lift is taken. */
function movedBy(
	ask: Pick<GuardrailAsk, "goal" | "difference">,
	baseline: VariantNumbers,
	variant: VariantNumbers,
): string {
	const way = ask.goal === "decrease" ? "up" : "down";
	const delta = variant.delta as number;
	if (ask.difference !== "absolute") return `went ${way} ${percent(delta)}`;
	const before = meanOfSide(baseline);
	const after = meanOfSide(variant);
	const means = before !== null && after !== null ? ` (${amount(before)} to ${amount(after)})` : "";
	return `went ${way} by ${amount(Math.abs(delta))} per exposed one${means}`;
}

/**
 * What a check can see against `baseline` (`GuardrailSight`): for each test
 * variant, the smallest move against the goal the sequential test would
 * call significant at their exposures — or, short of `min_exposures`, once
 * the smaller side has them, the split as it is (even, where a side has
 * none) — at the control's mean and spread; the least sensitive of them.
 * Its exposures are draws (`drawnOf`): of a sampled project, the kept.
 */
function sightOf(
	ask: Pick<GuardrailAsk, "kind" | "goal" | "difference" | "shape">,
	baseline: VariantNumbers,
	variants: readonly VariantNumbers[],
	minExposures: number,
	test: { alpha: number; tuning_parameter?: number },
): GuardrailSight {
	const n = baseline.number_of_samples ?? 0;
	const sum = baseline.sum ?? 0;
	const mean = n > 0 ? sum / n : 0;
	const variance = n > 1 ? Math.max(((baseline.sum_squares ?? 0) - sum ** 2 / n) / (n - 1), 0) : 0;
	const drawn = drawnOf(baseline);
	const fewest = Math.min(drawn, ...variants.map(drawnOf));
	const at = fewest < minExposures ? "min_exposures" : "now";
	const scale = at === "now" ? 1 : fewest > 0 ? minExposures / fewest : null;
	const difference = ask.difference ?? "relative";
	const way = ask.goal === "decrease" ? "up" : "down";
	const exposures: Record<string, number> = {
		[baseline.key]: scale === null ? minExposures : Math.round(drawn * scale),
	};
	let value: number | null = null;
	for (const variant of variants) {
		const treated = scale === null ? minExposures : Math.round(drawnOf(variant) * scale);
		exposures[variant.key] = treated;
		const shift = detectableShift({
			mean,
			variance,
			treated,
			control: exposures[baseline.key] as number,
			alpha: test.alpha,
			...(test.tuning_parameter === undefined ? {} : { tuning_parameter: test.tuning_parameter }),
			way,
			difference,
			shape: ask.shape ?? (ask.kind === "exceptions" ? "count" : "mean"),
		});
		if (shift !== null) value = Math.max(value ?? 0, shift);
	}
	return { difference, way, value, at, exposures };
}

/** A check's sight in words, to follow its verdict's. */
function sightWords(sight: GuardrailSight, minExposures: number, baseline: VariantNumbers): string {
	if (sight.value === null) return "";
	const move = sight.way === "up" ? "rise" : "fall";
	const size =
		sight.difference === "absolute"
			? `${amount(sight.value)} or more per exposed one`
			: `${Number((sight.value * 100).toPrecision(2))}% or more`;
	// Over a clean control, a rise per exposed one is about that share of those treated throwing.
	const treated = Math.min(
		...Object.entries(sight.exposures)
			.filter(([key]) => key !== baseline.key)
			.map(([, n]) => n),
	);
	const counted =
		sight.difference === "absolute" && sight.way === "up" && (baseline.sum ?? 0) === 0
			? ` (about ${Math.ceil(sight.value * treated)} of ${treated} where ${baseline.key} has none)`
			: "";
	const when =
		sight.at === "now" ? "At these exposures" : `Once each side has ${minExposures} exposed`;
	return ` ${when}, it would breach on a ${move} of ${size}${counted}.`;
}

/**
 * One metric's answer judged: a test variant significantly against the
 * metric's goal, with each side past `min_exposures` — draws, of a sampled
 * project the kept (`drawnOf`) — is a breach; one
 * without enough exposures or a statistic is unclear; the rest are clear.
 * Sides with none of the metric at all are clear: nothing moved, though no
 * statistic is drawn from no variance. Exceptions are asked as an absolute
 * difference per exposed one, so a control with no errors is judged; a
 * relative lift divides by it. A clear or unclear verdict says how far it
 * can see (`detectable`): what would have breached at these exposures, so
 * clear is never read as safe beyond that.
 */
export function judgeAnswer(
	ask: Pick<GuardrailAsk, "name" | "kind" | "id" | "goal" | "difference" | "warning" | "shape">,
	answer: unknown,
	minExposures: number,
	/** The sequential test it was asked with: the project's `alpha`. */
	test: { alpha: number; tuning_parameter?: number } = { alpha: 0.05 },
): GuardrailVerdict {
	const named = {
		name: ask.name,
		kind: ask.kind,
		id: ask.id,
		...(ask.difference ? { difference: ask.difference } : {}),
		...(ask.warning ? { warning: ask.warning } : {}),
	};
	// What it cannot see, said with whatever it decides.
	const said = (detail: string) => (ask.warning ? `${detail} ${ask.warning}` : detail);
	const results = (answer as { results?: unknown } | null)?.results as
		| { baseline?: VariantNumbers; variant_results?: VariantNumbers[] }
		| null
		| undefined;
	const baseline = results?.baseline;
	const variants = results?.variant_results ?? [];
	if (!baseline || variants.length === 0) {
		return { ...named, verdict: "insufficient", detail: said("No results yet: nobody exposed.") };
	}
	const exposures: Record<string, number> = {
		[baseline.key]: baseline.number_of_samples ?? 0,
	};
	let breach: GuardrailVerdict | null = null;
	let unclear: string | null = null;
	let judged = 0;
	let nothing = 0;
	for (const variant of variants) {
		exposures[variant.key] = variant.number_of_samples ?? 0;
		const fewest = Math.min(drawnOf(baseline), drawnOf(variant));
		if (fewest < minExposures) {
			unclear ??= `${variant.key} against ${baseline.key}: ${Math.round(fewest)} exposed on the smaller side, of the ${minExposures} needed before it is judged.`;
			continue;
		}
		judged++;
		// None of it on either side: nothing moved.
		if (baseline.sum === 0 && variant.sum === 0) {
			nothing++;
			continue;
		}
		if ((variant.validation_failures ?? []).length > 0 || variant.significant == null) {
			unclear ??= `${variant.key} against ${baseline.key}: no statistic yet (${(variant.validation_failures ?? []).join(", ") || "not enough data"}).`;
			continue;
		}
		if (variant.significant && harmful(variant.delta, ask.goal)) {
			const interval = variant.confidence_interval ?? variant.credible_interval ?? null;
			const verdict: GuardrailVerdict = {
				...named,
				verdict: "breach",
				variant: variant.key,
				delta: variant.delta ?? null,
				p_value: variant.p_value ?? null,
				interval,
				exposures,
				detail: said(
					`${ask.name} ${movedBy(ask, baseline, variant)} for ${variant.key} against ${baseline.key}, significantly${variant.p_value == null ? "" : ` (p = ${variant.p_value.toPrecision(2)})`}, where ${ask.goal === "decrease" ? "less" : "more"} is better.`,
				),
			};
			// The worst lift against the goal, where more than one variant breaches.
			if (
				!breach ||
				Math.abs(verdict.delta ?? 0) > Math.abs((breach.delta as number | null | undefined) ?? 0)
			) {
				breach = verdict;
			}
		}
	}
	if (breach) return breach;
	// How far it sees: what would have breached, so clear is never read as safe beyond it.
	const sight = sightOf(ask, baseline, variants, minExposures, test);
	const seen = sightWords(sight, minExposures, baseline);
	if (unclear) {
		return {
			...named,
			verdict: "insufficient",
			detail: said(`${unclear}${seen}`),
			exposures,
			detectable: sight,
		};
	}
	return {
		...named,
		verdict: "clear",
		detail: said(
			`${
				judged > 0 && nothing === judged
					? `${ask.name}: none on any side.`
					: `${ask.name}: no variant significantly ${ask.goal === "decrease" ? "above" : "below"} ${baseline.key}.`
			}${seen}`,
		),
		exposures,
		detectable: sight,
	};
}

/** An alert as a check reads it. */
export interface AlertState {
	name?: string | null;
	state?: string | null;
	/**
	 * When the firing it is in began: epoch ms or ISO 8601; null for one begun
	 * before its start was kept. Not when it last notified, which moves only as
	 * a destination takes a notification, and again at every breached check.
	 */
	firing_started_at?: number | string | null;
}

const instantOf = (value: number | string | null | undefined): number | null => {
	if (typeof value === "number") return value;
	if (typeof value === "string") {
		const at = Date.parse(value);
		return Number.isFinite(at) ? at : null;
	}
	return null;
};

/** An alert judged: firing, its firing begun since the watch began, is a breach. */
export function judgeAlert(id: string, alert: AlertState | null, since: number): GuardrailVerdict {
	const name = alert?.name ? `the alert ${alert.name}` : `the alert ${id}`;
	const named = { name, kind: "alert" as const, id };
	if (!alert) return { ...named, verdict: "failed", detail: `There is no alert ${id}.` };
	const firing = (alert.state ?? "").toLowerCase() === "firing";
	const fired = instantOf(alert.firing_started_at);
	if (firing && fired !== null && fired >= since) {
		return {
			...named,
			verdict: "breach",
			detail: `${name} began firing at ${new Date(fired).toISOString()}, after the widening began.`,
		};
	}
	return {
		...named,
		verdict: "clear",
		detail: firing ? `${name} was firing before the widening began.` : `${name} is not firing.`,
	};
}

/** A check's verdict: a breach anywhere; else clear where every guardrail is; else unclear. */
export function verdictOf(guardrails: readonly GuardrailVerdict[]): GuardrailCheck["verdict"] {
	if (guardrails.some((one) => one.verdict === "breach")) return "breach";
	if (guardrails.every((one) => one.verdict === "clear")) return "clear";
	return "insufficient";
}

// ---------------------------------------------------------------------------
// Rows: the watches and configs, in the flags object's SQLite or in memory.

export interface GuardrailRows {
	watch(scope: ActivityScope, itemId: string): GuardrailWatch | null;
	putWatch(watch: GuardrailWatch): void;
	/** Watches watching whose next check is due by `now`. */
	dueWatches(now: number): GuardrailWatch[];
	/** When the next check is due, of every watch watching. */
	nextCheck(): number | null;
	config(scope: ActivityScope, itemId: string): GuardrailConfig | null;
	putConfig(scope: ActivityScope, itemId: string, config: GuardrailConfig): void;
}

const GUARDRAIL_TABLES = `
CREATE TABLE IF NOT EXISTS guardrail_configs (
	scope TEXT NOT NULL,
	item_id TEXT NOT NULL,
	doc TEXT NOT NULL,
	PRIMARY KEY (scope, item_id)
);
CREATE TABLE IF NOT EXISTS guardrail_watches (
	scope TEXT NOT NULL,
	item_id TEXT NOT NULL,
	status TEXT NOT NULL,
	next_check_at INTEGER,
	doc TEXT NOT NULL,
	PRIMARY KEY (scope, item_id)
);
CREATE INDEX IF NOT EXISTS guardrail_watches_due ON guardrail_watches (status, next_check_at);
`;

export function sqlGuardrailRows(sql: SqlStorage): GuardrailRows {
	sql.exec(GUARDRAIL_TABLES);
	const docs = <T>(query: string, ...binds: SqlStorageValue[]) =>
		sql
			.exec<{ doc: string }>(query, ...binds)
			.toArray()
			.map((row) => JSON.parse(row.doc) as T);
	return {
		watch: (scope, itemId) =>
			docs<GuardrailWatch>(
				"SELECT doc FROM guardrail_watches WHERE scope = ? AND item_id = ?",
				scope,
				itemId,
			)[0] ?? null,
		putWatch: (watch) => {
			sql.exec(
				`INSERT INTO guardrail_watches (scope, item_id, status, next_check_at, doc)
				 VALUES (?, ?, ?, ?, ?)
				 ON CONFLICT (scope, item_id) DO UPDATE SET status = excluded.status,
				 next_check_at = excluded.next_check_at, doc = excluded.doc`,
				watch.scope,
				watch.item_id,
				watch.status,
				watch.next_check_at,
				JSON.stringify(watch),
			);
		},
		dueWatches: (now) =>
			docs<GuardrailWatch>(
				`SELECT doc FROM guardrail_watches
				 WHERE status = 'watching' AND next_check_at IS NOT NULL AND next_check_at <= ?
				 ORDER BY next_check_at LIMIT 50`,
				now,
			),
		nextCheck: () =>
			sql
				.exec<{ at: number | null }>(
					"SELECT MIN(next_check_at) AS at FROM guardrail_watches WHERE status = 'watching'",
				)
				.toArray()[0]?.at ?? null,
		config: (scope, itemId) => {
			const doc = docs<unknown>(
				"SELECT doc FROM guardrail_configs WHERE scope = ? AND item_id = ?",
				scope,
				itemId,
			)[0];
			return doc === undefined ? null : configOf(doc);
		},
		putConfig: (scope, itemId, config) => {
			sql.exec(
				`INSERT INTO guardrail_configs (scope, item_id, doc) VALUES (?, ?, ?)
				 ON CONFLICT (scope, item_id) DO UPDATE SET doc = excluded.doc`,
				scope,
				itemId,
				JSON.stringify(config),
			);
		},
	};
}

export class MemoryGuardrailRows implements GuardrailRows {
	private readonly watches = new Map<string, GuardrailWatch>();
	private readonly configs = new Map<string, GuardrailConfig>();

	watch(scope: ActivityScope, itemId: string): GuardrailWatch | null {
		const found = this.watches.get(`${scope}:${itemId}`);
		return found ? structuredClone(found) : null;
	}

	putWatch(watch: GuardrailWatch): void {
		this.watches.set(`${watch.scope}:${watch.item_id}`, structuredClone(watch));
	}

	dueWatches(now: number): GuardrailWatch[] {
		return [...this.watches.values()]
			.filter(
				(watch) =>
					watch.status === "watching" && watch.next_check_at !== null && watch.next_check_at <= now,
			)
			.sort((a, b) => (a.next_check_at as number) - (b.next_check_at as number))
			.map((watch) => structuredClone(watch));
	}

	nextCheck(): number | null {
		const times = [...this.watches.values()]
			.filter((watch) => watch.status === "watching" && watch.next_check_at !== null)
			.map((watch) => watch.next_check_at as number);
		return times.length > 0 ? Math.min(...times) : null;
	}

	config(scope: ActivityScope, itemId: string): GuardrailConfig | null {
		const found = this.configs.get(`${scope}:${itemId}`);
		return found ? structuredClone(found) : null;
	}

	putConfig(scope: ActivityScope, itemId: string, config: GuardrailConfig): void {
		this.configs.set(`${scope}:${itemId}`, structuredClone(config));
	}
}

// ---------------------------------------------------------------------------
// The desk: what each change to the record, each check due and each check's
// result does to a watch. Synchronous, over the rows.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** Whether a check answered: it asked nothing, or some question of it was not failed. */
const answered = (results: readonly GuardrailVerdict[]): boolean =>
	results.length === 0 || results.some((one) => one.verdict !== "failed");

/** When a watch's check last answered; a watch kept before that was told, when it was last checked. */
const answeredAt = (watch: GuardrailWatch): number | null =>
	watch.answered_at === undefined ? (watch.last_check?.at ?? null) : watch.answered_at;

/**
 * Whether a watch's last widening has been checked: a check since then
 * answered. One whose every question failed checked nothing (API.md §5.45).
 */
export function checkedSince(watch: GuardrailWatch): boolean {
	const at = answeredAt(watch);
	return at !== null && at >= watch.last_increase_at;
}

/** What a change is watched as: an experiment's flag changed through it is the experiment's. */
function targetOf(entry: ActivityEntry): { scope: ActivityScope; item_id: string; key: string } {
	if (entry.scope === "FeatureFlag" && entry.experiment_id !== null) {
		return {
			scope: "Experiment",
			item_id: String(entry.experiment_id),
			key: `the experiment ${entry.experiment_id}`,
		};
	}
	return { scope: entry.scope, item_id: entry.item_id, key: entry.item_key };
}

export class GuardrailDesk {
	private readonly rows: GuardrailRows;

	constructor(rows: GuardrailRows) {
		this.rows = rows;
	}

	/**
	 * A change just recorded, as it bears on its object's watch: a widening
	 * the guardrails apply to starts one, or checks it again soon; a person's
	 * change stops one; an agent's narrowing leaves it as it is. `system`'s — the guardrails'
	 * own, and a survey's schedule — neither start one nor stop one.
	 */
	note(entry: ActivityEntry, settings: GuardrailSettings): void {
		if (entry.principal.id === GUARDRAIL_PRINCIPAL.id || entry.scope === "Cohort") return;
		const target = targetOf(entry);
		const watch = this.rows.watch(target.scope, target.item_id);
		const config = this.rows.config(target.scope, target.item_id) ?? NO_CONFIG;
		const live = watch !== null && (watch.status === "watching" || watch.status === "rolling_back");
		const check = settings.check_minutes * MINUTE;
		if (entry.exposure === "increase" && watched(settings, config, entry.limited)) {
			if (live && watch) {
				this.rows.putWatch({
					...watch,
					limited: entry.limited,
					last_increase_at: entry.at,
					last_entry: entry.id,
					next_check_at: entry.at + check,
					updated_at: entry.at,
				});
				return;
			}
			this.rows.putWatch({
				scope: target.scope,
				item_id: target.item_id,
				item_key: watch?.item_key && target.scope === "Experiment" ? watch.item_key : target.key,
				status: "watching",
				limited: entry.limited,
				started_at: entry.at,
				first_entry: entry.id,
				last_increase_at: entry.at,
				last_entry: entry.id,
				next_check_at: entry.at + check,
				checks: 0,
				checked: 0,
				last_check: null,
				answered_at: null,
				rollback: null,
				reason: null,
				updated_at: entry.at,
			});
			return;
		}
		if (!watch) return;
		// A change with full access, whatever it is, makes the object its maker's: nothing is put
		// back over it, and a rollback's hold on limited credentials is theirs to lift.
		if (!entry.limited && (live || watch.status === "rolled_back")) {
			this.rows.putWatch({
				...watch,
				status: "stopped",
				next_check_at: null,
				reason: `${entry.principal.label} changed it (activity ${entry.id}): it is theirs now.`,
				updated_at: entry.at,
			});
			return;
		}
		// A limited credential's narrowing leaves the watch as it is: checked still, its hold on
		// the next rung standing, and its first widening where a rollback returns to. Ended by
		// it, a narrowing by a hair would stop the checks and make itself that place.
	}

	/** The checks due, each given its number, and the watch moved on so none starts twice. */
	due(now: number, settings: GuardrailSettings): GuardrailDue[] {
		const due: GuardrailDue[] = [];
		for (const watch of this.rows.dueWatches(now)) {
			// Past its watch with no check answered since the last widening: none could run.
			const over = watch.last_increase_at + settings.watch_hours * HOUR;
			if (now > over + settings.check_minutes * MINUTE && !checkedSince(watch)) {
				this.stop(
					watch,
					`No check was recorded in the ${settings.watch_hours} hours watched since its last widening.`,
					now,
				);
				continue;
			}
			const check = watch.checks + 1;
			this.rows.putWatch({
				...watch,
				checks: check,
				// Should the run never record, the next is started then.
				next_check_at: now + settings.check_minutes * MINUTE,
				updated_at: now,
			});
			due.push({
				// Only a flag's or an experiment's widening is ever watched (`note`).
				scope: watch.scope as GuardedScope,
				item_id: watch.item_id,
				check,
				instance: instanceOf(watch, check),
			});
		}
		return due;
	}

	status(scope: ActivityScope, itemId: string) {
		return {
			config: this.rows.config(scope, itemId) ?? NO_CONFIG,
			watch: this.rows.watch(scope, itemId),
		};
	}

	configure(
		scope: ActivityScope,
		itemId: string,
		change: Partial<GuardrailConfig>,
	): GuardrailConfig {
		const kept = this.rows.config(scope, itemId) ?? NO_CONFIG;
		const config: GuardrailConfig = {
			enabled: change.enabled === undefined ? kept.enabled : change.enabled,
			metrics: change.metrics === undefined ? kept.metrics : change.metrics,
			exceptions: change.exceptions === undefined ? kept.exceptions : change.exceptions,
			alerts: change.alerts === undefined ? kept.alerts : change.alerts,
		};
		this.rows.putConfig(scope, itemId, config);
		return config;
	}

	/** The watch a check is of, while that check is still its own to make. */
	watching(scope: ActivityScope, itemId: string, check: number): GuardrailWatch | null {
		const watch = this.rows.watch(scope, itemId);
		if (!watch || watch.status !== "watching" || check > watch.checks) return null;
		return watch;
	}

	/**
	 * A check's results kept. A check recorded already answers as it did;
	 * one of a watch that ended answers that; a breach answers that the
	 * change is to be put back, the watch marked so first.
	 */
	record(
		scope: ActivityScope,
		itemId: string,
		check: number,
		results: GuardrailVerdict[],
		now: number,
		settings: GuardrailSettings,
	):
		| { kind: "answered"; answer: GuardrailRecorded }
		| { kind: "rollback"; watch: GuardrailWatch; breach: GuardrailVerdict } {
		const watch = this.rows.watch(scope, itemId);
		if (!watch) return { kind: "answered", answer: recordedOf(null, null) };
		// Recorded already: the same answer, whatever was done for it then.
		if (check <= watch.checked && watch.status !== "rolling_back") {
			return { kind: "answered", answer: recordedOf(watch, null) };
		}
		if (watch.status === "rolling_back") {
			const breach = watch.last_check?.guardrails.find((one) => one.verdict === "breach");
			if (breach) return { kind: "rollback", watch, breach };
		}
		if (watch.status !== "watching" || check > watch.checks) {
			return { kind: "answered", answer: recordedOf(watch, null) };
		}
		const made: GuardrailCheck = {
			check,
			at: now,
			verdict: verdictOf(results),
			guardrails: results,
		};
		const breach = results.find((one) => one.verdict === "breach");
		if (breach) {
			const marked: GuardrailWatch = {
				...watch,
				status: "rolling_back",
				checked: check,
				last_check: made,
				next_check_at: null,
				updated_at: now,
			};
			this.rows.putWatch(marked);
			return { kind: "rollback", watch: marked, breach };
		}
		const ends = watch.last_increase_at + settings.watch_hours * HOUR;
		const next = now + settings.check_minutes * MINUTE;
		const over = next > ends;
		// A check whose every question failed checked nothing: the last one that answered stands.
		const seen: GuardrailWatch = {
			...watch,
			answered_at: answered(results) ? now : answeredAt(watch),
		};
		const unchecked = !checkedSince(seen);
		const kept: GuardrailWatch = {
			...seen,
			status: over ? (unchecked ? "stopped" : "cleared") : "watching",
			checked: check,
			last_check: made,
			next_check_at: over ? null : Math.max(next, watch.next_check_at ?? 0),
			reason: over
				? unchecked
					? `No check answered in the ${settings.watch_hours} hours watched since its last widening.`
					: `No guardrail breached in the ${settings.watch_hours} hours watched.`
				: null,
			updated_at: now,
		};
		this.rows.putWatch(kept);
		return { kind: "answered", answer: recordedOf(kept, null) };
	}

	/** The rollback made, or found made: the watch ends, and what to tell. */
	rolledBack(watch: GuardrailWatch, rollback: Omit<GuardrailRollback, "annotation">, now: number) {
		const done: GuardrailWatch = {
			...watch,
			status: "rolled_back",
			rollback: { ...rollback, annotation: null },
			reason: `Rolled back: ${rollback.breach.detail}`,
			next_check_at: null,
			updated_at: now,
		};
		this.rows.putWatch(done);
		return recordedOf(done, rollbackEvents(done));
	}

	/** The rollback's annotation, linked: made once. */
	annotated(scope: ActivityScope, itemId: string, annotation: string): boolean {
		const watch = this.rows.watch(scope, itemId);
		if (!watch?.rollback) return false;
		this.rows.putWatch({ ...watch, rollback: { ...watch.rollback, annotation } });
		return true;
	}

	/** When the next check is due. */
	next(): number | null {
		return this.rows.nextCheck();
	}

	/** A watch ended without a rollback: nothing left to check. */
	stop(watch: GuardrailWatch, reason: string, now: number): void {
		this.rows.putWatch({
			...watch,
			status: "stopped",
			next_check_at: null,
			reason,
			updated_at: now,
		});
	}
}

/** A check's Workflow instance: one per watch and check, whatever starts it again. */
function instanceOf(watch: GuardrailWatch, check: number): string {
	return `guardrail-${watch.scope === "Experiment" ? "e" : "f"}${watch.item_id}-${watch.started_at.toString(36)}-${check}`;
}

function recordedOf(
	watch: GuardrailWatch | null,
	events: GuardrailRecorded["events"] | null,
): GuardrailRecorded {
	const rollback = watch?.rollback ?? null;
	return {
		status: watch?.status ?? "none",
		check: watch?.last_check ?? null,
		rollback,
		events: events ?? [],
		annotation:
			rollback && rollback.annotation === null && rollback.entry !== null && watch
				? {
						content: annotationOf(watch, rollback),
						at: rollback.at,
						entry: rollback.entry,
					}
				: null,
	};
}

const ACTION_WORDS: Record<GuardrailRollback["action"], string> = {
	paused: "paused it",
	turned_off: "turned it off",
	restored: "returned it to where it was before the widening began",
	already_narrowed: "found it narrowed already",
};

function annotationOf(watch: GuardrailWatch, rollback: GuardrailRollback): string {
	// An experiment's name, a person's, quoted: it may hold spaces, and end as a word would.
	const thing =
		watch.scope === "Experiment"
			? `the experiment ${JSON.stringify(watch.item_key)}`
			: `the flag ${watch.item_key}`;
	return `Guardrails rolled back ${thing} and ${ACTION_WORDS[rollback.action]} (activity ${rollback.entry}): ${rollback.breach.detail}`.slice(
		0,
		400,
	);
}

/** The internal event a rollback sends: PostHog-shaped, as its alerts' are. */
function rollbackEvents(watch: GuardrailWatch): GuardrailRecorded["events"] {
	const rollback = watch.rollback;
	if (!rollback) return [];
	const { breach } = rollback;
	return [
		{
			event: GUARDRAIL_ROLLBACK_EVENT,
			properties: {
				scope: watch.scope,
				item_id: watch.item_id,
				item_key: watch.item_key,
				...(watch.scope === "Experiment" ? { experiment_id: Number(watch.item_id) } : {}),
				action: rollback.action,
				activity_id: rollback.entry,
				check: watch.last_check?.check ?? null,
				guardrail: breach.name,
				guardrail_kind: breach.kind,
				guardrail_id: breach.id,
				detail: breach.detail,
				variant: breach.variant ?? null,
				delta: breach.delta ?? null,
				p_value: breach.p_value ?? null,
				watch_started_at: new Date(watch.started_at).toISOString(),
				widened_by_limited: watch.limited,
			},
		},
	];
}

// ---------------------------------------------------------------------------
// Planning and rolling back, over a flag store: the flags object's or the
// memory store's own methods.

/** What a metric's each exposed one is, for its sight: a conversion's 1 or 0, a count, or any amount. */
function shapeOf(metric: Json): Shift["shape"] {
	const type = calculatorMetricType(metric);
	return type === "funnel" ? "proportion" : type === "mean_count" ? "count" : "mean";
}

/**
 * The statistics a guardrail is judged with: frequentist and sequential, always valid;
 * its lift taken as its experiment takes it, so a breach and the verdict's harm agree.
 */
function guardrailStats(experimentStats: Json | null | undefined, alpha: number): Json {
	const { cuped, difference } =
		(experimentStats as { cuped?: Json; difference?: unknown } | null | undefined) ?? {};
	return {
		method: "frequentist",
		sequential: true,
		alpha,
		...(difference === "absolute" ? { difference } : {}),
		...(cuped ? { cuped } : {}),
	};
}

const iso = (at: number) => new Date(at).toISOString();

/** A rule's value as SDKs report it: a string as itself, `false`, and anything else as `true`. */
const reportedOf = (value: unknown): string =>
	typeof value === "string" ? value : value === false ? "false" : "true";

/** A plain flag's arms for its exceptions guardrail, or why it has none. */
export type FlagArms = { served: string[]; unmatched: boolean } | { blind: string };

/**
 * What a plain flag's exceptions guardrail sets against each other (API.md
 * §5.45), a survey's or an early access feature's flag as any other's: those
 * a rule serves, by the value it reports — a rollout's, and a release's that
 * is on — against those the flag does not serve, told by each call's reason,
 * never guessed from its value:
 * - `rollout_miss`, where a rollout gives its misses the default: its own
 *   misses, split by the same hash, and the only ones counted where there
 *   are any;
 * - else no rule matching (`unmatched`), where a call can pass every rule,
 *   none of them taking everyone that reaches it: a rollout that passes its
 *   misses on, a release to some.
 *
 * A flag no rule of which serves anything, or one of whose rules takes
 * everyone while no rollout gives a miss the default, has no one not served
 * to tell: `blind`, with why. Reads a flag about to be made too, its rules as sent.
 */
export function flagArms(flag: { filters?: unknown }): FlagArms {
	const sent = (flag.filters as { rules?: unknown } | null | undefined)?.rules;
	const rules = (Array.isArray(sent) ? sent : []).filter(
		(rule): rule is Record<string, unknown> => rule !== null && typeof rule === "object",
	);
	const serving = rules.filter(
		(rule) =>
			rule.rule_type === "percentage_rollout" ||
			(rule.rule_type === "targeted_release" &&
				rule.value !== false &&
				rule.value !== null &&
				rule.value !== undefined),
	);
	if (serving.length === 0) {
		return {
			blind:
				"no rule of it serves a value, so there is no one served to set against those it does not serve",
		};
	}
	const served = [...new Set(serving.map((rule) => reportedOf(rule.value)))];
	const split = (rule: Record<string, unknown>) =>
		rule.rule_type === "percentage_rollout" || rule.rule_type === "experiment";
	if (rules.some((rule) => split(rule) && rule.on_rollout_miss === "return_default")) {
		return { served, unmatched: false };
	}
	const everyone = (rule: Record<string, unknown>) => {
		const targeted = (rule.targeting as { properties?: unknown } | undefined)?.properties;
		return Array.isArray(targeted) && targeted.length === 0;
	};
	// A rule that decides everyone reaching it leaves no call for no rule to match.
	const closed = rules.some(
		(rule) =>
			everyone(rule) && (rule.rule_type === "targeted_release" || rule.rollout_percentage === 100),
	);
	if (closed) {
		return {
			blind:
				'one of its rules takes everyone that reaches it, and no rollout gives its misses the default (`on_rollout_miss: "return_default"`), so no call reads as not served',
		};
	}
	return { served, unmatched: true };
}

/** What a check says of exceptions it has no arms to ask for. */
export const unwatchedWords = (blind: string): string =>
	`Not watched: ${blind}. Nothing checks its widening for exceptions, and nothing puts it back.`;

/**
 * What a check asks: an experiment's guardrail metrics and its exceptions,
 * each as the experiment's own question with guardrails' statistics; a
 * flag's exceptions, its rollout against its misses; and the alerts named.
 */
export async function planGuardrails(
	store: Pick<FlagStore, "experiments" | "list">,
	watch: GuardrailWatch,
	config: GuardrailConfig,
	settings: GuardrailSettings,
	check: number,
	now: number,
	zone: string,
	/** Whether the project's browsers capture uncaught errors (`autocapture_exceptions_opt_in`). */
	captured = true,
): Promise<GuardrailPlan | null> {
	const asks: GuardrailAsk[] = [];
	const exceptions = config.exceptions ?? settings.exceptions;
	// Exceptions per exposed one, absolute: a control without any is judged, which a relative
	// lift, dividing by it, never is; and a few against a few more is seen at a few hundred
	// people a side, which a relative lift over a small control mean hides. Sequential still.
	const exceptionsStats = {
		method: "frequentist",
		sequential: true,
		alpha: settings.alpha,
		difference: "absolute",
	};
	const exceptionsSaid = {
		difference: "absolute" as const,
		shape: "count" as const,
		...(captured ? {} : { warning: EXCEPTIONS_UNSEEN }),
	};
	let key = watch.item_key;
	let blind: string | undefined;
	if (watch.scope === "Experiment") {
		const read = (await store.experiments({ op: "get", id: Number(watch.item_id) })) as
			| ExperimentRead
			| null
			| undefined;
		const experiment = read?.experiment;
		if (!read || !experiment || experiment.start_date === null || experiment.deleted) return null;
		key = experiment.name;
		const arms = armsOf(experiment, read.flag ?? undefined);
		if (!arms || arms.keys.length < 2) return null;
		const window = { from: experiment.start_date, to: Math.min(now, experiment.end_date ?? now) };
		const stats = guardrailStats(experiment.stats as Json | null | undefined, settings.alpha);
		for (const metric of resolvedMetrics(experiment, read.saved)) {
			const chosen = config.metrics
				? config.metrics.includes(metric.uuid)
				: metric.role === "secondary";
			if (!chosen) continue;
			const { breakdowns: _breakdowns, ...question } = experimentQuestion(
				experiment,
				{ ...metric, breakdowns: null },
				arms,
				window,
				zone,
			);
			asks.push({
				name: metricNameOf(metric),
				kind: "metric",
				id: metric.uuid,
				goal: metric.goal,
				question: { ...question, stats },
				...(stats.difference === "absolute" ? { difference: "absolute" as const } : {}),
				shape: shapeOf(metric.metric),
			});
		}
		if (exceptions) {
			const question = experimentQuestion(
				experiment,
				{
					uuid: "exceptions",
					role: "secondary",
					saved_metric: null,
					name: "Exceptions",
					goal: "decrease",
					metric: EXCEPTIONS_METRIC,
					breakdowns: null,
				},
				arms,
				window,
				zone,
			);
			asks.push({
				name: "Exceptions per exposed one",
				kind: "exceptions",
				id: null,
				goal: "decrease",
				question: { ...question, stats: exceptionsStats },
				...exceptionsSaid,
			});
		}
	} else {
		const flag = (await store.list()).flags.find((one) => String(one.id) === watch.item_id);
		if (!flag) return null;
		key = flag.key;
		const arms = flagArms(flag);
		// No arms to compare: nothing is asked, and the check says it cannot see.
		if (exceptions && "blind" in arms) blind = arms.blind;
		if (exceptions && !("blind" in arms)) {
			asks.push({
				name: "Exceptions per exposed one",
				kind: "exceptions",
				id: null,
				goal: "decrease",
				question: {
					kind: "experiment",
					flag: flag.key,
					variants: [NOT_SERVED, ...arms.served],
					baseline: NOT_SERVED,
					rollout_misses_as: NOT_SERVED,
					...(arms.unmatched ? { rollout_misses_unmatched: true } : {}),
					window: { from: iso(watch.started_at), to: iso(now) },
					timezone: zone,
					multiple_variants: "exclude",
					metric: EXCEPTIONS_METRIC,
					stats: exceptionsStats,
				},
				...exceptionsSaid,
			});
		}
	}
	return {
		scope: watch.scope,
		item_id: watch.item_id,
		item_key: key,
		check,
		since: watch.started_at,
		asks,
		alerts: config.alerts,
		min_exposures: settings.min_exposures,
		alpha: settings.alpha,
		...(blind === undefined ? {} : { blind }),
	};
}

/** Who a rollback is recorded as, and why. */
function rollbackNote(
	watch: GuardrailWatch,
	breach: GuardrailVerdict,
	activity: ActivityNote["activity"],
	experimentId?: number,
): ActivityNote {
	return {
		principal: { ...GUARDRAIL_PRINCIPAL },
		template: "system",
		limited: false,
		via: "api",
		reason: `guardrail: ${breach.detail}`.slice(0, 500),
		links: {},
		...(activity ? { activity } : {}),
		...(experimentId === undefined ? {} : { experimentId }),
	};
}

/** Whether a change is the guardrails' own, not another of `system`'s: a survey's schedule. */
const isGuardrails = (principal: ActivityEntry["principal"]) =>
	principal.id === GUARDRAIL_PRINCIPAL.id && principal.label === GUARDRAIL_PRINCIPAL.label;

/** The survey whose flag a change wrote, by its owner link: null for any other's. */
function surveyOwning(entry: ActivityEntry | null | undefined): string | null {
	const owner = entry?.links.owner;
	return owner?.startsWith("survey/") ? owner.slice("survey/".length) : null;
}

/** The newest entry the record holds of a thing. */
async function newestEntry(
	store: Pick<FlagStore, "activity">,
	scope: ActivityScope,
	itemId: string,
): Promise<ActivityEntry | null> {
	const { entries } = await store.activity({
		op: "list",
		query: { scope, item_id: itemId, limit: 1 },
	});
	return entries[0] ?? null;
}

/**
 * A breach's change put back, where it is still there to put back: an
 * experiment paused; a flag returned to where it was before the watch's
 * first widening, or off where that widening made it or turned it on, or
 * changed its rules — an early access feature's opt-ins, its stage kept for
 * a person to decide; a survey's flag through its survey, which is stopped,
 * as its flags follow it. A write of the guardrails' own found since — a
 * retried check — is taken as the rollback.
 */
export async function rollBack(
	store: Pick<FlagStore, "experiments" | "list" | "update" | "activity" | "surveyLifecycle">,
	watch: GuardrailWatch,
	breach: GuardrailVerdict,
	now: number,
): Promise<Omit<GuardrailRollback, "annotation">> {
	const done = (action: GuardrailRollback["action"], entry: number | null) => ({
		entry,
		action,
		at: now,
		breach,
	});
	// A retried check whose first try put it back already.
	const scopeOf = watch.scope;
	const newest = await newestEntry(store, scopeOf, watch.item_id);
	if (newest && isGuardrails(newest.principal) && newest.at >= watch.started_at) {
		const action =
			newest.activity === "paused"
				? "paused"
				: newest.activity === "disabled"
					? "turned_off"
					: "restored";
		return done(action, newest.id);
	}
	if (watch.scope === "Experiment") {
		const id = Number(watch.item_id);
		const read = (await store.experiments({ op: "get", id })) as ExperimentRead | null;
		if (!read) return done("already_narrowed", null);
		const rule = ruleOf(read.experiment, read.flag ?? undefined);
		if (experimentStatus(read.experiment, rule) !== "running")
			return done("already_narrowed", null);
		const written = await store.experiments({
			op: "lifecycle",
			id,
			change: { action: "pause" },
			now,
			note: rollbackNote(watch, breach, undefined),
		});
		if (!written || "refused" in written) return done("already_narrowed", null);
		return done("paused", (await newestEntry(store, "Experiment", watch.item_id))?.id ?? null);
	}
	const flag = (await store.list()).flags.find((one) => String(one.id) === watch.item_id);
	if (!flag || !flag.active) return done("already_narrowed", null);
	const first = await store.activity({ op: "get", id: watch.first_entry });
	// A survey's flags follow the survey: it is stopped, and they go off with it.
	const survey = surveyOwning(first);
	if (survey !== null) {
		const stopped = await store.surveyLifecycle(survey, "stop", now, {
			note: rollbackNote(watch, breach, undefined),
		});
		if (!stopped || "refused" in stopped) return done("already_narrowed", null);
		const entry = await newestEntry(store, "FeatureFlag", watch.item_id);
		return done("turned_off", entry && isGuardrails(entry.principal) ? entry.id : null);
	}
	const before = first?.before as Partial<StoredFlag> | null | undefined;
	const restored = before && first?.activity !== "created" ? restoredRollouts(flag, before) : null;
	// Back to each rule's rollout before the watch began, as its narrow writes changed them;
	// where it was off, or made in the widening, or its rules are not those it had, off.
	const off = before?.active === false || restored === null;
	// Narrowed since to where it was, or under it: nothing is left to put back.
	if (!off && canonical(restored) === canonical(flag.filters))
		return done("already_narrowed", null);
	const fields = off ? { active: false } : { filters: restored, active: true };
	const written = await store.update(flag.key, fields, now, {
		note: rollbackNote(watch, breach, off ? "disabled" : "rolled_out"),
	});
	if (!written || "refused" in written) return done("already_narrowed", null);
	return done(
		off ? "turned_off" : "restored",
		(await newestEntry(store, "FeatureFlag", watch.item_id))?.id ?? null,
	);
}

/**
 * A flag's filters with each rule's rollout as it was before: the rules it
 * has now, by id, each at the share the same rule had then. Null where its
 * rules are not those it had but for their shares — a rule not there then,
 * as an early access feature's opt-ins are, or one changed since: its rules
 * were replaced.
 */
function restoredRollouts(
	flag: StoredFlag,
	before: Partial<StoredFlag>,
): StoredFlag["filters"] | null {
	const bare = (rule: object) => {
		const { rollout_percentage: _share, ...rest } = rule as Record<string, unknown>;
		return canonical(rest);
	};
	const then = new Map<string, Record<string, unknown>>();
	for (const rule of before.filters?.rules ?? []) {
		if (typeof rule.id === "string") then.set(rule.id, rule as unknown as Record<string, unknown>);
	}
	const rules = [];
	for (const rule of flag.filters.rules) {
		const was = typeof rule.id === "string" ? then.get(rule.id) : undefined;
		if (!was || bare(was) !== bare(rule)) return null;
		const share = was.rollout_percentage;
		rules.push(
			"rollout_percentage" in rule && typeof share === "number"
				? // Never above where it stands: narrowed further since, it stays there.
					{ ...rule, rollout_percentage: Math.min(share, rule.rollout_percentage) }
				: rule,
		);
	}
	return { ...flag.filters, rules } as StoredFlag["filters"];
}

/**
 * A guardrails call answered over a store and its rows: what the flags
 * object's `guardrails` and the memory store's run.
 */
export async function guardrailCall<C extends GuardrailCall>(
	store: Pick<FlagStore, "experiments" | "list" | "update" | "activity" | "surveyLifecycle">,
	rows: GuardrailRows,
	settings: GuardrailSettings,
	zone: string,
	call: C,
	/** Whether the project's browsers capture uncaught errors (`exceptionAutocaptureOf`). */
	captured = true,
): Promise<GuardrailAnswer<C>> {
	const desk = new GuardrailDesk(rows);
	switch (call.op) {
		case "status": {
			const { config, watch } = desk.status(call.scope, call.item_id);
			return { config, watch, settings, exceptions_captured: captured } as GuardrailAnswer<C>;
		}
		case "configure":
			return desk.configure(call.scope, call.item_id, call.config) as GuardrailAnswer<C>;
		case "due":
			return desk.due(call.now, settings) as GuardrailAnswer<C>;
		case "annotated":
			return desk.annotated(call.scope, call.item_id, call.annotation) as GuardrailAnswer<C>;
		case "plan": {
			const watch = desk.watching(call.scope, call.item_id, call.check);
			if (!watch) return null as GuardrailAnswer<C>;
			const config = rows.config(call.scope, call.item_id) ?? NO_CONFIG;
			const plan = await planGuardrails(
				store,
				watch,
				config,
				settings,
				call.check,
				call.now,
				zone,
				captured,
			);
			// Deleted, ended or never launched since: nothing is left to watch.
			if (!plan)
				desk.stop(watch, "It is gone, or no longer runs: nothing is left to check.", call.now);
			return plan as GuardrailAnswer<C>;
		}
		case "record": {
			const decided = desk.record(
				call.scope,
				call.item_id,
				call.check,
				call.results,
				call.now,
				settings,
			);
			if (decided.kind === "answered") return decided.answer as GuardrailAnswer<C>;
			const rollback = await rollBack(store, decided.watch, decided.breach, call.now);
			// The watch read again: the rollback's own entry may have noted it.
			const watch = rows.watch(call.scope, call.item_id) ?? decided.watch;
			return desk.rolledBack(
				{ ...watch, status: "rolling_back", last_check: decided.watch.last_check },
				rollback,
				call.now,
			) as GuardrailAnswer<C>;
		}
	}
	throw new Error("unknown guardrails call");
}
