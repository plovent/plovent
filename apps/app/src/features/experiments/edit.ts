/**
 * An experiment changed after it's made (API.md §5.39, `PATCH
 * /v0/experiments/{id}`): its name, description, metrics and secondary
 * metrics, how long it may run, its smallest change worth seeing and what
 * visitors without consent get, at any stage; its split and the share of
 * traffic it enrolls only while it's a draft, as the API refuses a running
 * one's (widened by the ladder instead). A metric the form can't say all of
 * — an action, filters, breakdowns — is kept as it is, never written back
 * as less than it was; and only what changed is sent, with the version the
 * page read, so a change since is a conflict, not a lost edit.
 */

import type { Experiment, ExperimentEdit, MetricInput } from "../../lib/api.ts";
import {
	type MeanMath,
	type MetricDraft,
	metricOf,
	newMetric,
	PERCENT,
	type Problems,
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
	cookieless: "control" | "visit_days";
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
		cookieless:
			(experiment as { cookieless?: string }).cookieless === "visit_days"
				? "visit_days"
				: "control",
	};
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
 * that changed, with the version the page read; `change` null where
 * nothing did.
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
