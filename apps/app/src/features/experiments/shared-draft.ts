/**
 * Shared metrics and holdouts as their forms hold them (API.md §5.39), and
 * what each sends: a new one whole; a change, only what changed. A shared
 * metric's metric is one of the question's four, as an experiment's is, read
 * back into the form where it can say all of it and kept as it is where it
 * can't, never written back as less.
 */

import type { Holdout, HoldoutInput, SharedMetric, SharedMetricInput } from "../../lib/api.ts";
import { type MetricDraft, metricOf, newMetric, PERCENT, type Problems } from "./draft.ts";
import { metricDraftOf } from "./edit.ts";

export interface SharedMetricDraft {
	name: string;
	description: string;
	/** Its metric as the form says it: null where it says more than the form can, kept as it is. */
	metric: MetricDraft | null;
	/** Its metric as it was read, to tell a change from none. */
	start: MetricDraft | null;
}

export interface HoldoutDraft {
	name: string;
	description: string;
	share: string;
}

/** A shared metric's form: a new one's, a funnel, or one kept's. */
export function sharedMetricDraftOf(kept?: SharedMetric): SharedMetricDraft {
	if (!kept) return { name: "", description: "", metric: newMetric(), start: null };
	const metric = metricDraftOf(kept.metric);
	return { name: kept.name, description: kept.description ?? "", metric, start: metric };
}

/**
 * What a shared metric's form sends, and what's wrong with it: a new one
 * whole; a change only where something changed, null where nothing did.
 * Its metric's own name is its name, as an experiment's results show it.
 */
export function sharedMetricOf(
	draft: SharedMetricDraft,
	kept?: SharedMetric,
): { sent: Partial<SharedMetricInput> | null; problems: Problems } {
	const problems: Problems = {};
	const name = draft.name.trim();
	if (!name) problems.name = "Name it";
	const description = draft.description.trim();
	const changed =
		draft.metric !== null && JSON.stringify(draft.metric) !== JSON.stringify(draft.start);
	const metric =
		draft.metric && (changed || !kept)
			? metricOf({ ...draft.metric, name: draft.metric.name || name }, "metric", problems)
			: null;
	if (!kept) {
		return {
			sent: {
				name,
				...(description ? { description } : {}),
				...(metric ? { metric } : {}),
			},
			problems,
		};
	}
	const sent: Partial<SharedMetricInput> = {};
	if (name && name !== kept.name) sent.name = name;
	if (description !== (kept.description ?? "").trim()) sent.description = description || null;
	if (metric) sent.metric = metric;
	return { sent: Object.keys(sent).length ? sent : null, problems };
}

/** What kind of metric it is, in a few words. */
export function metricKindOf(metric: Record<string, unknown>): string {
	switch (metric.type) {
		case "funnel":
			return "Conversion";
		case "mean":
			return "Mean";
		case "ratio":
			return "Ratio";
		case "retention":
			return "Retention";
		default:
			return "A metric";
	}
}

/** A holdout's form: a new one's, holding out 10%, or one kept's. */
export function holdoutDraftOf(kept?: Holdout): HoldoutDraft {
	return kept
		? {
				name: kept.name,
				description: kept.description ?? "",
				share: String(kept.exclusion_percentage),
			}
		: { name: "", description: "", share: "10" };
}

/** What a holdout's form sends, as a shared metric's does. */
export function holdoutOf(
	draft: HoldoutDraft,
	kept?: Holdout,
): { sent: Partial<HoldoutInput> | null; problems: Problems } {
	const problems: Problems = {};
	const name = draft.name.trim();
	if (!name) problems.name = "Name it";
	const description = draft.description.trim();
	const share = draft.share.trim();
	if (!PERCENT.test(share)) problems.share = "0 to 100";
	if (!kept) {
		return {
			sent: {
				name,
				...(description ? { description } : {}),
				exclusion_percentage: Number(share),
			},
			problems,
		};
	}
	const sent: Partial<HoldoutInput> = {};
	if (name && name !== kept.name) sent.name = name;
	if (description !== (kept.description ?? "").trim()) sent.description = description || null;
	if (!problems.share && Number(share) !== kept.exclusion_percentage) {
		sent.exclusion_percentage = Number(share);
	}
	return { sent: Object.keys(sent).length ? sent : null, problems };
}
