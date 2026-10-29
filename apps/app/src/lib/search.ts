/**
 * What the URL holds across every screen: the project and the range. Kept
 * out of the URL at their defaults, and dropped where they don't parse, so a
 * shared link always opens.
 */

import { getRouteApi } from "@tanstack/react-router";
import { useSuspenseQuery } from "@tanstack/react-query";
import { useDeferredValue } from "react";
import * as v from "valibot";

import { discovery } from "./queries.ts";

export const RANGES = {
	"24h": { label: "24h", long: "24 hours", from: "-24h", interval: "hour" },
	"7d": { label: "7d", long: "7 days", from: "-7d", interval: "day" },
	"30d": { label: "30d", long: "30 days", from: "-30d", interval: "day" },
	"90d": { label: "90d", long: "90 days", from: "-90d", interval: "week" },
} as const;
export type Range = keyof typeof RANGES;
export const DEFAULT_RANGE: Range = "7d";

const RANGE_KEYS = Object.keys(RANGES) as [Range, ...Range[]];

export const Search = v.object({
	project: v.fallback(v.optional(v.string()), undefined),
	range: v.fallback(v.optional(v.picklist(RANGE_KEYS)), undefined),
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
	return { range: shown, ...RANGES[shown], stale: shown !== range };
}
