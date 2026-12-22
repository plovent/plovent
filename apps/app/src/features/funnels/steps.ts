/**
 * A funnel as the URL holds it, and what the screen says of its answer:
 * the steps' events in order and how long a person has to get through them,
 * so a funnel is a link; and each step's figures, from the API's (§5.4).
 */

import * as v from "valibot";

import type { Question } from "../../lib/api.ts";
import { isOwn } from "../../lib/events.ts";
import { breakdownLabel, type Say } from "../insights/trend.ts";
import { rangeFrom } from "../insights/window.ts";

/** A funnel question, as the screen asks it and its drill-down opens it. */
export type FunnelQuestion = Question<"funnel">;

/** A number opened: who reached a step, or who dropped before it. */
export interface Opened {
	step: number;
	dropped: boolean;
	label: string;
	count: number;
}

/** How long a person has from the first step to the last: PostHog's choices, 14 days its default. */
export const WITHIN = {
	"1h": { label: "1 hour", value: 1, unit: "hour" },
	"1d": { label: "1 day", value: 1, unit: "day" },
	"7d": { label: "7 days", value: 7, unit: "day" },
	"14d": { label: "14 days", value: 14, unit: "day" },
	"30d": { label: "30 days", value: 30, unit: "day" },
	"90d": { label: "90 days", value: 90, unit: "day" },
} as const;
export type Within = keyof typeof WITHIN;
export const DEFAULT_WITHIN: Within = "14d";

/** The API's bounds: 2 to 20 steps, each an event's name. */
export const MOST_STEPS = 20;

/**
 * The search the funnels screen keeps: its steps, its conversion window
 * where it isn't the default, and the saved insight it opened, which Save
 * changes. What doesn't parse is dropped, so a shared link always opens.
 */
export const FunnelSearch = v.object({
	steps: v.fallback(
		v.optional(
			v.pipe(
				v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(400))),
				v.maxLength(MOST_STEPS),
			),
		),
		undefined,
	),
	within: v.fallback(v.optional(v.picklist(Object.keys(WITHIN) as Within[])), undefined),
	insight: v.fallback(v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))), undefined),
});
export type FunnelSearch = v.InferOutput<typeof FunnelSearch>;

/** A step as the answer gives it, the fields the screen reads. */
export interface StepAnswer {
	step: number;
	label: string;
	persons: number;
	conversion_rate: number;
	step_conversion_rate: number;
	median_seconds: number | null;
	/** With a breakdown, the value its line is of; null, with `other`, for the rest. */
	breakdown?: readonly (string | null)[] | null | undefined;
	other?: boolean | undefined;
}

/** A step's figures: who reached it, of the first and of the one before, and who dropped before it. */
export interface StepFigures {
	step: number;
	label: string;
	persons: number;
	/** Percent of those at step 1, 0 to 100. */
	ofFirst: number;
	/** Percent of those at the step before; 100 for the first. */
	ofPrevious: number;
	/** Reached the step before and not this one: none for the first. */
	dropped: number;
	/** Percent of those at the step before who dropped. */
	droppedOfPrevious: number;
	/** Those at the step before, as a percent of the first: what this step's bar is drawn against. */
	previousOfFirst: number;
	/** The median time from the step before, in seconds; null where none was timed. */
	medianSeconds: number | null;
}

/** Each step's figures from the answer's steps, in order. */
export function figuresOf(steps: readonly StepAnswer[]): StepFigures[] {
	const first = steps[0]?.persons ?? 0;
	const percent = (part: number, whole: number) => (whole > 0 ? (part / whole) * 100 : 0);
	return steps.map((step, i) => {
		const previous = i === 0 ? step.persons : (steps[i - 1]?.persons ?? 0);
		const dropped = i === 0 ? 0 : Math.max(0, previous - step.persons);
		return {
			step: step.step,
			label: step.label,
			persons: step.persons,
			ofFirst: percent(step.persons, first),
			ofPrevious: i === 0 ? 100 : percent(step.persons, previous),
			dropped,
			droppedOfPrevious: i === 0 ? 0 : percent(dropped, previous),
			previousOfFirst: percent(previous, first),
			medianSeconds: i === 0 ? null : step.median_seconds,
		};
	});
}

/** One line of a funnel's answer: a breakdown's value's own funnel, or the whole one without a breakdown. */
export interface FunnelLine {
	key: string;
	/** The breakdown's value, said; null where the funnel has no breakdown. */
	label: string | null;
	figures: StepFigures[];
}

/**
 * The answer's steps by line, in its order. With a breakdown the answer
 * lists each value's steps in turn, each value a funnel of its own: its
 * figures are of its own first step, never of the line before's. Without
 * one, the one funnel.
 */
export function funnelLines(steps: readonly StepAnswer[]): FunnelLine[] {
	const lines = new Map<string, { label: string | null; steps: StepAnswer[] }>();
	for (const step of steps) {
		const key = step.other ? "other" : JSON.stringify(step.breakdown ?? null);
		const line = lines.get(key) ?? { label: breakdownLabel(step), steps: [] };
		line.steps.push(step);
		lines.set(key, line);
	}
	return [...lines].map(([key, line]) => ({
		key,
		label: line.label,
		figures: figuresOf(line.steps),
	}));
}

/** The steps with one changed, added at the end (`at` past the last), or taken out (`event` null). */
export function withStep(
	steps: readonly string[],
	at: number,
	event: string | null,
): string[] | undefined {
	const next = [...steps];
	if (event === null) next.splice(at, 1);
	else if (at >= next.length) next.push(event);
	else next[at] = event;
	return next.length ? next.slice(0, MOST_STEPS) : undefined;
}

/** The steps with one moved a place earlier (`by` -1) or later (1): as they were, where there's no such place. */
export function withMoved(steps: readonly string[], at: number, by: -1 | 1): string[] {
	const next = [...steps];
	const one = next[at];
	const other = next[at + by];
	if (one === undefined || other === undefined) return next;
	next[at] = other;
	next[at + by] = one;
	return next;
}

/** An SDK's events worth ending a funnel at, where the site sends none of its own. */
const SDK_GOALS = ["$identify", "$autocapture"] as const;

/** The most starting points offered. */
const MOST_STARTS = 4;

/**
 * Funnels to start from, of the project's own events, the busiest first as
 * the API lists them: a visit, then each event the site named itself; an
 * SDK's own goals where it named too few. None without a visit to begin at.
 */
export function startingPoints(events: readonly string[]): string[][] {
	const visit = ["$pageview", "$screen", "Application Opened"].find((one) => events.includes(one));
	if (visit === undefined) return [];
	return [...events.filter(isOwn), ...SDK_GOALS.filter((one) => events.includes(one))]
		.slice(0, MOST_STARTS)
		.map((goal) => [visit, goal]);
}

/** What the URL keeps of a conversion window: nothing at the default. */
export const withinOf = (within: Within): Within | undefined =>
	within === DEFAULT_WITHIN ? undefined : within;

/** The question the screen asks: its steps, in order, over the range, within the window. */
export function funnelQuestion(
	steps: readonly string[],
	within: Within,
	from: string,
): FunnelQuestion {
	const window = WITHIN[within];
	return {
		kind: "funnel",
		window: { from },
		steps: steps.map((event) => ({ event })),
		conversion_window: { value: window.value, unit: window.unit },
	};
}

/** What a funnel saved is called unless named: its steps. */
export const funnelName = (steps: readonly string[], say: Say = (event) => event) =>
	steps.map(say).join(" → ") || "Funnel";

const Name = v.pipe(v.string(), v.minLength(1), v.maxLength(400));

/**
 * The search that reopens a saved funnel in the screen, where the screen can
 * say all of it: events by name, in order, with no filters, exclusions,
 * breakdown or order of its own, over a range it offers, within one of its
 * windows. Null otherwise: it is shown as saved.
 */
export function funnelSearchOf(
	question: Record<string, unknown>,
): (FunnelSearch & { range: string | undefined }) | null {
	const parsed = v.safeParse(
		v.strictObject({
			v: v.optional(v.unknown()),
			kind: v.literal("funnel"),
			window: v.optional(
				v.strictObject({ from: v.optional(v.string()), to: v.optional(v.string()) }),
			),
			steps: v.pipe(
				v.array(v.strictObject({ event: Name })),
				v.minLength(2),
				v.maxLength(MOST_STEPS),
			),
			conversion_window: v.optional(v.strictObject({ value: v.number(), unit: v.string() })),
		}),
		question,
	);
	if (!parsed.success) return null;
	const asked = parsed.output;
	const range = rangeFrom(asked.window);
	if (range === null) return null;
	const window = asked.conversion_window ?? WITHIN[DEFAULT_WITHIN];
	const within = (Object.keys(WITHIN) as Within[]).find(
		(key) => WITHIN[key].value === window.value && WITHIN[key].unit === window.unit,
	);
	if (!within) return null;
	return {
		steps: asked.steps.map((step) => step.event),
		...(within === DEFAULT_WITHIN ? {} : { within }),
		range,
	};
}
