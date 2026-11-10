/**
 * The Replays screen's filters, as its URL holds them, and the recordings
 * question they ask (API.md §5.8). Who recorded them is not among them: a
 * person's email is searched on the page alone, never put in an address.
 */

import * as v from "valibot";

import type { Question } from "../../lib/api.ts";

/** How long a recording ran, at least. */
export const LENGTHS = {
	"10s": { label: "10 seconds or more", seconds: 10 },
	"30s": { label: "30 seconds or more", seconds: 30 },
	"1m": { label: "A minute or more", seconds: 60 },
	"5m": { label: "5 minutes or more", seconds: 300 },
} as const;
export type Length = keyof typeof LENGTHS;

/** What went wrong in it: an exception the site captured, or an error in its console. */
export const FAILURES = {
	exception: "With an exception",
	console: "With console errors",
} as const;
export type Failure = keyof typeof FAILURES;

/** How they're sorted, each its greatest first. */
export const ORDERS = {
	start_time: "Newest",
	duration: "Longest",
	active_seconds: "Most active time",
	activity_score: "Most activity",
	console_error_count: "Most console errors",
} as const;
export type Order = keyof typeof ORDERS;

const keyOf = <T extends Record<string, unknown>>(choices: T) =>
	v.fallback(v.optional(v.picklist(Object.keys(choices) as (keyof T & string)[])), undefined);

export const ReplaySearch = v.object({
	length: keyOf(LENGTHS),
	failed: keyOf(FAILURES),
	order: keyOf(ORDERS),
	/** Part of a page's address it went to. */
	page: v.fallback(v.optional(v.pipe(v.string(), v.trim(), v.maxLength(500))), undefined),
	/** An event it holds. */
	event: v.fallback(v.optional(v.pipe(v.string(), v.maxLength(200))), undefined),
});
export type ReplayFilters = v.InferOutput<typeof ReplaySearch>;

/** The recordings question the filters ask, over the range, with an email searched on the page. */
export function recordingsQuestion(
	filters: ReplayFilters,
	from: string,
	email = "",
): Question<"recordings"> {
	const events = [
		...(filters.event ? [filters.event] : []),
		...(filters.failed === "exception" ? ["$exception"] : []),
	];
	const having = [
		...(filters.length
			? [
					{
						key: "duration" as const,
						operator: "gte" as const,
						value: LENGTHS[filters.length].seconds,
					},
				]
			: []),
		...(filters.failed === "console"
			? [{ key: "console_error_count" as const, operator: "gt" as const, value: 0 }]
			: []),
	];
	const conditions = [
		...(filters.page
			? [
					{
						type: "recording" as const,
						key: "visited_page" as const,
						operator: "icontains" as const,
						value: filters.page,
					},
				]
			: []),
		...(email.trim()
			? [
					{
						type: "person" as const,
						key: "email",
						operator: "icontains" as const,
						value: email.trim(),
					},
				]
			: []),
	];
	return {
		kind: "recordings",
		window: { from },
		...(events.length ? { events } : {}),
		...(having.length ? { having_predicates: having } : {}),
		...(conditions.length ? { filters: conditions } : {}),
		...(filters.order && filters.order !== "start_time" ? { order: filters.order } : {}),
	};
}
