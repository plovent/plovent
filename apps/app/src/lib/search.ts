/**
 * What the URL holds across every screen: the project and the range. Kept
 * out of the URL at their defaults, and dropped where they don't parse, so a
 * shared link always opens.
 */

import { getRouteApi } from "@tanstack/react-router";
import { useSuspenseQuery } from "@tanstack/react-query";
import { useDeferredValue } from "react";
import * as v from "valibot";

import type { Interval } from "./format.ts";
import { discovery } from "./queries.ts";

/** The ranges offered as buttons; any other is typed (`rangeOf`). */
export const RANGES = {
	"24h": { label: "24h", long: "24 hours", from: "-24h", interval: "hour" },
	"7d": { label: "7d", long: "7 days", from: "-7d", interval: "day" },
	"30d": { label: "30d", long: "30 days", from: "-30d", interval: "day" },
	"90d": { label: "90d", long: "90 days", from: "-90d", interval: "week" },
} as const;
/** A range as the URL holds it: a count and a unit of the API's relative dates (API.md §5.1). */
export type Range = string;
export const DEFAULT_RANGE: Range = "7d";

/**
 * A typed range: a count, 1 to 999, and a unit the API's relative dates
 * take, hours, days, weeks, months, quarters or years: `6h`, `2w`, `3m`.
 * Not minutes: a window ends on the hour at its finest.
 */
export const TYPED_RANGE = /^([1-9]\d{0,2})([hdwmqy])$/u;

const UNITS = {
	h: ["hour", "hours", 1 / 24],
	d: ["day", "days", 1],
	w: ["week", "weeks", 7],
	m: ["month", "months", 30],
	q: ["quarter", "quarters", 91],
	y: ["year", "years", 365],
} as const;

/** A range's label, what it is said as, its window's start and the interval its lines are drawn by. */
export function rangeOf(range: Range): {
	label: string;
	long: string;
	from: string;
	interval: Interval;
} {
	if (range in RANGES) return RANGES[range as keyof typeof RANGES];
	const typed = TYPED_RANGE.exec(range.trim().toLowerCase());
	if (!typed) return RANGES[DEFAULT_RANGE as keyof typeof RANGES];
	const count = Number(typed[1]);
	const [one, many, days] = UNITS[typed[2] as keyof typeof UNITS];
	const length = count * days;
	return {
		label: `${count}${typed[2]}`,
		long: `${count} ${count === 1 ? one : many}`,
		from: `-${count}${typed[2]}`,
		// About as many points as the buttons' ranges draw: a day's hours, three months' weeks.
		interval: length <= 2 ? "hour" : length <= 60 ? "day" : length <= 400 ? "week" : "month",
	};
}

export const Search = v.object({
	project: v.fallback(v.optional(v.string()), undefined),
	range: v.fallback(
		v.optional(
			v.pipe(
				v.string(),
				v.check((value) => value in RANGES || TYPED_RANGE.test(value)),
			),
		),
		undefined,
	),
});

const root = getRouteApi("__root__");

/** The project the URL names, where the credential reads it; the deployment's first otherwise. */
export function useProject() {
	const { data } = useSuspenseQuery(discovery());
	const { project } = root.useSearch();
	const projects = data.projects ?? [
		{ id: data.project.id, name: data.project.name ?? data.project.id, token: "" },
	];
	return projects.find((p) => p.id === project) ?? projects[0] ?? { ...data.project, token: "" };
}

/**
 * The range, deferred: a new range renders behind the one on screen, which
 * stays until the new answers arrive. `stale` says one is on its way.
 */
export function useRange() {
	const range = root.useSearch().range ?? DEFAULT_RANGE;
	const shown = useDeferredValue(range);
	return { range: shown, ...rangeOf(shown), stale: shown !== range };
}
