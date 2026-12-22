/**
 * Saved insights as the app shows them (API.md §5.28): what kind each is,
 * what it is called, and the page it opens back into, with its settings,
 * where that page can say all of its question.
 */

import * as v from "valibot";

import type { SavedInsight } from "../../lib/api.ts";
import { funnelSearchOf } from "../funnels/steps.ts";
import { pathsSearchOf } from "./paths.ts";
import { retentionSearchOf } from "./retention.ts";
import { sqlSearchOf } from "./sql.ts";
import { trendSearchOf } from "./trend.ts";

/** Each kind of insight, as a list names it. */
export const KINDS: Record<string, string> = {
	trend: "Trend",
	funnel: "Funnel",
	retention: "Retention",
	paths: "Paths",
	paths_v1: "Paths",
	stickiness: "Stickiness",
	lifecycle: "Lifecycle",
	web_overview: "Web overview",
	web_stats: "Web stats",
	sql: "SQL",
};

/** How the list is ordered. */
export const SORTS = {
	changed: "Last changed",
	name: "Name",
	dashboards: "On most dashboards",
} as const;
export type Sort = keyof typeof SORTS;

/** The kinds the list is cut to, by the name they're listed under. */
export const LISTED_KINDS = [...new Set(Object.values(KINDS))];

/** What the list keeps in the URL: its kind and its order. What's typed to search it stays on the page. */
export const InsightsSearch = v.object({
	kind: v.fallback(v.optional(v.picklist(LISTED_KINDS)), undefined),
	sort: v.fallback(v.optional(v.picklist(Object.keys(SORTS) as Sort[])), undefined),
});
export type InsightsSearch = v.InferOutput<typeof InsightsSearch>;

/** The list cut to a kind and put in order. */
export function listed(
	insights: readonly SavedInsight[],
	{ kind, sort = "changed" }: InsightsSearch,
): SavedInsight[] {
	const kept = kind ? insights.filter((one) => kindOf(one) === kind) : insights;
	const byName = (a: SavedInsight, b: SavedInsight) => nameOf(a).localeCompare(nameOf(b));
	return kept.toSorted((a, b) =>
		sort === "name"
			? byName(a, b)
			: sort === "dashboards"
				? b.dashboard_tiles.length - a.dashboard_tiles.length || byName(a, b)
				: Date.parse(b.updated_at) - Date.parse(a.updated_at),
	);
}

export const kindOf = (insight: Pick<SavedInsight, "question">) => {
	const kind = insight.question.kind;
	return typeof kind === "string" ? (KINDS[kind] ?? kind) : "Insight";
};

/** What an insight is called: its name, else what was derived from its question. */
export const nameOf = (insight: Pick<SavedInsight, "name" | "derived_name" | "short_id">) =>
	insight.name || insight.derived_name || `Insight ${insight.short_id}`;

/** The page an insight opens in, and the search that says its question there. */
export type Editor =
	| { to: "/trends"; search: NonNullable<ReturnType<typeof trendSearchOf>> }
	| { to: "/funnels"; search: NonNullable<ReturnType<typeof funnelSearchOf>> }
	| { to: "/retention"; search: NonNullable<ReturnType<typeof retentionSearchOf>> }
	| { to: "/paths"; search: NonNullable<ReturnType<typeof pathsSearchOf>> }
	| { to: "/sql"; search: NonNullable<ReturnType<typeof sqlSearchOf>> };

/**
 * Where an insight is edited, with its id in the search so the page saves
 * back to it; null where no page can say its question, which is then shown
 * as saved.
 */
export function editorOf(
	insight: Pick<SavedInsight, "id" | "question" | "display">,
): Editor | null {
	const { question } = insight;
	const chart = insight.display?.chart;
	switch (question.kind) {
		case "trend": {
			const search = trendSearchOf(question, chart);
			return search && { to: "/trends", search: { ...search, insight: insight.id } };
		}
		case "funnel": {
			const search = funnelSearchOf(question);
			return search && { to: "/funnels", search: { ...search, insight: insight.id } };
		}
		case "retention": {
			const search = retentionSearchOf(question);
			return search && { to: "/retention", search: { ...search, insight: insight.id } };
		}
		case "paths": {
			const search = pathsSearchOf(question);
			return search && { to: "/paths", search: { ...search, insight: insight.id } };
		}
		case "sql": {
			const search = sqlSearchOf(question);
			return search && { to: "/sql", search: { ...search, insight: insight.id } };
		}
		default:
			return null;
	}
}
