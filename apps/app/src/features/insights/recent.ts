/**
 * The queries last run on the SQL page, newest first, kept in this browser
 * alone, by project: a query is seldom right the first time, and the last
 * but one is often the one wanted back.
 */

import * as v from "valibot";

import { MOST_CHARACTERS } from "./sql.ts";

export const MOST_RECENT = 12;

const keyOf = (project: string) => `plovent.sql-recent.${project}`;

const Kept = v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(MOST_CHARACTERS)));

/** Those kept: none where storage is refused, or holds anything else. */
export function recentQueries(project: string): string[] {
	try {
		const kept = v.safeParse(Kept, JSON.parse(localStorage.getItem(keyOf(project)) ?? "[]"));
		return kept.success ? kept.output.slice(0, MOST_RECENT) : [];
	} catch {
		return [];
	}
}

/** Keeps the query first, once however often it is run; what is kept after. */
export function keepQuery(project: string, query: string): string[] {
	const next = [query, ...recentQueries(project).filter((one) => one !== query)].slice(
		0,
		MOST_RECENT,
	);
	try {
		localStorage.setItem(keyOf(project), JSON.stringify(next));
	} catch {
		// Storage refused or full: kept until the page is left.
	}
	return next;
}

/** Forgets them all. */
export function forgetQueries(project: string): string[] {
	try {
		localStorage.removeItem(keyOf(project));
	} catch {
		// Refused: there were none kept.
	}
	return [];
}
