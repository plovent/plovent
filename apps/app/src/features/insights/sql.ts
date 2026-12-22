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

/** Queries to start from, each of what the tables hold in any project. */
export const EXAMPLES: ReadonlyArray<{ label: string; query: string }> = [
	{ label: "Commonest events", query: EXAMPLE },
	{
		label: "Page views and people by day",
		query: `SELECT date_trunc('day', timestamp) AS day, count() AS views, count(DISTINCT person_id) AS people
FROM events
WHERE event = '$pageview'
GROUP BY day
ORDER BY day`,
	},
	{
		label: "Pages by views",
		query: `SELECT pathname, count() AS views, count(DISTINCT person_id) AS people
FROM events
WHERE event = '$pageview'
GROUP BY pathname
ORDER BY views DESC
LIMIT 50`,
	},
	{
		label: "Where visits come from",
		query: `SELECT referring_domain, count(DISTINCT session_id) AS visits
FROM events
WHERE event = '$pageview'
GROUP BY referring_domain
ORDER BY visits DESC
LIMIT 50`,
	},
	{
		label: "Exceptions by type",
		query: `SELECT properties.$exception_types AS type, count() AS times, max(timestamp) AS last_seen
FROM events
WHERE event = '$exception'
GROUP BY type
ORDER BY times DESC
LIMIT 50`,
	},
	{
		label: "People seen lately",
		query: `SELECT id, created_at, last_seen_at, is_identified
FROM persons
ORDER BY last_seen_at DESC
LIMIT 50`,
	},
];

/** A property as a query reads it (API.md §6.2): by a dot where its name allows one, else in brackets. */
export const propertySql = (type: "event" | "person", name: string): string =>
	`${type === "person" ? "person.properties" : "properties"}${
		/^[$A-Za-z_][\w$]*$/.test(name) ? `.${name}` : `['${name.replaceAll("'", "''")}']`
	}`;

/** The text with a name put in at a selection, spaced from the words either side; and where the cursor goes. */
export function inserted(
	text: string,
	name: string,
	from: number,
	to: number,
): { text: string; at: number } {
	const before = text.slice(0, from);
	const after = text.slice(to);
	const lead = /[\w$)\]']$/.test(before) ? " " : "";
	const trail = /^[\w$('[]/.test(after) ? " " : "";
	return { text: `${before}${lead}${name}${trail}${after}`, at: from + lead.length + name.length };
}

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
