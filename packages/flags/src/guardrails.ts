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
	HOLDOUT_ARM,
	MEASUREMENT_ARM,
	type SplitStratum,
	type Shift,
	stratifiedSequentialSampleRatioMismatch,
} from "@plovent/query";
import type { ActivityEntry, ActivityNote, ActivityScope } from "./activity.ts";
import type { ExperimentRead } from "./experimentdesk.ts";
import {
	armsOf,
	canonical,
	experimentQuestion,
	metricNameOf,
	type ResolvedMetric,
	resolvedMetrics,
} from "./experimentquestions.ts";
import {
	baselineKeyOf,
	cutVariantsOf,
	experimentStatus,
	type Json,
	type Lifecycle,
	ruleOf,
	SOAK_DAYS,
	type StoredExperiment,
} from "./experiments.ts";
import { currentRound, type GlobalHoldoutSettings, type HoldoutRound } from "./globalholdout.ts";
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
	/**
	 * Whether an experiment is watched for its whole run, from its launch to
	 * its end, every test variant against its control, whoever launched it
	 * (the owner's decision of 2026-11-14): off, only its widenings, as a flag's.
	 */
	whole_run: boolean;
	/** Whether an experiment's first primary metric guards it, against `primary_margin`. */
	primary: boolean;
	/**
	 * The primary metric's non-inferiority margin, relative: a variant is cut
	 * once it is surely worse than its control by more than this.
	 */
	primary_margin: number;
	/**
	 * Whether the project's pages send web vitals (`$web_vitals`, posthog-js's
	 * `capture_performance`), so a page-speed guardrail can read them. Plovent
	 * captures none itself, and its remote config leaves posthog-js's off.
	 */
	web_vitals: boolean;
	/** Whether a sample ratio mismatch pauses an experiment. */
	srm: boolean;
	/**
	 * What a breach does to an experiment's last test variant, where cutting it
	 * would leave none: `pause` it for a person, or `rollback`, ending it with
	 * its control shipped.
	 */
	ab_action: AbAction;
	/**
	 * The project's global holdout, not a guardrail setting but read beside
	 * them (API.md §5.55): a ship's soak is compared against it while its
	 * round runs. Absent or null where it has none.
	 */
	holdout?: GlobalHoldoutSettings | null;
}

/** What a breach does where a variant cannot be cut alone: an A/B test's. */
export type AbAction = "pause" | "rollback";

export const GUARDRAIL_DEFAULTS: GuardrailSettings = {
	enabled: true,
	limited: true,
	full_access: true,
	alpha: 0.05,
	min_exposures: 100,
	check_minutes: 15,
	watch_hours: 24,
	exceptions: true,
	whole_run: true,
	primary: true,
	primary_margin: 0.1,
	web_vitals: false,
	srm: true,
	ab_action: "pause",
};

/** A sample ratio mismatch's always-valid p-value under this pauses an experiment. */
export const SRM_THRESHOLD = 0.001;

/** How often a whole run's metrics are asked: hourly, its exceptions every check. */
export const METRICS_EVERY_MS = 60 * 60_000;

const abActionOr = (value: unknown, fallback: AbAction): AbAction =>
	value === "pause" || value === "rollback" ? value : fallback;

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
		whole_run: flagOr(kept.whole_run, d.whole_run),
		primary: flagOr(kept.primary, d.primary),
		primary_margin: numberIn(kept.primary_margin, 0, 0.9, d.primary_margin),
		web_vitals: flagOr(kept.web_vitals, d.web_vitals),
		srm: flagOr(kept.srm, d.srm),
		ab_action: abActionOr(kept.ab_action, d.ab_action),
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
	/** An experiment's first primary metric, against its margin; null: as the project says. */
	primary?: boolean | null;
	/** Its non-inferiority margin, relative; null: the project's. */
	primary_margin?: number | null;
	/** What a breach does to its last test variant; null: as the project says. */
	ab_action?: AbAction | null;
}

export const NO_CONFIG: GuardrailConfig = {
	enabled: null,
	metrics: null,
	exceptions: null,
	alerts: [],
	primary: null,
	primary_margin: null,
	ab_action: null,
};

const strings = (value: unknown): string[] =>
	Array.isArray(value) ? value.filter((one): one is string => typeof one === "string") : [];

export function configOf(stored: unknown): GuardrailConfig {
	const kept =
		stored !== null && typeof stored === "object" && !Array.isArray(stored)
			? (stored as Record<string, unknown>)
			: {};
	const margin = kept.primary_margin;
	return {
		enabled: typeof kept.enabled === "boolean" ? kept.enabled : null,
		metrics: Array.isArray(kept.metrics) ? strings(kept.metrics) : null,
		exceptions: typeof kept.exceptions === "boolean" ? kept.exceptions : null,
		alerts: strings(kept.alerts),
		primary: typeof kept.primary === "boolean" ? kept.primary : null,
		primary_margin:
			typeof margin === "number" && Number.isFinite(margin) && margin >= 0 && margin <= 0.9
				? margin
				: null,
		ab_action: kept.ab_action === "pause" || kept.ab_action === "rollback" ? kept.ab_action : null,
	};
}

/**
 * Whether an experiment is watched for its whole run (API.md §5.45): every
 * launch, whoever made it, from then to its end, unless the project or the
 * experiment turns guardrails off, or the project watches widenings only.
 */
export function wholeRun(settings: GuardrailSettings, config: GuardrailConfig): boolean {
	return settings.enabled && settings.whole_run && config.enabled !== false;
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

/**
 * What a breach does: `rollback` cuts the variant it is of, or, where it is
 * an experiment's last, does as `ab_action` says; `pause` pauses the whole
 * experiment for a person: a sample ratio mismatch's, an alert's.
 */
export type Severity = "rollback" | "pause";

export interface GuardrailVerdict {
	/** The metric's name, `exceptions`, or the alert's. */
	name: string;
	/**
	 * `primary`: an experiment's first primary metric, against its margin;
	 * `page_speed`: its pages' largest contentful paint; `srm`: its split.
	 */
	kind: "metric" | "exceptions" | "alert" | "primary" | "page_speed" | "srm";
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
	/** What its breach does; `rollback` where not said. */
	severity?: Severity;
	/** Every variant that breached, the worst first: each is cut where it can be. */
	arms?: string[];
	/** The one-sided level it was judged at: the project's `alpha`, split across a run's guardrails and variants. */
	alpha?: number;
	/** The primary metric's non-inferiority margin, relative. */
	margin?: number;
	/** A breach a person overrode since, resuming or restoring after it: said, never acted on again. */
	acknowledged?: boolean;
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
	/**
	 * `cut`: an experiment's variants cut, its run watched on; `ended`: its
	 * last test variant's breach rolled back, the experiment ended with its
	 * control shipped (`ab_action: "rollback"`).
	 */
	action: "paused" | "turned_off" | "restored" | "already_narrowed" | "cut" | "ended";
	at: number;
	breach: GuardrailVerdict;
	/** Every breach acted on, `breach` the first. */
	breaches?: GuardrailVerdict[];
	/** The variants cut. */
	variants?: string[];
	/** The annotation made for it on the charts. */
	annotation: string | null;
}

/** A variant a whole run's guardrails cut, as its watch keeps it. */
export interface WatchCut {
	variant: string;
	at: number;
	/** Its entry, `system`'s. */
	entry: number | null;
	/** The breaches it was cut for. */
	breaches: GuardrailVerdict[];
	/** When a person restored it; null while cut. */
	restored_at: number | null;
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
	/** An experiment watched for its whole run, from its launch to its end (`wholeRun`). */
	whole_run?: boolean;
	/** A whole run's: `run`, while it runs; `soak`, once a variant is shipped. */
	phase?: "run" | "soak";
	/** The variants its guardrails cut, restored ones kept. */
	cuts?: WatchCut[];
	/**
	 * Breaches a person overrode, resuming it after a pause or restoring a cut
	 * variant: by guardrail and variant (`breachKeys`), never acted on again.
	 */
	acknowledged?: string[];
	/** When its metrics were last asked: a whole run asks them hourly, its exceptions every check. */
	metrics_at?: number | null;
	/** When a breach marked it `rolling_back`: an entry of the guardrails' own since is the action taken. */
	pending_at?: number | null;
	/**
	 * A ship's soak's breaches (API.md §5.54): when the first was told, and
	 * the guardrails that breached. A flag whose soak breached does not
	 * graduate on its own. Absent where none did.
	 */
	soak_breached?: { at: number; guardrails: string[] };
}

/** What a check asks: a metric's question, and how it is judged. */
export interface GuardrailAsk {
	name: string;
	kind: "metric" | "exceptions" | "primary" | "page_speed";
	id: string | null;
	goal: "increase" | "decrease";
	question: Json;
	/** How its lift is asked: exceptions' absolute; a metric's as its experiment says. */
	difference?: "absolute" | "relative";
	/** What it cannot see, said with every verdict. */
	warning?: string;
	/** What each exposed one's value is, for its sight: 1 or 0, a count, or any amount. */
	shape?: Shift["shape"];
	/** What its breach does; `rollback` where not said. */
	severity?: Severity;
	/** The primary metric's: a variant breaches once surely worse than its control by more than this, relative. */
	margin?: number;
	/** The one-sided level it is judged at; its question asks the two-sided sequential test at twice it. */
	alpha?: number;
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
	/** An experiment's variants its guardrails cut already: judged no more. */
	cut?: string[];
	/**
	 * Its split as launched, to check the exposures against for a sample
	 * ratio mismatch; absent where it is not checked.
	 */
	srm?: Record<string, number>;
	/**
	 * Where its guardrails ever cut a variant: its `experiment_exposures`
	 * question, whose answer's stretches between cuts and restores the split
	 * is checked by, each against its live variants (API.md §5.45), where
	 * the exceptions' totals would find a restored variant short for the
	 * stretch it gained no one. Asked at every check, as the split is.
	 */
	split?: Json;
	/** A whole run's soak after a ship: only its alerts are read, and a breach is told, nothing put back. */
	soak?: boolean;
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
	| { op: "due"; now: number }
	/**
	 * A person restored variants its guardrails cut (`restore_variants`): the
	 * breaches they were cut for are overridden, never acted on again, and the
	 * rest of the run watched on.
	 */
	| { op: "restored"; scope: ActivityScope; item_id: string; variants: string[]; now: number };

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
						: C extends { op: "restored" }
							? GuardrailWatch | null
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
	/**
	 * A variant cut, or compared with a baseline cut: the baseline over the
	 * windows both were live in, what it was compared with (API.md §5.45).
	 */
	matched_baseline?: VariantNumbers;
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
	ask: Pick<
		GuardrailAsk,
		| "name"
		| "kind"
		| "id"
		| "goal"
		| "difference"
		| "warning"
		| "shape"
		| "severity"
		| "margin"
		| "alpha"
	>,
	answer: unknown,
	minExposures: number,
	/** The sequential test it was asked with: the project's `alpha`. */
	test: { alpha: number; tuning_parameter?: number } = { alpha: 0.05 },
	/** Variants judged no more: an experiment's its guardrails cut already. */
	skip: readonly string[] = [],
): GuardrailVerdict {
	const named = {
		name: ask.name,
		kind: ask.kind,
		id: ask.id,
		...(ask.difference ? { difference: ask.difference } : {}),
		...(ask.warning ? { warning: ask.warning } : {}),
		...(ask.severity ? { severity: ask.severity } : {}),
		...(ask.alpha === undefined ? {} : { alpha: ask.alpha }),
		...(ask.margin === undefined ? {} : { margin: ask.margin }),
	};
	// What it cannot see, said with whatever it decides.
	const said = (detail: string) => (ask.warning ? `${detail} ${ask.warning}` : detail);
	const results = (answer as { results?: unknown } | null)?.results as
		| { baseline?: VariantNumbers; variant_results?: VariantNumbers[] }
		| null
		| undefined;
	const baseline = results?.baseline;
	const variants = (results?.variant_results ?? []).filter((one) => !skip.includes(one.key));
	if (!baseline || variants.length === 0) {
		return { ...named, verdict: "insufficient", detail: said("No results yet: nobody exposed.") };
	}
	const exposures: Record<string, number> = {
		[baseline.key]: baseline.number_of_samples ?? 0,
	};
	let breach: GuardrailVerdict | null = null;
	const breached: { key: string; delta: number }[] = [];
	let unclear: string | null = null;
	let judged = 0;
	let nothing = 0;
	for (const variant of variants) {
		exposures[variant.key] = variant.number_of_samples ?? 0;
		// A cut variant is judged against the baseline over the same windows (§5.45).
		const against = variant.matched_baseline ?? baseline;
		const fewest = Math.min(drawnOf(against), drawnOf(variant));
		if (fewest < minExposures) {
			unclear ??= `${variant.key} against ${baseline.key}: ${Math.round(fewest)} exposed on the smaller side, of the ${minExposures} needed before it is judged.`;
			continue;
		}
		judged++;
		// None of it on either side: nothing moved.
		if (against.sum === 0 && variant.sum === 0) {
			nothing++;
			continue;
		}
		if ((variant.validation_failures ?? []).length > 0 || variant.significant == null) {
			unclear ??= `${variant.key} against ${baseline.key}: no statistic yet (${(variant.validation_failures ?? []).join(", ") || "not enough data"}).`;
			continue;
		}
		const interval = variant.confidence_interval ?? variant.credible_interval ?? null;
		// The primary metric's: surely worse than the control by more than its margin, the whole
		// always-valid interval past it; else, as every other guardrail, significantly against its goal.
		const margin = ask.margin;
		const past =
			margin === undefined
				? variant.significant && harmful(variant.delta, ask.goal)
				: interval !== null &&
					(ask.goal === "decrease" ? interval[0] > margin : interval[1] < -margin);
		if (past) {
			breached.push({ key: variant.key, delta: Math.abs(variant.delta ?? 0) });
			const verdict: GuardrailVerdict = {
				...named,
				verdict: "breach",
				variant: variant.key,
				delta: variant.delta ?? null,
				p_value: variant.p_value ?? null,
				interval,
				exposures,
				detail: said(
					margin === undefined
						? `${ask.name} ${movedBy(ask, against, variant)} for ${variant.key} against ${baseline.key}, significantly${variant.p_value == null ? "" : ` (p = ${variant.p_value.toPrecision(2)})`}, where ${ask.goal === "decrease" ? "less" : "more"} is better.`
						: `${ask.name} ${movedBy(ask, against, variant)} for ${variant.key} against ${baseline.key}, past its ${Number((margin * 100).toPrecision(3))}% margin${interval ? ` (${percent(interval[0])} to ${percent(interval[1])})` : ""}, by a sequential test valid at every check: a clear loser, where ${ask.goal === "decrease" ? "less" : "more"} is better.`,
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
	if (breach) {
		// Every variant that breached, the worst first: each is cut where it can be.
		breached.sort((a, b) => b.delta - a.delta);
		return { ...breach, arms: breached.map((one) => one.key) };
	}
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

/**
 * A run's split checked (API.md §5.45): each variant's exposed, as the
 * answer counts them in draws, against its share, by the always-valid
 * multinomial test (`sequentialSampleRatioMismatch`), which may be read at
 * every check. Where a variant was ever cut the answer is the exposures'
 * (`GuardrailPlan.split`), by stretch between cuts and restores, each
 * checked against its live variants' shares and the Bayes factors
 * multiplied (`stratifiedSequentialSampleRatioMismatch`), so a restored
 * variant is not found short for the stretch it gained no one, and the test
 * stays valid at every check. Under `SRM_THRESHOLD` is a breach that pauses
 * the experiment, never one that cuts or rolls back: a broken split says the
 * assignment is wrong, not that a variant is.
 */
export function judgeSplit(
	answer: unknown,
	shares: Readonly<Record<string, number>>,
	minExposures: number,
): GuardrailVerdict {
	const named = {
		name: "Sample ratio",
		kind: "srm" as const,
		id: null,
		severity: "pause" as const,
		alpha: SRM_THRESHOLD,
	};
	const results = (answer as { results?: unknown } | null)?.results as
		| {
				baseline?: VariantNumbers;
				variant_results?: VariantNumbers[];
				split_periods?: Array<{
					variants?: string[];
					draws?: Record<string, number>;
					/** A bandit's stretch's own shares, its version's (§5.59): the split's otherwise. */
					shares?: Record<string, number>;
				}>;
		  }
		| null
		| undefined;
	let strata: SplitStratum[];
	if (Array.isArray(results?.split_periods)) {
		// The exposures', by stretch: each against the shares of the variants live through it, a
		// bandit's version's own where it says them.
		strata = results.split_periods.map((period) => {
			const own = period.shares ?? shares;
			const live = (period.variants ?? []).filter((key) => (own[key] ?? 0) > 0);
			return {
				observed: Object.fromEntries(
					live.map((key) => [key, Math.round(period.draws?.[key] ?? 0)]),
				),
				percentages: Object.fromEntries(live.map((key) => [key, own[key] as number])),
			};
		});
	} else {
		const sides = [results?.baseline, ...(results?.variant_results ?? [])].filter(
			(side): side is VariantNumbers => side !== undefined && (shares[side.key] ?? 0) > 0,
		);
		strata = [
			{
				observed: Object.fromEntries(sides.map((side) => [side.key, Math.round(drawnOf(side))])),
				percentages: shares,
			},
		];
	}
	const exposures: Record<string, number> = {};
	for (const stratum of strata) {
		for (const [key, n] of Object.entries(stratum.observed))
			exposures[key] = (exposures[key] ?? 0) + n;
	}
	const counted = Object.values(exposures).reduce((sum, n) => sum + n, 0);
	const tested = stratifiedSequentialSampleRatioMismatch(strata);
	if (
		!tested ||
		counted < minExposures * Object.keys(shares).filter((key) => (shares[key] ?? 0) > 0).length
	) {
		return {
			...named,
			verdict: "insufficient",
			exposures,
			detail: `The split is checked once each variant has about ${minExposures} exposed: ${counted} so far.`,
		};
	}
	const said = Object.keys(tested.expected)
		.map(
			(key) => `${key} ${exposures[key] ?? 0} (expected ${Math.round(tested.expected[key] ?? 0)})`,
		)
		.join(", ");
	if (tested.p_value < SRM_THRESHOLD) {
		return {
			...named,
			verdict: "breach",
			exposures,
			p_value: tested.p_value,
			detail: `The split is off: ${said}, p = ${tested.p_value.toPrecision(2)} by a sequential test valid at every check. Its assignment or its exposures are broken, so its results cannot be trusted until a person finds why.`,
		};
	}
	return {
		...named,
		verdict: "clear",
		exposures,
		p_value: tested.p_value,
		detail: `The split holds: ${said}.`,
	};
}

/** A check's verdict: a breach anywhere, but one a person overrode; else clear where every guardrail is; else unclear. */
export function verdictOf(guardrails: readonly GuardrailVerdict[]): GuardrailCheck["verdict"] {
	if (guardrails.some((one) => one.verdict === "breach" && !one.acknowledged)) return "breach";
	if (guardrails.every((one) => one.verdict === "clear" || one.acknowledged)) return "clear";
	return "insufficient";
}

/**
 * The keys a breach is acknowledged by, one a variant: its kind, which
 * guardrail, and the variant, so a person's override of one leaves the rest
 * watched. A split's and an alert's are the experiment's whole.
 */
export function breachKeys(verdict: GuardrailVerdict): string[] {
	const guardrail = `${verdict.kind}:${verdict.id ?? verdict.name}`;
	if (verdict.kind === "srm" || verdict.kind === "alert") return [guardrail];
	const arms = verdict.arms ?? (verdict.variant ? [verdict.variant] : []);
	return arms.length > 0 ? arms.map((arm) => `${guardrail}:${arm}`) : [guardrail];
}

/**
 * A breach as a watch reads it: the variants of it a person overrode left
 * out, and marked `acknowledged` where none is left, said and not acted on.
 */
function unacknowledged(
	verdict: GuardrailVerdict,
	acknowledged: ReadonlySet<string>,
): GuardrailVerdict {
	if (verdict.verdict !== "breach" || acknowledged.size === 0) return verdict;
	const guardrail = `${verdict.kind}:${verdict.id ?? verdict.name}`;
	if (verdict.kind === "srm" || verdict.kind === "alert" || !verdict.arms) {
		return breachKeys(verdict).every((key) => acknowledged.has(key))
			? { ...verdict, acknowledged: true }
			: verdict;
	}
	const arms = verdict.arms.filter((arm) => !acknowledged.has(`${guardrail}:${arm}`));
	if (arms.length === 0) return { ...verdict, acknowledged: true };
	return {
		...verdict,
		arms,
		variant: arms.includes(verdict.variant ?? "") ? verdict.variant : arms[0],
	};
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
	 * own, and a survey's schedule — neither start one nor stop one. An
	 * experiment watched for its whole run is watched through every change
	 * until it ends (`noteRun`).
	 */
	note(entry: ActivityEntry, settings: GuardrailSettings): void {
		if (entry.principal.id === GUARDRAIL_PRINCIPAL.id || entry.scope === "Cohort") return;
		const target = targetOf(entry);
		const watch = this.rows.watch(target.scope, target.item_id);
		const config = this.rows.config(target.scope, target.item_id) ?? NO_CONFIG;
		if (
			target.scope === "Experiment" &&
			wholeRun(settings, config) &&
			this.noteRun(entry, target, watch, config, settings)
		) {
			return;
		}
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

	/**
	 * An experiment's change, where it is watched for its whole run (API.md
	 * §5.45): its launch starts the watch, whoever made it; a widening checks it
	 * again soon; a person resuming it after its guardrails paused it
	 * overrides what paused it, the rest watched on; its ship starts its soak;
	 * its end, a reset or its deletion ends the watch. Any other change, a
	 * person's too, leaves it watched: the run is guarded whoever changes it.
	 * False where the change is left to the widening's rules: a watch kept
	 * from before, not of its whole run.
	 */
	private noteRun(
		entry: ActivityEntry,
		target: { scope: ActivityScope; item_id: string; key: string },
		watch: GuardrailWatch | null,
		config: GuardrailConfig,
		settings: GuardrailSettings,
	): boolean {
		const run = watch?.whole_run === true;
		const live = watch !== null && (watch.status === "watching" || watch.status === "rolling_back");
		const check = settings.check_minutes * MINUTE;
		if (entry.activity === "ended" || entry.activity === "reset" || entry.activity === "deleted") {
			if (!run || !watch) return watch === null;
			if (live || watch.status === "rolled_back") {
				const how =
					entry.activity === "ended"
						? "ended"
						: entry.activity === "reset"
							? "was made a draft again"
							: "was deleted";
				this.stop(watch, `It ${how} (activity ${entry.id}): nothing is left to watch.`, entry.at);
			}
			return true;
		}
		if (entry.activity === "shipped") {
			if (!run || !watch) return watch === null;
			const soaking =
				config.alerts.length > 0 || soakBaseline(settings.holdout ?? null, entry.at) !== null;
			// A ship again starts a soak of its own: what breached in the last is of that one.
			const { soak_breached: _before, ...kept } = watch;
			this.rows.putWatch({
				...kept,
				status: soaking ? "watching" : "stopped",
				phase: "soak",
				limited: entry.limited,
				last_increase_at: entry.at,
				last_entry: entry.id,
				next_check_at: soaking ? entry.at + check : null,
				pending_at: null,
				reason: soaking ? null : SOAK_UNWATCHED,
				updated_at: entry.at,
			});
			return true;
		}
		if (entry.exposure === "increase") {
			if (watch && run && live) {
				this.rows.putWatch({
					...watch,
					limited: entry.limited,
					last_increase_at: entry.at,
					last_entry: entry.id,
					next_check_at: Math.min(
						watch.next_check_at ?? Number.POSITIVE_INFINITY,
						entry.at + check,
					),
					updated_at: entry.at,
				});
				return true;
			}
			if (watch && run && watch.status === "rolled_back" && watch.phase !== "soak") {
				// Resumed after its guardrails paused it: a person's call, made by them or approved
				// by them, overrides what paused it. Those breaches are said at every check and
				// never acted on again; every other guardrail and variant is watched on.
				const overridden = entry.limited
					? []
					: (watch.rollback?.breaches ?? (watch.rollback ? [watch.rollback.breach] : [])).flatMap(
							breachKeys,
						);
				this.rows.putWatch({
					...watch,
					status: "watching",
					limited: entry.limited,
					acknowledged: [...new Set([...(watch.acknowledged ?? []), ...overridden])],
					last_increase_at: entry.at,
					last_entry: entry.id,
					next_check_at: entry.at + check,
					pending_at: null,
					reason: null,
					updated_at: entry.at,
				});
				return true;
			}
			this.rows.putWatch(runWatch(target, watch, entry.limited, entry.at, entry.id, check));
			return true;
		}
		return run || watch === null;
	}

	/**
	 * Running experiments with no watch of their whole run, given one from
	 * now: those launched before whole runs were watched, the first check due
	 * at once. A widening's watch still live becomes its whole run's; one its
	 * guardrails put back stays theirs, for a person to decide.
	 */
	adopt(
		running: readonly { id: number; name: string }[],
		now: number,
		settings: GuardrailSettings,
	): void {
		for (const experiment of running) {
			const itemId = String(experiment.id);
			const config = this.rows.config("Experiment", itemId) ?? NO_CONFIG;
			if (!wholeRun(settings, config)) continue;
			const watch = this.rows.watch("Experiment", itemId);
			if (watch?.whole_run) continue;
			if (watch && (watch.status === "watching" || watch.status === "rolling_back")) {
				this.rows.putWatch({ ...watch, whole_run: true, phase: "run", updated_at: now });
				continue;
			}
			if (watch?.status === "rolled_back") continue;
			this.rows.putWatch(
				runWatch(
					{ scope: "Experiment", item_id: itemId, key: experiment.name },
					watch,
					false,
					now,
					0,
					0,
				),
			);
		}
	}

	/** The checks due, each given its number, and the watch moved on so none starts twice. */
	due(now: number, settings: GuardrailSettings): GuardrailDue[] {
		const due: GuardrailDue[] = [];
		for (const watch of this.rows.dueWatches(now)) {
			// Past its watch with no check answered since the last widening: none could run. A
			// whole run has no such end: it is watched until it ends.
			const over = watch.last_increase_at + watchedHours(watch, settings) * HOUR;
			const run = watch.whole_run === true && watch.phase !== "soak";
			if (!run && now > over + settings.check_minutes * MINUTE && !checkedSince(watch)) {
				this.stop(
					watch,
					`No check was recorded in the ${watchedHours(watch, settings)} hours watched since its last ${watch.phase === "soak" ? "ship" : "widening"}.`,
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
			primary: change.primary === undefined ? (kept.primary ?? null) : change.primary,
			primary_margin:
				change.primary_margin === undefined ? (kept.primary_margin ?? null) : change.primary_margin,
			ab_action: change.ab_action === undefined ? (kept.ab_action ?? null) : change.ab_action,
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
	 * change is to be put back, the watch marked so first. A breach a person
	 * overrode is said and not acted on (`acknowledged`); one in a ship's soak
	 * is told, and nothing is put back.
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
		| { kind: "rollback"; watch: GuardrailWatch; breaches: GuardrailVerdict[] } {
		const watch = this.rows.watch(scope, itemId);
		if (!watch) return { kind: "answered", answer: recordedOf(null, null) };
		// Recorded already: the same answer, whatever was done for it then.
		if (check <= watch.checked && watch.status !== "rolling_back") {
			return { kind: "answered", answer: recordedOf(watch, null) };
		}
		if (watch.status === "rolling_back") {
			const breaches = actionable(watch.last_check?.guardrails ?? []);
			if (breaches.length > 0) return { kind: "rollback", watch, breaches };
		}
		if (watch.status !== "watching" || check > watch.checks) {
			return { kind: "answered", answer: recordedOf(watch, null) };
		}
		const overridden = new Set(watch.acknowledged ?? []);
		const read = results.map((one) => unacknowledged(one, overridden));
		const made: GuardrailCheck = {
			check,
			at: now,
			verdict: verdictOf(read),
			guardrails: read,
		};
		// A whole run asks its metrics hourly: when they last answered.
		const metricsAsked = read.some(
			(one) =>
				(one.kind === "metric" || one.kind === "primary" || one.kind === "page_speed") &&
				one.verdict !== "failed",
		);
		const metrics_at = metricsAsked ? now : (watch.metrics_at ?? null);
		const soak = watch.phase === "soak";
		const breaches = actionable(read);
		if (breaches.length > 0 && !soak) {
			const marked: GuardrailWatch = {
				...watch,
				status: "rolling_back",
				checked: check,
				last_check: made,
				next_check_at: null,
				answered_at: now,
				metrics_at,
				pending_at: now,
				updated_at: now,
			};
			this.rows.putWatch(marked);
			return { kind: "rollback", watch: marked, breaches };
		}
		const run = watch.whole_run === true && !soak;
		const hours = watchedHours(watch, settings);
		const ends = watch.last_increase_at + hours * HOUR;
		const next = now + settings.check_minutes * MINUTE;
		const over = !run && next > ends;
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
			metrics_at,
			// A soak's breach is told once: said at each check after, not told again.
			...(soak && breaches.length > 0
				? {
						acknowledged: [...overridden, ...breaches.flatMap(breachKeys)],
						// Kept for its graduation, which a breached soak holds (§5.54).
						soak_breached: {
							at: watch.soak_breached?.at ?? now,
							guardrails: [
								...new Set([
									...(watch.soak_breached?.guardrails ?? []),
									...breaches.map((one) => one.name),
								]),
							],
						},
					}
				: {}),
			next_check_at: over ? null : Math.max(next, watch.next_check_at ?? 0),
			reason: over
				? unchecked
					? `No check answered in the ${hours} hours watched since its last ${soak ? "ship" : "widening"}.`
					: soak && (watch.soak_breached || breaches.length > 0)
						? `Its soak ended, ${hours} hours after its ship; a guardrail breached in it.`
						: `No guardrail breached in the ${hours} hours watched${soak ? " after its ship" : ""}.`
				: null,
			updated_at: now,
		};
		this.rows.putWatch(kept);
		return {
			kind: "answered",
			answer: recordedOf(kept, soak && breaches.length > 0 ? soakEvents(kept, breaches) : null),
		};
	}

	/**
	 * The rollback made, or found made: a cut's run watched on, its variants
	 * kept as cut; anything else ends the watch; and what to tell.
	 */
	rolledBack(
		watch: GuardrailWatch,
		rollback: Omit<GuardrailRollback, "annotation">,
		now: number,
		settings: GuardrailSettings,
	) {
		if (rollback.action === "cut") {
			const variants = rollback.variants ?? [];
			const breaches = rollback.breaches ?? [rollback.breach];
			const done: GuardrailWatch = {
				...watch,
				status: "watching",
				rollback: { ...rollback, annotation: null },
				cuts: [
					...(watch.cuts ?? []),
					...variants.map((variant) => ({
						variant,
						at: rollback.at,
						entry: rollback.entry,
						breaches: breaches.filter((one) =>
							(one.arms ?? (one.variant ? [one.variant] : [])).includes(variant),
						),
						restored_at: null,
					})),
				],
				reason: null,
				pending_at: null,
				next_check_at: now + settings.check_minutes * MINUTE,
				updated_at: now,
			};
			this.rows.putWatch(done);
			return recordedOf(done, rollbackEvents(done));
		}
		const done: GuardrailWatch = {
			...watch,
			status: "rolled_back",
			rollback: { ...rollback, annotation: null },
			reason: `Rolled back: ${rollback.breach.detail}`,
			next_check_at: null,
			pending_at: null,
			updated_at: now,
		};
		this.rows.putWatch(done);
		return recordedOf(done, rollbackEvents(done));
	}

	/**
	 * A person restored variants its guardrails cut: each marked restored, and
	 * the breaches it was cut for overridden, never acted on again. The rest
	 * of the run is watched on.
	 */
	restored(
		scope: ActivityScope,
		itemId: string,
		variants: readonly string[],
		now: number,
	): GuardrailWatch | null {
		const watch = this.rows.watch(scope, itemId);
		if (!watch) return null;
		const overridden: string[] = [];
		const cuts = (watch.cuts ?? []).map((cut) => {
			if (cut.restored_at !== null || !variants.includes(cut.variant)) return cut;
			for (const breach of cut.breaches) {
				overridden.push(...breachKeys({ ...breach, arms: [cut.variant], variant: cut.variant }));
			}
			return { ...cut, restored_at: now };
		});
		const kept: GuardrailWatch = {
			...watch,
			cuts,
			acknowledged: [...new Set([...(watch.acknowledged ?? []), ...overridden])],
			updated_at: now,
		};
		this.rows.putWatch(kept);
		return kept;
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

/** The breaches a check acts on: each not overridden by a person. */
const actionable = (guardrails: readonly GuardrailVerdict[]): GuardrailVerdict[] =>
	guardrails.filter((one) => one.verdict === "breach" && !one.acknowledged);

/** A watch of an experiment's whole run, from a change now: what a launch, or one adopted, starts. */
function runWatch(
	target: { scope: ActivityScope; item_id: string; key: string },
	before: GuardrailWatch | null,
	limited: boolean,
	at: number,
	entry: number,
	check: number,
): GuardrailWatch {
	return {
		scope: target.scope,
		item_id: target.item_id,
		item_key: before?.item_key && target.scope === "Experiment" ? before.item_key : target.key,
		status: "watching",
		limited,
		started_at: at,
		first_entry: entry,
		last_increase_at: at,
		last_entry: entry,
		next_check_at: at + check,
		checks: 0,
		checked: 0,
		last_check: null,
		answered_at: null,
		rollback: null,
		reason: null,
		updated_at: at,
		whole_run: true,
		phase: "run",
		cuts: [],
		acknowledged: [],
		metrics_at: null,
		pending_at: null,
	};
}

/**
 * What a shipped variant's soak is compared against (API.md §5.55): the
 * round of the project's global holdout running at `at`, whose held people
 * are shown the shipped flag's control while the rest are shown its winner.
 * Null: none, so a soak is watched by the alerts named for it alone.
 */
export function soakBaseline(
	holdout: GlobalHoldoutSettings | null,
	at: number,
): HoldoutRound | null {
	return currentRound(holdout, at);
}

/**
 * How long a watch lasts past its last change: a ship's soak `SOAK_DAYS`
 * (§5.54), which its flag's graduation waits on; a widening the project's
 * `watch_hours`.
 */
function watchedHours(watch: GuardrailWatch, settings: GuardrailSettings): number {
	return watch.phase === "soak" ? SOAK_DAYS * 24 : settings.watch_hours;
}

/** Why a ship's soak is not watched: nothing to compare it against, and no alert named. */
export const SOAK_UNWATCHED =
	"Shipped: a ship's soak is watched against the project's global holdout where there is one, else by the alerts named for it, and only told; there is neither here, so nothing watches it.";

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
	cut: "cut a variant, its share shown the control",
	ended: "ended it, its control shipped",
};

function annotationOf(watch: GuardrailWatch, rollback: GuardrailRollback): string {
	// An experiment's name, a person's, quoted: it may hold spaces, and end as a word would.
	const thing =
		watch.scope === "Experiment"
			? `the experiment ${JSON.stringify(watch.item_key)}`
			: `the flag ${watch.item_key}`;
	const action =
		rollback.action === "cut"
			? `cut ${(rollback.variants ?? []).join(", ")}, ${(rollback.variants ?? []).length === 1 ? "its" : "their"} share shown the control`
			: ACTION_WORDS[rollback.action];
	return `Guardrails rolled back ${thing} and ${action} (activity ${rollback.entry}): ${rollback.breach.detail}`.slice(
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
				// Plovent's whole-run guardrails' (§5.45): what its breach does, and the variants it cut.
				severity:
					watch.scope === "Experiment" ? severityOf(breach) : (breach.severity ?? "rollback"),
				variants: rollback.variants ?? (breach.variant ? [breach.variant] : []),
				whole_run: watch.whole_run === true,
			},
		},
	];
}

/**
 * What a ship's soak tells of a breach: the same event as a rollback's, its
 * `action` `alerted`, as nothing is put back without a holdout to read it against.
 */
function soakEvents(
	watch: GuardrailWatch,
	breaches: readonly GuardrailVerdict[],
): GuardrailRecorded["events"] {
	return breaches.map((breach) => ({
		event: GUARDRAIL_ROLLBACK_EVENT,
		properties: {
			scope: watch.scope,
			item_id: watch.item_id,
			item_key: watch.item_key,
			...(watch.scope === "Experiment" ? { experiment_id: Number(watch.item_id) } : {}),
			action: "alerted",
			activity_id: null,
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
			severity: breach.severity ?? "pause",
			variants: [],
			whole_run: true,
			soak: true,
		},
	}));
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
 * Largest contentful paint per page, where a project's pages send web
 * vitals (`$web_vitals`, posthog-js's `capture_performance`): the sum of
 * `$web_vitals_LCP_value` over the events that carry it, per exposed one,
 * over their count — a ratio, so a page view with no vitals neither counts
 * as a fast one nor as none.
 */
export const PAGE_SPEED_METRIC: Json = {
	type: "ratio",
	numerator: {
		event: "$web_vitals",
		math: "sum",
		math_property: "$web_vitals_LCP_value",
		properties: [{ key: "$web_vitals_LCP_value", operator: "is_set", type: "event" }],
	},
	denominator: {
		event: "$web_vitals",
		math: "total",
		properties: [{ key: "$web_vitals_LCP_value", operator: "is_set", type: "event" }],
	},
};

/**
 * What a check asks (API.md §5.45). Of an experiment, every test variant
 * against its control, each question the experiment's own with guardrails'
 * statistics, frequentist and sequential, always valid:
 * - its exceptions per exposed one, every check;
 * - its first primary metric against a non-inferiority margin, where on;
 * - its pages' largest contentful paint, where the project sends web vitals;
 * - the metrics it names, by uuid;
 * those three hourly over a whole run, the exceptions every check; and its
 * split, from the exceptions' exposures. The project's `alpha` is split
 * evenly across them and its test variants, one-sided: each is asked of the
 * two-sided sequential test at twice its share, whose interval is symmetric.
 * A ship's soak asks only its alerts. Of a flag, its exceptions, its rollout
 * against its misses; and of either, the alerts named.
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
	const exceptionsSaid = {
		difference: "absolute" as const,
		shape: "count" as const,
		...(captured ? {} : { warning: EXCEPTIONS_UNSEEN }),
	};
	// Exceptions per exposed one, absolute: a control without any is judged, which a relative
	// lift, dividing by it, never is; and a few against a few more is seen at a few hundred
	// people a side, which a relative lift over a small control mean hides. Sequential still.
	const exceptionsStats = (alpha: number) => ({
		method: "frequentist",
		sequential: true,
		alpha,
		difference: "absolute",
	});
	let key = watch.item_key;
	let blind: string | undefined;
	let cut: string[] | undefined;
	let srm: Record<string, number> | undefined;
	let split: Json | undefined;
	if (watch.scope === "Experiment") {
		const read = (await store.experiments({ op: "get", id: Number(watch.item_id) })) as
			| ExperimentRead
			| null
			| undefined;
		const experiment = read?.experiment;
		if (!read || !experiment || experiment.start_date === null || experiment.deleted) return null;
		key = experiment.name;
		if (watch.phase === "soak") {
			// A ship's soak: against the global holdout where its round holds the ship, and its
			// alerts, firing since the ship; told, kept for its graduation, never put back.
			return {
				scope: watch.scope,
				item_id: watch.item_id,
				item_key: key,
				check,
				since: watch.last_increase_at,
				asks: soakAsks(experiment, read, watch, config, settings, now, zone, exceptionsSaid),
				alerts: config.alerts,
				min_exposures: settings.min_exposures,
				alpha: settings.alpha,
				soak: true,
			};
		}
		// A whole run ends with it: one ended since is nothing left to check.
		if (watch.whole_run && experiment.end_date !== null) return null;
		const arms = armsOf(experiment, read.flag ?? undefined);
		if (!arms || arms.keys.length < 2) return null;
		const control = baselineKeyOf(experiment.baseline, arms.keys);
		const excluded = experiment.excluded_variants ?? [];
		const tests = arms.keys.filter((one) => one !== control && !excluded.includes(one)).length;
		cut = cutVariantsOf(experiment);
		const window = { from: experiment.start_date, to: Math.min(now, experiment.end_date ?? now) };
		const metrics = resolvedMetrics(experiment, read.saved);
		// Its first primary metric, in its display order: what its verdict decides on.
		const order = experiment.primary_metrics_ordered_uuids ?? [];
		const primaries = metrics.filter((metric) => metric.role === "primary");
		const ranked = [...primaries].sort((a, b) => {
			const at = (one: ResolvedMetric) => {
				const i = order.indexOf(one.uuid);
				return i === -1 ? order.length : i;
			};
			return at(a) - at(b);
		});
		const primary = (config.primary ?? settings.primary) ? ranked[0] : undefined;
		const named = config.metrics
			? metrics.filter(
					(metric) => config.metrics?.includes(metric.uuid) && metric.uuid !== primary?.uuid,
				)
			: [];
		const pageSpeed = settings.web_vitals;
		// α split evenly, one-sided, across its guardrails and its test variants: Bonferroni's.
		const guardrails =
			(exceptions ? 1 : 0) + (primary ? 1 : 0) + (pageSpeed ? 1 : 0) + named.length;
		const each = settings.alpha / Math.max(1, guardrails * Math.max(1, tests));
		// The symmetric two-sided sequential test at twice the share: each side carries the share.
		const asked = Math.min(2 * each, 0.5);
		const stats = guardrailStats(experiment.stats as Json | null | undefined, asked);
		// Over a whole run its metrics are asked hourly, its exceptions every check.
		const metricsDue =
			watch.whole_run !== true ||
			watch.metrics_at === null ||
			watch.metrics_at === undefined ||
			now - watch.metrics_at >= METRICS_EVERY_MS - settings.check_minutes * MINUTE;
		const question = (metric: ResolvedMetric) => {
			const { breakdowns: _breakdowns, ...asked } = experimentQuestion(
				experiment,
				{ ...metric, breakdowns: null },
				arms,
				window,
				zone,
			);
			return maturedOnly(asked, metric.metric);
		};
		if (metricsDue) {
			for (const metric of named) {
				asks.push({
					name: metricNameOf(metric),
					kind: "metric",
					id: metric.uuid,
					goal: metric.goal,
					question: { ...question(metric), stats },
					...(stats.difference === "absolute" ? { difference: "absolute" as const } : {}),
					shape: shapeOf(metric.metric),
					severity: "rollback",
					alpha: each,
				});
			}
			if (primary) {
				const margin = config.primary_margin ?? settings.primary_margin;
				const { difference: _difference, ...relative } = stats;
				asks.push({
					name: metricNameOf(primary),
					kind: "primary",
					id: primary.uuid,
					goal: primary.goal,
					// Its margin is relative, whatever lift the experiment reads.
					question: { ...question(primary), stats: relative },
					shape: shapeOf(primary.metric),
					severity: "rollback",
					margin,
					alpha: each,
				});
			}
			if (pageSpeed) {
				asks.push({
					name: "Largest contentful paint",
					kind: "page_speed",
					id: null,
					goal: "decrease",
					question: {
						...question({
							uuid: "page_speed",
							role: "secondary",
							saved_metric: null,
							name: "Largest contentful paint",
							goal: "decrease",
							metric: PAGE_SPEED_METRIC,
							breakdowns: null,
						}),
						stats: { method: "frequentist", sequential: true, alpha: asked },
					},
					shape: "mean",
					severity: "rollback",
					alpha: each,
				});
			}
		}
		if (exceptions) {
			asks.push({
				name: "Exceptions per exposed one",
				kind: "exceptions",
				id: null,
				goal: "decrease",
				question: {
					...question({
						uuid: "exceptions",
						role: "secondary",
						saved_metric: null,
						name: "Exceptions",
						goal: "decrease",
						metric: EXCEPTIONS_METRIC,
						breakdowns: null,
					}),
					stats: exceptionsStats(asked),
				},
				...exceptionsSaid,
				severity: "rollback",
				alpha: each,
			});
		}
		// Its split, as launched, checked against what its exposures give.
		if (settings.srm) {
			srm = Object.fromEntries(
				arms.keys
					.map((one, i) => [one, arms.split[i] ?? 0] as const)
					.filter(([one]) => !excluded.includes(one)),
			);
			// A variant ever cut: its exposures asked by stretch, each checked against its live variants.
			// A bandit's always: each version its people were split by is a stratum of its own (§5.59).
			if ((experiment.cut_variants ?? []).length > 0 || experiment.bandit) {
				const {
					metric: _metric,
					breakdowns: _breakdowns,
					stats: _stats,
					baseline: _baseline,
					only_matured: _matured,
					...scope
				} = experimentQuestion(
					experiment,
					{
						uuid: "split",
						role: "secondary",
						saved_metric: null,
						name: null,
						goal: "increase",
						metric: {},
						breakdowns: null,
					},
					arms,
					window,
					zone,
				) as Record<string, Json>;
				split = { ...scope, kind: "experiment_exposures" };
			}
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
					stats: exceptionsStats(settings.alpha),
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
		...(cut && cut.length > 0 ? { cut } : {}),
		...(srm ? { srm } : {}),
		...(split ? { split } : {}),
	};
}

/**
 * A ship's soak against the global holdout (API.md §5.55): where a round
 * running now started before the ship, so its held people are shown the
 * flag's old control and its measured people the winner, the two cohorts
 * of those who came to the flag since the ship are compared, by its first
 * primary metric against the margin and by exceptions per exposed one, each
 * at its share of α, one-sided. The held cohort is held from every ship of
 * the round, so this reads the round's ships together, this one among them.
 * None without such a round.
 */
/**
 * Whether a metric, as kept, has a maturity window (API.md §5.18): a
 * conversion window from the first exposure, or a retention's window
 * ending after its start.
 */
export function hasMaturityWindow(metric: Json): boolean {
	if (metric.type === "retention") {
		const window = metric.retention_window as Json | undefined;
		return typeof window?.end === "number" && window.end > 0;
	}
	return metric.conversion_window !== undefined && metric.conversion_window !== null;
}

/**
 * A guardrail's question of a windowed metric reads only the exposed whose
 * window has passed (`only_matured`, §5.18), whatever the experiment's
 * results read: one still within it has counted part of its outcome, more
 * of the latest arrivals than of the earliest, so a variant that only
 * hurries or slows its outcomes would read as better or worse, and a
 * rollback acts on it. Its check waits a window longer for its exposed.
 */
function maturedOnly(question: Json, metric: Json): Json {
	return hasMaturityWindow(metric) ? { ...question, only_matured: true } : question;
}

function soakAsks(
	experiment: StoredExperiment,
	read: ExperimentRead,
	watch: GuardrailWatch,
	config: GuardrailConfig,
	settings: GuardrailSettings,
	now: number,
	zone: string,
	said: Pick<GuardrailAsk, "difference" | "shape" | "warning">,
): GuardrailAsk[] {
	const round = soakBaseline(settings.holdout ?? null, now);
	const shipped = experiment.soak?.started_at ?? watch.last_increase_at;
	if (!round || shipped < round.started_at) return [];
	const arms = armsOf(experiment, read.flag ?? undefined);
	if (!arms) return [];
	const order = experiment.primary_metrics_ordered_uuids ?? [];
	const rank = (one: ResolvedMetric) => {
		const i = order.indexOf(one.uuid);
		return i === -1 ? order.length : i;
	};
	const primary =
		(config.primary ?? settings.primary)
			? resolvedMetrics(experiment, read.saved)
					.filter((metric) => metric.role === "primary")
					.sort((a, b) => rank(a) - rank(b))[0]
			: undefined;
	const exceptions = config.exceptions ?? settings.exceptions;
	const count = (primary ? 1 : 0) + (exceptions ? 1 : 0);
	if (count === 0) return [];
	const each = settings.alpha / count;
	const asked = Math.min(2 * each, 0.5);
	const question = (metric: ResolvedMetric): Json => {
		const {
			breakdowns: _breakdowns,
			cut_variants: _cut,
			weights: _weights,
			excluded_variants: _excluded,
			cookieless: _cookieless,
			experiment_id: _id,
			baseline: _baseline,
			...scope
		} = experimentQuestion(
			experiment,
			{ ...metric, breakdowns: null },
			arms,
			{ from: shipped, to: now },
			zone,
		);
		return maturedOnly(
			{
				...scope,
				variants: [HOLDOUT_ARM, MEASUREMENT_ARM],
				baseline: HOLDOUT_ARM,
				global_holdout: { salt: round.salt, size: round.size },
				multiple_variants: "first_seen",
			},
			metric.metric,
		);
	};
	const asks: GuardrailAsk[] = [];
	if (primary) {
		asks.push({
			name: `${metricNameOf(primary)}, against the global holdout`,
			kind: "primary",
			id: primary.uuid,
			goal: primary.goal,
			question: {
				...question(primary),
				stats: { method: "frequentist", sequential: true, alpha: asked },
			},
			shape: shapeOf(primary.metric),
			severity: "rollback",
			margin: config.primary_margin ?? settings.primary_margin,
			alpha: each,
		});
	}
	if (exceptions) {
		asks.push({
			name: "Exceptions per exposed one, against the global holdout",
			kind: "exceptions",
			id: null,
			goal: "decrease",
			question: {
				...question({
					uuid: "exceptions",
					role: "secondary",
					saved_metric: null,
					name: "Exceptions",
					goal: "decrease",
					metric: EXCEPTIONS_METRIC,
					breakdowns: null,
				}),
				stats: { method: "frequentist", sequential: true, alpha: asked, difference: "absolute" },
			},
			...said,
			severity: "rollback",
			alpha: each,
		});
	}
	return asks;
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
 * experiment's breaching variants cut, where each breach is of variants and
 * at least one test variant would stay (API.md §5.45), its run watched on;
 * else, its last test variant's, as its `ab_action` says — paused for a
 * person, or ended with its control shipped; a sample ratio mismatch's or an
 * alert's, paused. A flag returned to where it was before the watch's
 * first widening, or off where that widening made it or turned it on, or
 * changed its rules — an early access feature's opt-ins, its stage kept for
 * a person to decide; a survey's flag through its survey, which is stopped,
 * as its flags follow it. A write of the guardrails' own found since the
 * breach was marked — a retried check — is taken as the rollback.
 */
export async function rollBack(
	store: Pick<FlagStore, "experiments" | "list" | "update" | "activity" | "surveyLifecycle">,
	watch: GuardrailWatch,
	breaches: readonly GuardrailVerdict[],
	now: number,
	how: { ab_action: AbAction } = { ab_action: "pause" },
): Promise<Omit<GuardrailRollback, "annotation">> {
	// The breach said first: a pause's, which acts on the whole, else the worst variant's.
	const breach = (breaches.find((one) => severityOf(one) === "pause") ??
		breaches[0]) as GuardrailVerdict;
	const done = (
		action: GuardrailRollback["action"],
		entry: number | null,
		variants?: string[],
	): Omit<GuardrailRollback, "annotation"> => ({
		entry,
		action,
		at: now,
		breach,
		breaches: [...breaches],
		...(variants && variants.length > 0 ? { variants } : {}),
	});
	// A retried check whose first try put it back already.
	const scopeOf = watch.scope;
	const newest = await newestEntry(store, scopeOf, watch.item_id);
	if (
		newest &&
		isGuardrails(newest.principal) &&
		newest.at >= (watch.pending_at ?? watch.started_at)
	) {
		const action =
			newest.activity === "paused"
				? "paused"
				: newest.activity === "disabled"
					? "turned_off"
					: newest.activity === "variant_cut"
						? "cut"
						: newest.activity === "shipped"
							? "ended"
							: "restored";
		return done(action, newest.id, action === "cut" ? breachedArms(breaches) : undefined);
	}
	if (watch.scope === "Experiment") {
		const id = Number(watch.item_id);
		const read = (await store.experiments({ op: "get", id })) as ExperimentRead | null;
		if (!read) return done("already_narrowed", null);
		const { experiment } = read;
		const flag = read.flag ?? undefined;
		const rule = ruleOf(experiment, flag);
		const lifecycle = async (change: Lifecycle) => {
			const written = await store.experiments({
				op: "lifecycle",
				id,
				change,
				now,
				note: rollbackNote(watch, breach, undefined),
			});
			return written && !("refused" in written)
				? ((await newestEntry(store, "Experiment", watch.item_id))?.id ?? null)
				: undefined;
		};
		// Each variant a breach that cuts is of, where a variant can be cut alone.
		const whole = breaches.some((one) => severityOf(one) === "pause");
		const arms = whole ? [] : breachedArms(breaches);
		const keys = rule?.variants.map((variant) => variant.key) ?? [];
		const control = baselineKeyOf(experiment.baseline, keys);
		const cut = cutVariantsOf(experiment);
		const separable =
			!experiment.external &&
			rule !== undefined &&
			flag?.filters.aggregation_group_type_index === undefined &&
			experiment.end_date === null;
		if (separable && arms.length > 0) {
			const left = keys.filter(
				(key) =>
					key !== control &&
					!cut.includes(key) &&
					!arms.includes(key) &&
					!(experiment.excluded_variants ?? []).includes(key),
			);
			if (left.length > 0) {
				const entry = await lifecycle({
					action: "cut_variants",
					variant_keys: arms.filter((key) => key !== control && !cut.includes(key)),
					reason: breach.detail,
				});
				if (entry !== undefined) return done("cut", entry, arms);
			} else if (how.ab_action === "rollback") {
				// Its last test variant rolled back: ended, its control shipped to whom it enrolls.
				const entry = await lifecycle({
					action: "ship_variant",
					variant_key: control,
					conclusion: "stopped_early",
					conclusion_comment: `Rolled back by its guardrails: ${breach.detail}`.slice(0, 1000),
				});
				if (entry !== undefined) return done("ended", entry);
			}
		}
		if (experimentStatus(experiment, rule) !== "running") return done("already_narrowed", null);
		const entry = await lifecycle({ action: "pause" });
		if (entry === undefined) return done("already_narrowed", null);
		return done("paused", entry);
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
 * What a breach does to an experiment: its own severity, else an alert's and
 * the split's `pause`, as each speaks of the whole run and of no variant, else
 * `rollback`. An alert's verdict carries none, as a flag's watch puts a flag
 * back for it: read here, it pauses the run in the check it fires in, not one
 * later once the variants' breaches are cut.
 */
function severityOf(one: GuardrailVerdict): Severity {
	return one.severity ?? (one.kind === "alert" || one.kind === "srm" ? "pause" : "rollback");
}

/** The variants breaches are of, each once, the worst first. */
function breachedArms(breaches: readonly GuardrailVerdict[]): string[] {
	return [
		...new Set(
			breaches.flatMap((one) =>
				severityOf(one) === "rollback" ? (one.arms ?? (one.variant ? [one.variant] : [])) : [],
			),
		),
	];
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
		case "due": {
			// Running experiments launched before whole runs were watched: watched from now.
			if (settings.enabled && settings.whole_run) {
				const { experiments } = (await store.experiments({ op: "list" })) as {
					experiments: StoredExperiment[];
				};
				desk.adopt(
					experiments.filter(
						(one) =>
							!one.deleted &&
							!one.external &&
							one.start_date !== null &&
							one.end_date === null &&
							one.start_date <= call.now,
					),
					call.now,
					settings,
				);
			}
			return desk.due(call.now, settings) as GuardrailAnswer<C>;
		}
		case "restored":
			return desk.restored(call.scope, call.item_id, call.variants, call.now) as GuardrailAnswer<C>;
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
			const config = rows.config(call.scope, call.item_id) ?? NO_CONFIG;
			const rollback = await rollBack(store, decided.watch, decided.breaches, call.now, {
				ab_action: config.ab_action ?? settings.ab_action,
			});
			// The watch read again: the rollback's own entry may have noted it.
			const watch = rows.watch(call.scope, call.item_id) ?? decided.watch;
			return desk.rolledBack(
				{
					...watch,
					status: "rolling_back",
					last_check: decided.watch.last_check,
					pending_at: decided.watch.pending_at ?? null,
				},
				rollback,
				call.now,
				settings,
			) as GuardrailAnswer<C>;
		}
	}
	throw new Error("unknown guardrails call");
}
