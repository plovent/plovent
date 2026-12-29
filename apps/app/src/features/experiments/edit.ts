/**
 * An experiment changed after it's made (API.md §5.39, `PATCH
 * /v0/experiments/{id}`): its name, description, metrics and secondary
 * metrics, the shared metrics it links, how long it may run, its smallest
 * change worth seeing, what visitors without consent get and how its
 * results are worked out (`stats`, `baseline`), at any stage; its split,
 * the share of traffic it enrolls and its holdout only while it's a draft,
 * as the API refuses a running one's (widened by the ladder instead). A
 * metric the form can't say all of — an action, filters, breakdowns — is
 * kept as it is, never written back as less than it was; and only what
 * changed is sent, with the version the page read, so a change since is a
 * conflict, not a lost edit.
 */

import type { Experiment, ExperimentEdit, MetricInput } from "../../lib/api.ts";
import {
	linksOf,
	type MeanMath,
	type MetricDraft,
	metricOf,
	newMetric,
	PERCENT,
	type Problems,
	type SharedLink,
	type VariantShare,
	variantsOf,
} from "./draft.ts";

type Json = Record<string, unknown>;

/** A metric as the form holds it: one it can say, changed in place, or one it keeps as it is. */
export type MetricSlot =
	| { uuid: string | undefined; draft: MetricDraft; start: MetricDraft | null; kept?: undefined }
	| { uuid: string; kept: Json; name: string; draft?: undefined };

export interface ExperimentEditDraft {
	name: string;
	description: string;
	primary: MetricSlot[];
	secondary: MetricSlot[];
	/** Its variants and shares: null where they aren't the form's to change, once it's launched. */
	variants: VariantShare[] | null;
	/** The share of its rule's people it enrolls: null once launched, or on another service's flag. */
	rollout: string | null;
	effect: string;
	maxDays: string;
	cookieless: "control" | "visits";
	/** The shared metrics it links, at any stage. */
	links: SharedLink[];
	/** The holdout its rule names, by id, empty for none: null once launched, or on another service's flag. */
	holdout: string | null;
	stats: StatsDraft;
}

/**
 * How its results are worked out (`stats`, `baseline`): Bayesian with its
 * credible interval's level, or frequentist with its significance level and
 * sequential test or not; the lift relative or absolute; CUPED over the days
 * before each one's first exposure; and the variant the others are against,
 * empty for the API's own (`control`, else the first).
 */
export interface StatsDraft {
	method: "bayesian" | "frequentist";
	/** The credible interval's level, a percentage: Bayesian. */
	ciLevel: string;
	/** The significance level, 0 to 1: frequentist. */
	alpha: string;
	difference: "relative" | "absolute";
	/** The sequential test: frequentist. */
	sequential: boolean;
	cuped: boolean;
	cupedDays: string;
	baseline: string;
}

const MATHS: ReadonlySet<string> = new Set<MeanMath>([
	"total",
	"unique_session",
	"dau",
	"sum",
	"avg",
]);
const NAMING = ["uuid", "fingerprint", "type", "name", "goal", "breakdowns"];

const isObject = (value: unknown): value is Json =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether an object has no keys but these. */
const only = (value: Json, keys: readonly string[]) =>
	Object.keys(value).every((key) => keys.includes(key));

/** A step that is an event by its name alone; null for anything else. */
const eventOf = (step: unknown): string | null =>
	isObject(step) && only(step, ["event"]) && typeof step.event === "string" && step.event !== ""
		? step.event
		: null;

/**
 * A kept metric as the form says it, where it can say all of it: the four
 * kinds the new experiment's form writes, each of events by name, with no
 * filters, actions or breakdowns. Null otherwise: kept as it is.
 */
export function metricDraftOf(metric: unknown): MetricDraft | null {
	if (!isObject(metric)) return null;
	const { name, goal, breakdowns } = metric;
	if (name !== undefined && name !== null && typeof name !== "string") return null;
	if (goal !== undefined && goal !== "increase" && goal !== "decrease") return null;
	if (breakdowns !== undefined && breakdowns !== null) {
		if (!Array.isArray(breakdowns) || breakdowns.length > 0) return null;
	}
	const base: MetricDraft = {
		...newMetric(),
		name: name ?? "",
		goal: goal === "decrease" ? "decrease" : "increase",
	};
	switch (metric.type) {
		case "funnel": {
			if (!only(metric, [...NAMING, "steps"]) || !Array.isArray(metric.steps)) return null;
			const steps = metric.steps.map(eventOf);
			if (steps.length === 0 || steps.includes(null)) return null;
			return { ...base, kind: "funnel", steps: steps as string[] };
		}
		case "mean": {
			const { source } = metric;
			if (!only(metric, [...NAMING, "source"]) || !isObject(source)) return null;
			if (!only(source, ["event", "math", "math_property"])) return null;
			const math = (source.math ?? "total") as MeanMath;
			if (typeof source.event !== "string" || !source.event || !MATHS.has(math)) return null;
			const adds = math === "sum" || math === "avg";
			if (adds !== (typeof source.math_property === "string")) return null;
			return {
				...base,
				kind: "mean",
				event: source.event,
				math,
				property: adds ? String(source.math_property) : "",
			};
		}
		case "ratio": {
			if (!only(metric, [...NAMING, "numerator", "denominator"])) return null;
			const event = eventOf(metric.numerator);
			const denominator = eventOf(metric.denominator);
			if (!event || !denominator) return null;
			return { ...base, kind: "ratio", event, denominator };
		}
		case "retention": {
			const window = metric.retention_window;
			if (!only(metric, [...NAMING, "start", "completion", "retention_window"])) return null;
			const start = metric.start === "exposure" ? null : eventOf(metric.start);
			if (metric.start !== "exposure" && start === null) return null;
			const completion = eventOf(metric.completion);
			if (!completion || !isObject(window) || !only(window, ["start", "end", "unit"])) return null;
			if (window.start !== 0 || window.unit !== "day" || !Number.isInteger(window.end)) return null;
			return {
				...base,
				kind: "retention",
				event: start,
				completion,
				windowDays: String(window.end),
			};
		}
		default:
			return null;
	}
}

/** What a kept metric is called. */
const nameOfKept = (metric: Json) =>
	typeof metric.name === "string" && metric.name
		? metric.name
		: typeof metric.type === "string"
			? `A ${metric.type} metric`
			: "A metric";

/** A kept metric, as the form holds it. */
export function slotOf(metric: unknown): MetricSlot {
	const kept = isObject(metric) ? metric : {};
	const uuid = typeof kept.uuid === "string" ? kept.uuid : "";
	const draft = metricDraftOf(kept);
	return draft
		? { uuid, draft, start: draft }
		: { uuid, kept: withoutFingerprint(kept), name: nameOfKept(kept) };
}

/** A new metric, as the form adds one. */
export const newSlot = (kind: MetricDraft["kind"]): MetricSlot => ({
	uuid: undefined,
	draft: newMetric(kind),
	start: null,
});

const withoutFingerprint = ({ fingerprint: _fingerprint, ...metric }: Json) => metric;

/** Whether its split is the form's to change: a draft's, on a flag that still has one. */
const splitEditable = (experiment: Experiment) =>
	experiment.status === "draft" && experiment.variants.length > 0;

/** The form, from the experiment as the page read it. */
export function editOf(experiment: Experiment): ExperimentEditDraft {
	const effect = (experiment.running_time_calculation as Json | null)?.minimum_detectable_effect;
	return {
		name: experiment.name,
		description: experiment.description ?? "",
		primary: (experiment.metrics ?? []).map(slotOf),
		secondary: (experiment.metrics_secondary ?? []).map(slotOf),
		variants: splitEditable(experiment)
			? experiment.variants.map((variant) => ({
					key: variant.key,
					share: String(variant.rollout_percentage),
				}))
			: null,
		rollout:
			experiment.status === "draft" && !experiment.external
				? String(experiment.rollout_percentage ?? 100)
				: null,
		effect: String(typeof effect === "number" ? effect : 30),
		maxDays: String(experiment.max_duration_days ?? 28),
		// The answer keeps it, which its schema's type leaves out.
		cookieless: cookielessOf((experiment as { cookieless?: string }).cookieless),
		links: linksIn(experiment),
		holdout:
			experiment.status === "draft" && !experiment.external
				? typeof experiment.holdout_id === "number"
					? String(experiment.holdout_id)
					: ""
				: null,
		stats: statsDraftOf(experiment),
	};
}

/** The shared metrics it links, as the answer has them. */
function linksIn(experiment: Experiment): SharedLink[] {
	return (experiment.saved_metrics ?? []).flatMap((link) => {
		if (typeof link.id !== "number") return [];
		const mode = link.breakdown_attribution;
		const breakdowns = Array.isArray(link.breakdowns) ? link.breakdowns : [];
		return [
			{
				id: link.id,
				type: link.type === "secondary" ? "secondary" : "primary",
				...(breakdowns.length ? { breakdowns } : {}),
				...(typeof link.breakdown_limit === "number"
					? { breakdown_limit: link.breakdown_limit }
					: {}),
				...(mode === "first_touch" || mode === "last_touch" || mode === "step"
					? { breakdown_attribution: mode }
					: {}),
				...(typeof link.breakdown_attribution_step === "number"
					? { breakdown_attribution_step: link.breakdown_attribution_step }
					: {}),
			},
		];
	});
}

/** A share, 0 to 1, as a percentage, without a float's noise. */
const percentOf = (share: number) => String(Math.round(share * 10_000) / 100);

/** Its statistics' settings as the form holds them: the API's defaults where it keeps none. */
export function statsDraftOf(experiment: Experiment): StatsDraft {
	// The answer keeps them, which its schema's type leaves out.
	const kept = experiment as { stats?: Json | null; baseline?: string | null };
	const stats = kept.stats ?? {};
	const cuped = isObject(stats.cuped) ? stats.cuped : null;
	return {
		method: stats.method === "frequentist" ? "frequentist" : "bayesian",
		ciLevel: percentOf(typeof stats.ci_level === "number" ? stats.ci_level : 0.95),
		alpha: String(typeof stats.alpha === "number" ? stats.alpha : 0.05),
		difference: stats.difference === "absolute" ? "absolute" : "relative",
		sequential: stats.sequential === true,
		cuped: cuped?.enabled === true,
		cupedDays: String(typeof cuped?.lookback_days === "number" ? cuped.lookback_days : 14),
		baseline: kept.baseline ?? "",
	};
}

/**
 * The statistics as the experiment writes them, the method's own settings
 * alone, as the API refuses the other's; a sequential test's tuning, which
 * the form doesn't say, kept as it was.
 */
function statsOf(draft: StatsDraft, kept: Json, problems: Problems): Json {
	const stats: Json = { method: draft.method };
	if (draft.method === "bayesian") {
		const level = Number(draft.ciLevel.trim());
		if (!draft.ciLevel.trim() || !Number.isFinite(level) || level <= 0 || level >= 100) {
			problems.ciLevel = "Above 0 and below 100";
		} else stats.ci_level = Math.round(level * 100) / 10_000;
	} else {
		const alpha = Number(draft.alpha.trim());
		if (!draft.alpha.trim() || !Number.isFinite(alpha) || alpha <= 0 || alpha >= 1) {
			problems.alpha = "Above 0 and below 1";
		} else stats.alpha = alpha;
		if (draft.sequential) {
			stats.sequential = true;
			if (typeof kept.sequential_tuning_parameter === "number") {
				stats.sequential_tuning_parameter = kept.sequential_tuning_parameter;
			}
		}
	}
	if (draft.difference === "absolute") stats.difference = "absolute";
	if (draft.cuped) {
		const days = Number(draft.cupedDays.trim());
		if (!Number.isInteger(days) || days < 1 || days > 30) problems.cupedDays = "1 to 30 days";
		else stats.cuped = { enabled: true, lookback_days: days };
	}
	return stats;
}

/** The metrics as the experiment writes them: each one changed read anew, the rest as kept. */
function metricsOf(slots: readonly MetricSlot[], at: string, problems: Problems): Json[] {
	return slots.map((slot, i) => {
		if (slot.kept) return slot.kept;
		const written = metricOf(slot.draft, `${at}.${i}`, problems) as MetricInput & Json;
		return slot.uuid ? { ...written, uuid: slot.uuid } : written;
	});
}

/** The kept metrics as sent back: their fingerprints, the server's, left off. */
const keptMetrics = (metrics: Experiment["metrics"]) =>
	(metrics ?? []).map((metric) => withoutFingerprint(metric as Json));

/**
 * What the change sends, and what's wrong with the form: only the fields
 * that changed, with the version read; `change` null where nothing did.
 * `experiment` is the one the draft was made from (`editOf`), never one read
 * since: against a newer one, what another changed would read as the
 * form's change, and be sent back as it was with the newer version.
 */
export function changeOf(
	edit: ExperimentEditDraft,
	experiment: Experiment,
): { change: ExperimentEdit | null; problems: Problems } {
	const problems: Problems = {};
	const start = editOf(experiment);
	const change: ExperimentEdit = {};
	const name = edit.name.trim();
	if (!name) problems.name = "Name it";
	else if (name !== experiment.name) change.name = name;
	const description = edit.description.trim();
	if (description !== (experiment.description ?? "").trim()) {
		change.description = description || null;
	}
	for (const [field, slots, at, kept] of [
		["metrics", edit.primary, "primary", experiment.metrics],
		["metrics_secondary", edit.secondary, "secondary", experiment.metrics_secondary],
	] as const) {
		const written = sameAsKept(slots, kept, at, problems);
		if (written) change[field] = written as ExperimentEdit["metrics"];
	}
	if (edit.variants && start.variants) {
		const variants = variantsOf(edit.variants, problems);
		const before = experiment.variants.map((one) => [one.key, one.rollout_percentage]);
		const after = variants.map((one) => [one.key, one.rollout_percentage]);
		if (JSON.stringify(before) !== JSON.stringify(after)) change.variants = variants;
	}
	if (edit.rollout !== null && edit.rollout !== start.rollout) {
		if (!PERCENT.test(edit.rollout.trim())) problems.rollout = "0 to 100";
		else change.rollout_percentage = Number(edit.rollout.trim());
	}
	if (edit.effect.trim() !== start.effect) {
		const effect = Number(edit.effect.trim());
		if (!Number.isFinite(effect) || effect <= 0 || effect > 10_000) {
			problems.effect = "A percentage above 0";
		} else {
			change.running_time_calculation = {
				...(experiment.running_time_calculation as Json | null),
				minimum_detectable_effect: effect,
			};
		}
	}
	if (edit.maxDays.trim() !== start.maxDays) {
		const days = Number(edit.maxDays.trim());
		if (!Number.isInteger(days) || days < 1 || days > 365) problems.maxDays = "1 to 365 days";
		else change.max_duration_days = days;
	}
	if (edit.cookieless !== start.cookieless) change.cookieless = edit.cookieless;
	if (JSON.stringify(edit.links) !== JSON.stringify(start.links)) {
		change.saved_metrics = linksOf(edit.links);
	}
	if (edit.holdout !== null && edit.holdout !== start.holdout) {
		change.holdout_id = edit.holdout ? Number(edit.holdout) : null;
	}
	const { baseline, ...settings } = edit.stats;
	const { baseline: before, ...was } = start.stats;
	if (JSON.stringify(settings) !== JSON.stringify(was)) {
		const kept = (experiment as { stats?: Json | null }).stats ?? {};
		change.stats = statsOf(edit.stats, kept, problems) as ExperimentEdit["stats"];
	}
	if (baseline !== before) change.baseline = baseline || null;
	if (Object.keys(change).length === 0) return { change: null, problems };
	return { change: { ...change, version: experiment.version }, problems };
}

/**
 * The metrics to send, where they differ from those kept: each one the form
 * didn't change sent back as it was kept, so only a change is a change.
 */
function sameAsKept(
	slots: readonly MetricSlot[],
	kept: Experiment["metrics"],
	at: string,
	problems: Problems,
): Json[] | null {
	const before = keptMetrics(kept);
	const byUuid = new Map(before.map((metric) => [metric.uuid, metric]));
	const after = metricsOf(slots, at, problems).map((metric, i) => {
		const slot = slots[i];
		const unchanged =
			slot?.draft && slot.start && JSON.stringify(slot.start) === JSON.stringify(slot.draft);
		return unchanged ? (byUuid.get(slot.uuid) ?? metric) : metric;
	});
	return JSON.stringify(after) === JSON.stringify(before) ? null : after;
}

/**
 * How a saved experiment treats cookieless visitors; one kept before any said
 * is `control`, and one saved with the retired `visit_days` runs as `visits`.
 */
function cookielessOf(saved: string | undefined): "control" | "visits" {
	return saved === "visit_days" || saved === "visits" ? "visits" : "control";
}
