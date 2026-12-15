/**
 * What a live alert reads of the committed table (API.md §5.29, "Live
 * alerts"), once a day at most, as an insight alert's check asks: held to
 * the project's daily budget for alert checks, what it read counted there.
 * Plovent's own.
 *
 * - **A first-seen alert** reads the property's values over the last 90
 *   days, of the event it watches whatever its filters, so "new" means new
 *   to the project, not new since the alert was made: `/v0/sql`, as many as
 *   10,001 values, one past the most a set keeps, so a property with more is
 *   known to have them.
 * - **A stop** reads the event's hours over the last 7 days, its filters
 *   applied, as a trend by the hour in UTC: each hour of the day's mean, a
 *   minute's share of it, is what a window at that hour expects. A stop is
 *   judged only where its window expects 3 events or more, so a quiet site
 *   is never told it stopped.
 */

import type { AskOptions, AskQuestion, AskSql } from "./evaluate.ts";
import { type LiveCondition, type LiveFilters, MAX_FIRST_SEEN_VALUES } from "./live.ts";
import { MINUTE_MS, minuteOf } from "./live-judge.ts";

const HOUR_MS = 60 * MINUTE_MS;
/** How often a live alert reads the table: a day after it last did. */
export const LIVE_SEED_EVERY_MS = 24 * HOUR_MS;
/** How long a reading that failed, or never reported back, waits before it is tried again. */
export const LIVE_SEED_RETRY_MS = HOUR_MS;
/** The days a first-seen alert's values are read over. */
export const FIRST_SEEN_DAYS = 90;
/** The days a stop's expected rate is read over. */
export const STOP_DAYS = 7;
/** The fewest events a stop's window must expect for it to be judged at all. */
export const STOP_MIN_EXPECTED = 3;
/** The longest value a first-seen set keeps, as a match carries it (`@plovent/destinations`' `matchLive`). */
const VALUE_CHARS = 400;

/** What a live alert reads the table for: its event, its filters and its condition. */
export interface LiveSeedTarget {
	event: string;
	filters: LiveFilters;
	condition: LiveCondition;
}

/** What the table said: a first-seen alert's values, and whether there were more; or a stop's expected rate. */
export type LiveSeed =
	| { kind: "first_seen"; values: string[]; more: boolean }
	| { kind: "stopped"; expected: number[] };

/** A reading done, or refused for good: what it read, in bytes, either way. */
export type LiveSeeding = ({ seed: LiveSeed } | { error: string }) & { read_bytes: number };

/** Whether a condition reads the table at all: a first-seen alert's and a stop's do. */
export const seedsFromTable = (condition: LiveCondition): boolean =>
	condition.kind === "first_seen" || condition.kind === "stopped";

/** A string as an SQL literal: quotes doubled, a backslash itself, as `/v0/sql`'s variables are written. */
const literal = (text: string): string => `'${text.replaceAll("'", "''")}'`;

/**
 * A first-seen alert's reading: the property's distinct values for the
 * event over 90 days, as saved SQL is kept (an SQL insight's), in UTC.
 */
export function firstSeenSeedQuery(
	event: string,
	condition: Extract<LiveCondition, { kind: "first_seen" }>,
): Record<string, unknown> {
	const path = `${condition.property_type === "person" ? "person.properties" : "properties"}[${literal(condition.property)}]`;
	return {
		query: `SELECT DISTINCT ${path} AS value FROM events WHERE event = :event AND ${path} IS NOT NULL AND ${path} <> '' LIMIT ${MAX_FIRST_SEEN_VALUES + 1}`,
		kind: "sql",
		window: { from: `-${FIRST_SEEN_DAYS}d` },
		timezone: "UTC",
		// Saved SQL's way: a variable declared, its default the value.
		variables: { event: { type: "string", default: event } },
	};
}

/** A stop's reading: the event's count by the hour over 7 days, its filters applied, in UTC. */
export function stopSeedQuestion(event: string, filters: LiveFilters): Record<string, unknown> {
	return {
		kind: "trend",
		window: { from: `-${STOP_DAYS}d` },
		timezone: "UTC",
		interval: "hour",
		series: [{ event, properties: filters.properties }],
		filter_test_accounts: filters.filter_test_accounts === true,
	};
}

/** The values `/v0/sql` answered, as a match carries a value, and whether there were more than a set keeps. */
export function firstSeenValuesOf(answer: unknown): { values: string[]; more: boolean } {
	const rows = (answer as { results?: { rows?: unknown } } | null)?.results?.rows;
	const values = new Set<string>();
	for (const row of Array.isArray(rows) ? rows : []) {
		const value = Array.isArray(row) ? (row as unknown[])[0] : undefined;
		if (value === null || value === undefined) continue;
		const text =
			typeof value === "string"
				? value
				: typeof value === "number" || typeof value === "boolean"
					? String(value)
					: JSON.stringify(value);
		if (text !== "") values.add(text.slice(0, VALUE_CHARS));
	}
	const all = [...values];
	return {
		values: all.slice(0, MAX_FIRST_SEEN_VALUES),
		more: all.length > MAX_FIRST_SEEN_VALUES,
	};
}

/**
 * A stop's expected rate from a trend by the hour: for each UTC hour of the
 * day, events a minute, the mean of that hour's whole hours before `now`'s.
 * A day's hour with no event reads 0; an hour of the day the window never
 * reached, 0 too.
 */
export function expectedOf(answer: unknown, now: number): number[] {
	const results = (
		answer as { results?: { periods?: unknown; series?: Array<{ values?: unknown }> } } | null
	)?.results;
	const periods = Array.isArray(results?.periods) ? (results.periods as unknown[]) : [];
	const values = Array.isArray(results?.series?.[0]?.values)
		? (results.series[0].values as unknown[])
		: [];
	const current = Math.floor(now / HOUR_MS) * HOUR_MS;
	const sums = Array.from({ length: 24 }, () => 0);
	const hours = Array.from({ length: 24 }, () => 0);
	for (const [index, period] of periods.entries()) {
		const start = typeof period === "string" ? Date.parse(period) : Number(period);
		if (!Number.isFinite(start) || start >= current) continue;
		const value = Number(values[index] ?? 0);
		const hour = new Date(start).getUTCHours();
		sums[hour] = (sums[hour] ?? 0) + (Number.isFinite(value) ? value : 0);
		hours[hour] = (hours[hour] ?? 0) + 1;
	}
	return sums.map((sum, hour) => {
		const n = hours[hour] ?? 0;
		return n === 0 ? 0 : Math.round((sum / n / 60) * 1000) / 1000;
	});
}

/** The events a window of `minutes` ending in the minute `now` is in expects, each minute at its hour's rate. */
export function expectedIn(expected: readonly number[], now: number, minutes: number): number {
	let sum = 0;
	const last = minuteOf(now);
	for (let i = 0; i < minutes; i++) {
		sum += expected[new Date(last - i * MINUTE_MS).getUTCHours()] ?? 0;
	}
	return sum;
}

/** What the API refused a question with, for good: a 4xx's detail. Null where another try may answer. */
function refusal(error: unknown): string | null {
	if (typeof error !== "object" || error === null) return null;
	const { status, body } = error as { status?: unknown; body?: unknown };
	if (typeof status !== "number" || status < 400 || status >= 500 || status === 429) {
		// The day's budget is spent: no other try today will be let read.
		const code = (body as { code?: unknown } | null)?.code;
		if (status === 429 && code === "daily_budget") return detailOf(body, status);
		return null;
	}
	return detailOf(body, status);
}

const detailOf = (body: unknown, status: number): string => {
	const detail = (body as { detail?: unknown } | null)?.detail;
	return typeof detail === "string" ? detail : `The question was refused (${status}).`;
};

/**
 * A live alert's reading of the table: asked, held to the budget in
 * `options`, what it read counted. A refusal (a 4xx, or the day's budget
 * spent) is answered as an error; another failure is thrown, for the step
 * to try again.
 */
export async function seedLive(
	target: LiveSeedTarget,
	kit: { ask: AskQuestion; askSql?: AskSql },
	options: AskOptions,
	now: number,
): Promise<LiveSeeding> {
	let read = 0;
	const counted: AskOptions = {
		...options,
		read: (bytes) => {
			read += bytes;
			options.read?.(bytes);
		},
	};
	const condition = target.condition;
	try {
		if (condition.kind === "first_seen") {
			if (!kit.askSql) {
				return {
					error:
						"This deployment cannot read SQL, which a first-seen alert's values are read with.",
					read_bytes: 0,
				};
			}
			const answer = await kit.askSql(firstSeenSeedQuery(target.event, condition), {
				...counted,
				limit: MAX_FIRST_SEEN_VALUES + 1,
			});
			return { seed: { kind: "first_seen", ...firstSeenValuesOf(answer) }, read_bytes: read };
		}
		if (condition.kind === "stopped") {
			const answer = await kit.ask(stopSeedQuestion(target.event, target.filters), counted);
			return { seed: { kind: "stopped", expected: expectedOf(answer, now) }, read_bytes: read };
		}
		return { error: "This alert reads nothing of the table.", read_bytes: 0 };
	} catch (error) {
		const refused = refusal(error);
		if (refused === null) throw error;
		return { error: refused, read_bytes: read };
	}
}
