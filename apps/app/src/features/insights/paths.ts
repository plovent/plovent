/**
 * Paths as the URL holds them, the question they ask (API.md §5.11,
 * PostHog's Journeys), and what the answer reads as: at each step, where
 * people were, how many stopped there, and the commonest moves from one step
 * to the next.
 */

import * as v from "valibot";

import type { AnswerTo, Question } from "../../lib/api.ts";
import type { Say } from "./trend.ts";
import { rangeFrom } from "./window.ts";

export type PathsQuestion = Question<"paths">;
type PathsResults = NonNullable<AnswerTo<PathsQuestion>["results"]>;
export type PathStep = PathsResults["steps"][number];
export type PathEdge = PathsResults["edges"][number];
export type PathItem = PathStep["rows"][number]["item"];

/** What a step is: a page by its path, a screen by its name, or an event by its own. */
export const SOURCES = {
	pages: { label: "Pages", event: "$pageview", naming: "$pathname" },
	screens: { label: "Screens", event: "$screen", naming: "$screen_name" },
	events: { label: "Events", event: null, naming: null },
} as const;
export type Source = keyof typeof SOURCES;

export const STEP_COUNTS = [3, 4, 5, 6, 8, 10] as const;
export const ROW_COUNTS = [3, 5, 10] as const;

/** At most, as the API takes them. */
export const MOST_EVENTS = 20;

const Name = v.pipe(v.string(), v.minLength(1), v.maxLength(400));
const Label = v.pipe(v.string(), v.maxLength(2000));

/**
 * The search the paths page keeps: what makes a step, an anchor to start
 * from or end at, and how many steps and items each. Pages, five steps,
 * five items a step, by default.
 */
export const PathsSearch = v.object({
	source: v.fallback(v.optional(v.picklist(Object.keys(SOURCES) as Source[])), undefined),
	events: v.fallback(
		v.optional(v.pipe(v.array(Name), v.minLength(1), v.maxLength(MOST_EVENTS))),
		undefined,
	),
	start: v.fallback(v.optional(Label), undefined),
	end: v.fallback(v.optional(Label), undefined),
	steps: v.fallback(v.optional(v.picklist(STEP_COUNTS)), undefined),
	rows: v.fallback(v.optional(v.picklist(ROW_COUNTS)), undefined),
	insight: v.fallback(v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))), undefined),
});
export type PathsSearch = v.InferOutput<typeof PathsSearch>;

export const DEFAULT_STEPS = 5;
export const DEFAULT_ROWS = 5;

/** The anchor: a page's path or a screen's name, or an event's name, at the start or the end. */
function anchorOf(search: PathsSearch, label: string): { event: string; label?: string } | null {
	const source = SOURCES[search.source ?? "pages"];
	if (source.event === null) return (search.events ?? []).includes(label) ? { event: label } : null;
	return { event: source.event, label };
}

/** Whether the search can be asked: events picked, where steps are events. */
export const askable = (search: PathsSearch) =>
	(search.source ?? "pages") !== "events" || (search.events?.length ?? 0) > 0;

export function pathsQuestion(search: PathsSearch, from: string): PathsQuestion {
	const source = SOURCES[search.source ?? "pages"];
	const anchored = search.start ?? search.end;
	const item = anchored === undefined ? null : anchorOf(search, anchored);
	return {
		kind: "paths",
		window: { from },
		step_sources:
			source.event === null
				? (search.events ?? []).map((event) => ({ event }))
				: [{ event: source.event, naming_property: source.naming }],
		max_steps: search.steps ?? DEFAULT_STEPS,
		max_rows_per_step: search.rows ?? DEFAULT_ROWS,
		...(item ? { anchor: { type: search.start !== undefined ? "start" : "end", item } } : {}),
	};
}

/** What an insight of them is called where no one named it. */
export function pathsName(search: PathsSearch, say: Say = (event) => event) {
	const what = SOURCES[search.source ?? "pages"].label.toLowerCase();
	// An anchor is an event's name where the steps are events, else a page's path or a screen's name.
	const at = (anchor: string) => (search.source === "events" ? say(anchor) : anchor) || "(none)";
	if (search.start !== undefined) return `Paths through ${what} from ${at(search.start)}`;
	if (search.end !== undefined) return `Paths through ${what} to ${at(search.end)}`;
	return `Paths through ${what}`;
}

/** An item as a person reads it: a page's path, a screen's name, or an event's. */
export const itemLabel = (item: PathItem | null) =>
	item === null
		? "Other"
		: item.label === null
			? item.event
			: item.label === ""
				? "(none)"
				: item.label;

/** The commonest moves between steps, most people first, the "other" rows' left out. */
export const movesOf = (edges: readonly PathEdge[], most = 12) =>
	edges
		.filter((edge) => edge.source !== null && edge.target !== null)
		.toSorted((a, b) => b.count - a.count || a.step - b.step)
		.slice(0, most);

/** Who was at a step: its rows and its other row, each person once. */
export const peopleAt = (step: PathStep) =>
	step.rows.reduce((sum, row) => sum + row.count, 0) + step.other_count;

/**
 * The search that reopens saved paths in the page, where the page can say
 * all of it: pages, screens or events as above, an anchor, no exclusions,
 * cleaning or gaps of their own. Null otherwise.
 */
export function pathsSearchOf(
	question: Record<string, unknown>,
): (PathsSearch & { range: string | undefined }) | null {
	const parsed = v.safeParse(
		v.strictObject({
			v: v.optional(v.unknown()),
			kind: v.literal("paths"),
			window: v.optional(v.object({ from: v.optional(v.string()), to: v.optional(v.string()) })),
			step_sources: v.optional(
				v.array(v.strictObject({ event: Name, naming_property: v.optional(Name) })),
			),
			max_steps: v.optional(v.number()),
			max_rows_per_step: v.optional(v.number()),
			anchor: v.optional(
				v.strictObject({
					type: v.picklist(["start", "end"]),
					item: v.strictObject({ event: Name, label: v.optional(v.nullable(Label)) }),
				}),
			),
		}),
		question,
	);
	if (!parsed.success) return null;
	const asked = parsed.output;
	const range = rangeFrom(asked.window);
	if (range === null) return null;
	const sources = asked.step_sources ?? [{ event: "$pageview", naming_property: "$pathname" }];
	const named = (Object.keys(SOURCES) as Source[]).find((key) => {
		const source = SOURCES[key];
		return (
			source.event !== null &&
			sources.length === 1 &&
			sources[0]?.event === source.event &&
			sources[0]?.naming_property === source.naming
		);
	});
	const events = sources.every((one) => one.naming_property === undefined)
		? sources.map((one) => one.event)
		: null;
	if (!named && !events) return null;
	const steps = asked.max_steps ?? 5;
	const rows = asked.max_rows_per_step ?? 3;
	if (!(STEP_COUNTS as readonly number[]).includes(steps)) return null;
	if (!(ROW_COUNTS as readonly number[]).includes(rows)) return null;
	const anchor = asked.anchor;
	const label = anchor ? (named ? anchor.item.label : anchor.item.event) : undefined;
	if (anchor && (label === undefined || label === null)) return null;
	return {
		...(named
			? named === "pages"
				? {}
				: { source: named }
			: { source: "events", events: events ?? [] }),
		...(anchor ? { [anchor.type]: label } : {}),
		...(steps === DEFAULT_STEPS ? {} : { steps: steps as (typeof STEP_COUNTS)[number] }),
		...(rows === DEFAULT_ROWS ? {} : { rows: rows as (typeof ROW_COUNTS)[number] }),
		range,
	};
}
