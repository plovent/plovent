/**
 * Heatmaps (API.md §5.17): PostHog's heatmaps API, `GET /api/heatmap/` and
 * its `events/` (`products/web_analytics/backend/api/heatmaps_api.py` at
 * `6e7cc9f`), as three questions: `heatmap`, a kind of point's places;
 * `scroll_depth`, how far page views scrolled; and `heatmap_events`, the
 * points at given places. `@plovent/query`'s `heatmaps.ts` builds their SQL.
 */

import {
	anchorUrlPattern,
	type FilterNode,
	filterProperties,
	type HeatmapEventsQuery,
	heatmapEventsCountQuery,
	heatmapEventsQuery,
	heatmapFoldQuery,
	type HeatmapScope,
	type PageHeatmapQuery,
	pageHeatmapQuery,
	patternOf,
	pythonRound,
	readHeatmapFold,
	readPageHeatmap,
	readScrollDepth,
	scrollDepthQuery,
	type TimeWindow,
} from "@plovent/query";
import { invalid } from "./errors.ts";
import { readable, readFilters } from "./filters.ts";
import { type Answering, answerAll, outcomeMeta, settingOf, type Setting } from "./question.ts";
import type { HeatmapEventsQuestion, HeatmapQuestion, ScrollDepthQuestion } from "./schema.ts";
import { type Clock, endOf, instantOf, iso, startOf } from "./time.ts";

type Scoped = HeatmapQuestion | ScrollDepthQuestion | HeatmapEventsQuestion;

/**
 * The days a heatmap reads, as PostHog reads `date_from` and `date_to`:
 * each's date in the project's zone, the last included. An end, such as
 * `dEnd`, is its day's: the instant before it.
 */
function daysOf(question: Scoped, clock: Clock): { from: Date; through: Date } {
	const dayOf = (value: string | number, attr: string): number => {
		if (value === "all") {
			throw invalid("invalid_value", "a heatmap's window is days: `all` is no day", attr);
		}
		const at = instantOf(value, "from", clock, attr);
		return typeof value === "string" && value.endsWith("End") ? at - 1 : at;
	};
	const from = startOf(dayOf(question.window?.from ?? "-7d", "window.from"), "d", clock);
	const to = question.window?.to;
	const last = to === undefined ? clock.now : dayOf(to, "window.to");
	return { from: new Date(from), through: new Date(endOf(last, "d", clock)) };
}

/** The scope a question reads, checked: its predicates, as PostHog's serializer reads them. */
function scopeOf(question: Scoped, setting: Setting, type: string): HeatmapScope {
	const { from, through } = daysOf(question, setting.clock);
	if (question.url_exact !== undefined && question.url_pattern !== undefined) {
		throw invalid(
			"invalid_value",
			"a heatmap reads one page or a pattern of them: `url_exact` or `url_pattern`, not both",
			"url_pattern",
		);
	}
	let url: HeatmapScope["url"];
	if (question.url_exact !== undefined) url = { exact: question.url_exact };
	if (question.url_pattern !== undefined) {
		const pattern = anchorUrlPattern(question.url_pattern);
		readable(() => patternOf(pattern, "url_pattern"));
		url = { pattern };
	}
	// PostHog's `round(pixels / 16)`, in ClickHouse: halves to even.
	const scaled = (pixels: number) => pythonRound(pixels / 16);
	const viewport = {
		...(question.viewport_width_min === undefined
			? {}
			: { min: scaled(question.viewport_width_min) }),
		...(question.viewport_width_max === undefined
			? {}
			: { max: scaled(question.viewport_width_max) }),
	};
	const events = (question.events ?? []).map((given, i) => {
		const at = `events[${i}].filters`;
		const filters = readFilters(given.filters, at, setting.clock, setting.context);
		// PostHog's: an event's own properties, and what was clicked.
		for (const property of filterProperties(filters)) {
			if (property.type !== "event" && property.type !== "element") {
				throw invalid(
					"invalid_value",
					"a heatmap's event filter takes event and element properties, as PostHog's does",
					at,
				);
			}
		}
		return { event: given.event, ...(filters ? { filters } : {}) };
	});
	return {
		from,
		through,
		type,
		...(url ? { url } : {}),
		...(Object.keys(viewport).length ? { viewport } : {}),
		aggregation: question.aggregation ?? "total_count",
		...(setting.filters ? { tests: setting.filters } : {}),
		...(events.length ? { events } : {}),
		...(question.exposure ? { exposure: question.exposure } : {}),
	};
}

/** The setting a heatmap is read in: the project's zone, and its test account filters where asked. */
function heatmapSetting(question: Scoped, answering: Answering): Setting {
	return settingOf(question, answering);
}

const windowOfScope = (scope: HeatmapScope): TimeWindow => ({
	from: scope.from,
	to: scope.through,
});

/** `heatmap`: a kind of point's places, hottest first, and the fold. */
export async function askPageHeatmap(question: HeatmapQuestion, answering: Answering) {
	const setting = heatmapSetting(question, answering);
	const scope = scopeOf(question, setting, question.type ?? "click");
	if (scope.type === "scrolldepth") {
		throw invalid("invalid_value", "scroll depth is a question of its own: `scroll_depth`", "type");
	}
	const query: PageHeatmapQuery = {
		...scope,
		hide_zero: question.hide_zero_coordinates ?? true,
		limit: question.limit ?? 500,
		offset: question.offset ?? 0,
	};
	const window = windowOfScope(scope);
	const [points, fold] = await answerAll(
		[
			{ build: (given) => pageHeatmapQuery(query, given), window },
			{ build: (given) => heatmapFoldQuery(query, given), window },
		],
		question,
		setting,
		answering,
	);
	if (!points || !fold) throw new Error("a heatmap's two plans answered fewer");
	const meta = outcomeMeta(points, setting.zone);
	if (points.dry || fold.dry) return { kind: "heatmap", results: null, meta };
	const read = readPageHeatmap(query, points.answered.result.rows);
	return {
		kind: "heatmap",
		results: {
			rows: read.results,
			fold: readHeatmapFold(fold.answered.result.rows),
			has_more: read.has_more,
		},
		meta,
	};
}

/** `scroll_depth`: how far down page views went, in 100-pixel buckets. */
export async function askScrollDepth(question: ScrollDepthQuestion, answering: Answering) {
	const setting = heatmapSetting(question, answering);
	const scope = scopeOf(question, setting, "scrolldepth");
	const [outcome] = await answerAll(
		[{ build: (given) => scrollDepthQuery(scope, given), window: windowOfScope(scope) }],
		question,
		setting,
		answering,
	);
	if (!outcome) throw new Error("a scroll depth's plan answered nothing");
	const meta = outcomeMeta(outcome, setting.zone);
	if (outcome.dry) return { kind: "scroll_depth", results: null, meta };
	return {
		kind: "scroll_depth",
		results: { rows: readScrollDepth(outcome.answered.result.rows) },
		meta,
	};
}

/** `heatmap_events`: the points at the places asked, newest first, and how many. */
export async function askHeatmapEvents(question: HeatmapEventsQuestion, answering: Answering) {
	const setting = heatmapSetting(question, answering);
	const scope = scopeOf(question, setting, question.type ?? "click");
	const query: HeatmapEventsQuery = {
		...scope,
		// PostHog's: each place as a heatmap answers it, rounded as it rounds.
		points: question.points.map((point) => ({
			x: pythonRound(pythonRound(point.x, 2) * 100),
			y: Math.trunc(point.y),
			fixed: point.target_fixed ?? false,
		})),
		limit: question.limit ?? 50,
		offset: question.offset ?? 0,
	};
	const window = windowOfScope(scope);
	const [page, count] = await answerAll(
		[
			{ build: (given) => heatmapEventsQuery(query, given), window },
			{ build: (given) => heatmapEventsCountQuery(query, given), window },
		],
		question,
		setting,
		answering,
	);
	if (!page || !count) throw new Error("a heatmap's events' two plans answered fewer");
	const meta = outcomeMeta(page, setting.zone);
	if (page.dry || count.dry) return { kind: "heatmap_events", results: null, meta };
	// How many the points stand for, weighted as a heatmap counts them (API.md
	// §3.10); and how many were kept, the rows the pages are of.
	const counted = count.answered.result.rows[0];
	const total = Number(counted?.total ?? 0);
	const kept = Number(counted?.kept ?? 0);
	return {
		kind: "heatmap_events",
		results: {
			rows: page.answered.result.rows.map((row) => ({
				session_id:
					row.session_id === "" || row.session_id === null ? null : String(row.session_id),
				distinct_id: String(row.distinct_id),
				timestamp: iso(Date.parse(`${String(row.timestamp).replace(" ", "T")}Z`), setting.zone),
				pointer_relative_x: row.pointer_relative_x === null ? null : Number(row.pointer_relative_x),
				pointer_y: Number(row.pointer_y),
				current_url: String(row.current_url),
				type: String(row.type),
			})),
			total_count: total,
			has_more: kept > query.offset + query.limit,
		},
		meta,
	};
}

export type { FilterNode };
