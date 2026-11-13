/**
 * SQL as the URL holds it: the query last run, over the range, so a query
 * is a link (API.md §6). What the page asks of `POST /v0/sql`, and how it
 * says what was read and what it cost.
 */

import * as v from "valibot";

import type { SqlQuestion } from "../../lib/api.ts";
import { rangeFrom } from "./window.ts";

/** The API's bound on a query. */
export const MOST_CHARACTERS = 20_000;

/** Rows a query shows: more than a table shows at a glance, far fewer than the API's most. */
export const ROWS = 500;

export const SqlSearch = v.object({
	query: v.fallback(
		v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(MOST_CHARACTERS))),
		undefined,
	),
	/** A saved query's own time zone, which its dates are cut in: kept, run with and saved back. */
	timezone: v.fallback(v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(64))), undefined),
	insight: v.fallback(v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))), undefined),
});
export type SqlSearch = v.InferOutput<typeof SqlSearch>;

/** What a new query starts as: the week's commonest events. */
export const EXAMPLE = `SELECT event, count() AS events
FROM events
GROUP BY event
ORDER BY events DESC
LIMIT 20`;

/** The question: the query over the range, which `events` holds, in its time zone where it has one. */
export const sqlQuestion = (query: string, from: string, timezone?: string): SqlQuestion => ({
	query,
	window: { from },
	...(timezone ? { timezone } : {}),
	limit: ROWS,
});

/** What an SQL insight saves: the query, its window and its time zone, as SQL is kept (API.md §5.28). */
export const savedSqlOf = (query: string, from: string, timezone?: string) => ({
	kind: "sql" as const,
	query,
	window: { from },
	...(timezone ? { timezone } : {}),
});

const units = ["B", "KB", "MB", "GB", "TB"];

/** Bytes as a person reads them: 8.3 MB. */
export function formatBytes(bytes: number) {
	let n = bytes;
	let unit = 0;
	while (n >= 1000 && unit < units.length - 1) {
		n /= 1000;
		unit++;
	}
	return `${unit === 0 ? n : n.toFixed(n < 10 ? 1 : 0)} ${units[unit]}`;
}

/** Dollars as a cost reads, however small: under a cent, to the first figure that isn't 0. */
export function formatCost(usd: number) {
	if (usd === 0) return "$0";
	if (usd >= 0.01) return `$${usd.toFixed(2)}`;
	return `$${usd.toPrecision(1)}`;
}

/** A cell's value as text: null as a dash, a list or an object as JSON. */
export function cellText(value: unknown) {
	if (value === null || value === undefined) return "–";
	if (typeof value === "string") return value;
	return JSON.stringify(value);
}

/** The search that reopens a saved SQL insight in the page; null where it has variables. */
export function sqlSearchOf(
	question: Record<string, unknown>,
): (SqlSearch & { range: string | undefined }) | null {
	const parsed = v.safeParse(
		v.strictObject({
			v: v.optional(v.unknown()),
			kind: v.literal("sql"),
			query: v.pipe(v.string(), v.minLength(1), v.maxLength(MOST_CHARACTERS)),
			window: v.optional(v.object({ from: v.optional(v.string()), to: v.optional(v.string()) })),
			timezone: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(64))),
		}),
		question,
	);
	if (!parsed.success) return null;
	const range = rangeFrom(parsed.output.window);
	if (range === null) return null;
	const { query, timezone } = parsed.output;
	return { query, ...(timezone ? { timezone } : {}), range };
}
