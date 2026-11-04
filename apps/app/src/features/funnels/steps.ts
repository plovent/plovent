/**
 * A funnel as the URL holds it, and what the screen says of its answer:
 * the steps' events in order and how long a person has to get through them,
 * so a funnel is a link; and each step's figures, from the API's (§5.4).
 */

import * as v from "valibot";

import type { Question } from "../../lib/api.ts";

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
 * The search the funnels screen keeps: its steps, and its conversion window
 * where it isn't the default. What doesn't parse is dropped, so a shared
 * link always opens.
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

/** What the URL keeps of a conversion window: nothing at the default. */
export const withinOf = (within: Within): Within | undefined =>
	within === DEFAULT_WITHIN ? undefined : within;
