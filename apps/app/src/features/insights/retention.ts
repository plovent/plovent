/**
 * Retention as the URL holds it, the question it asks (API.md §5.5), and
 * what its answer draws: who did a first event in each period, and how many
 * of them came back to do a second in each period after.
 */

import * as v from "valibot";

import type { AnswerTo, Question } from "../../lib/api.ts";
import { breakdownLabel, type Say } from "./trend.ts";

export type RetentionQuestion = Question<"retention">;
type RetentionResults = NonNullable<AnswerTo<RetentionQuestion>["results"]>;
export type Cohort = RetentionResults["cohorts"][number];

/** PostHog's two: each person in the cohort of their first time, or of every period they did it. */
export const TYPES = {
	first_time: { label: "First time", type: "retention_first_time" },
	recurring: { label: "Recurring", type: "retention_recurring" },
} as const;
export type RetentionType = keyof typeof TYPES;

export const PERIODS = {
	day: { one: "Day", many: "days" },
	week: { one: "Week", many: "weeks" },
	month: { one: "Month", many: "months" },
} as const;
export type Period = keyof typeof PERIODS;

/** How many periods are asked, the cohort's own counted, as PostHog offers them. */
export const COUNTS = [4, 8, 12, 16, 26] as const;

const Name = v.pipe(v.string(), v.minLength(1), v.maxLength(400));

/**
 * The search the retention page keeps: the event that puts a person in a
 * cohort, the one that brings them back (none for any), which cohort, and
 * how many periods of what length. Page views, by week, eight of them.
 */
export const RetentionSearch = v.object({
	target: v.fallback(v.optional(Name), undefined),
	returning: v.fallback(v.optional(v.nullable(Name)), undefined),
	type: v.fallback(v.optional(v.picklist(Object.keys(TYPES) as RetentionType[])), undefined),
	period: v.fallback(v.optional(v.picklist(Object.keys(PERIODS) as Period[])), undefined),
	periods: v.fallback(v.optional(v.picklist(COUNTS)), undefined),
	insight: v.fallback(v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))), undefined),
});
export type RetentionSearch = v.InferOutput<typeof RetentionSearch>;

export const DEFAULTS = {
	target: "$pageview",
	returning: "$pageview",
	type: "first_time",
	period: "week",
	periods: 8,
} as const;

/** The search with its defaults filled. */
export const settingsOf = (search: RetentionSearch) => ({
	target: search.target ?? DEFAULTS.target,
	returning: search.returning === undefined ? DEFAULTS.returning : search.returning,
	type: search.type ?? DEFAULTS.type,
	period: search.period ?? DEFAULTS.period,
	periods: search.periods ?? DEFAULTS.periods,
});

/** The question: the last so many periods, this one among them, as the API reads none given. */
export function retentionQuestion(search: RetentionSearch): RetentionQuestion {
	const settings = settingsOf(search);
	return {
		kind: "retention",
		target: { event: settings.target },
		returning: { event: settings.returning },
		retention_type: TYPES[settings.type].type,
		interval: settings.period,
		total_intervals: settings.periods,
	};
}

/** What an insight of it is called where no one named it. */
export function retentionName(search: RetentionSearch, say: Say = (event) => event) {
	const settings = settingsOf(search);
	const returning = settings.returning === null ? "any event" : say(settings.returning);
	return `${say(settings.target)}, then ${returning}, by ${settings.period}`;
}

/**
 * The share of the cohorts that had reached each period who came back in
 * it, in percent, each cohort weighted by its size: PostHog's mean line. A
 * period no cohort has reached yet is left off.
 */
export function curveOf(cohorts: readonly Cohort[]): number[] {
	const longest = Math.max(0, ...cohorts.map((cohort) => cohort.retained.length));
	const curve: number[] = [];
	for (let k = 0; k < longest; k++) {
		let back = 0;
		let of = 0;
		for (const cohort of cohorts) {
			const retained = cohort.retained[k];
			if (retained === undefined || cohort.persons === 0) continue;
			back += retained;
			of += cohort.persons;
		}
		curve.push(of > 0 ? (back / of) * 100 : 0);
	}
	return curve;
}

/**
 * The search that reopens a saved retention in the page, where the page can
 * say all of it: events by name, no filters, breakdown or brackets, and the
 * periods it offers. Null otherwise.
 */
export function retentionSearchOf(question: Record<string, unknown>): RetentionSearch | null {
	const parsed = v.safeParse(
		v.strictObject({
			v: v.optional(v.unknown()),
			kind: v.literal("retention"),
			target: v.strictObject({ event: Name }),
			returning: v.strictObject({ event: v.optional(v.nullable(Name)) }),
			retention_type: v.optional(v.string()),
			interval: v.optional(v.string()),
			total_intervals: v.optional(v.number()),
		}),
		question,
	);
	if (!parsed.success) return null;
	const asked = parsed.output;
	const type = (Object.keys(TYPES) as RetentionType[]).find(
		(key) => TYPES[key].type === (asked.retention_type ?? "retention_recurring"),
	);
	const period = asked.interval ?? "day";
	const periods = asked.total_intervals ?? 8;
	if (!type || !(period in PERIODS) || !(COUNTS as readonly number[]).includes(periods))
		return null;
	return {
		target: asked.target.event,
		returning: asked.returning.event ?? null,
		type,
		period: period as Period,
		periods: periods as (typeof COUNTS)[number],
	};
}

/**
 * The cohorts from the first anyone is in: periods before then, such as those
 * before capture began, are left off, while an empty one after it is a real
 * zero and stays. None where no cohort has anyone.
 */
export function fromFirst(cohorts: readonly Cohort[]): Cohort[] {
	let first: string | undefined;
	for (const cohort of cohorts) {
		if (cohort.persons > 0 && (first === undefined || cohort.period < first)) first = cohort.period;
	}
	return first === undefined ? [] : cohorts.filter((cohort) => cohort.period >= first);
}

/** One line of a retention's answer: a breakdown's value's own cohorts, or all of them without a breakdown. */
export interface RetentionLine {
	key: string;
	/** The breakdown's value, said; null where the retention has no breakdown. */
	label: string | null;
	cohorts: Cohort[];
}

/**
 * The cohorts by line, in the answer's order: with a breakdown each value is
 * a retention of its own, a period's cohort once for each; without, the one.
 */
export function retentionLines(cohorts: readonly Cohort[]): RetentionLine[] {
	const lines = new Map<string, RetentionLine>();
	for (const cohort of cohorts) {
		const key = cohort.other ? "other" : JSON.stringify(cohort.breakdown ?? null);
		const line = lines.get(key) ?? { key, label: breakdownLabel(cohort), cohorts: [] };
		line.cohorts.push(cohort);
		lines.set(key, line);
	}
	return [...lines.values()];
}
