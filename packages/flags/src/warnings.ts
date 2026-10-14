/**
 * A project's ingestion warnings (API.md §4.7), kept in its flags object:
 * what ingest dropped for size, as the person objects send it
 * (`@plovent/person`'s `PersonDO.warnings`), and PostHog's list of them,
 * `GET /api/projects/:id/ingestion_warnings` (`posthog/api/ingestion_warnings.py`
 * at 019dfc5109): for each type in the last 30 days, its count, its count
 * each day, and its 50 newest warnings, the type seen most recently first.
 *
 * ## What is kept
 *
 * What that list reads, and no more: each type's 50 newest warnings, and how
 * many of each type arrived in each hour, for 30 days. PostHog keeps every
 * warning (90 days in its v2 table), and counts the window's to the second;
 * here a type's count and its days are exact to the hour. A `q` found in a
 * type's name takes the whole type, as PostHog's does; one found only in
 * warnings' details searches the 50 kept, as there is nothing older here.
 * Types are bounded too, as a guard: plovent makes two
 * (`INGESTION_WARNING_TYPES`).
 *
 * The flags object holds them because it is the project's object that ingest
 * already reaches, for every batch's group types, and the one that seeds its
 * people's tallies: the closest the project has to its person objects.
 */

import type { IngestionWarning } from "@plovent/schema";

/** PostHog's window: the last 30 days (`timestamp > now() - 30 days`). */
export const WARNING_WINDOW_MS = 30 * 86_400_000;

/** PostHog's examples of a type: its 50 newest (`arraySlice(groupArray(…), 1, 50)`). */
export const WARNING_EXAMPLES = 50;

/** Types kept at most: a guard, as plovent makes two. */
export const WARNING_TYPES = 64;

/** A warning's details kept at most, in characters; plovent's are a few hundred. A longer one is counted, not kept. */
export const WARNING_DETAILS = 4_096;

const HOUR_MS = 3_600_000;

/** A type as PostHog names them: snake case. */
const TYPE = /^[a-z][a-z0-9_]{0,63}$/;

/** One type's summary, PostHog's `_calculate_summaries` entry. */
export interface IngestionWarningSummary {
	type: string;
	/** Its newest warning's time. */
	lastSeen: string;
	/** Each day that had one, oldest first: `[count, "YYYY-MM-DD"]`, UTC. */
	sparkline: Array<[number, string]>;
	/** Its newest 50, newest first. */
	warnings: Array<{ type: string; timestamp: string; details: Record<string, unknown> }>;
	count: number;
}

/** What `summarize` reads: the warnings kept, and each type's count an hour. */
export interface KeptWarnings {
	rows: ReadonlyArray<{ type: string; details: string; timestamp: number }>;
	hours: ReadonlyArray<{ type: string; hour: number; n: number }>;
}

/** The tables, made where they are not. */
export const WARNING_SCHEMA = `
CREATE TABLE IF NOT EXISTS ingestion_warnings (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	type TEXT NOT NULL,
	source TEXT NOT NULL,
	details TEXT NOT NULL,
	timestamp INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ingestion_warnings_by_type ON ingestion_warnings (type, timestamp);
CREATE TABLE IF NOT EXISTS ingestion_warning_hours (
	type TEXT NOT NULL,
	hour INTEGER NOT NULL,
	n INTEGER NOT NULL,
	PRIMARY KEY (type, hour)
) WITHOUT ROWID;
`;

/** The SQL these read and write with: a Durable Object's, or `node:sqlite` in tests. */
export interface WarningSql {
	exec<T extends Record<string, SqlStorageValue>>(
		query: string,
		...bindings: unknown[]
	): { toArray(): T[] };
}

const made = new WeakSet<object>();

function tables<S extends WarningSql>(sql: S): S {
	if (!made.has(sql)) {
		sql.exec(WARNING_SCHEMA);
		made.add(sql);
	}
	return sql;
}

const hourOf = (ms: number) => Math.floor(ms / HOUR_MS) * HOUR_MS;

/** Whether a warning can be kept: a type PostHog would name, a time, and details that are an object. */
function admissible(warning: IngestionWarning, now: number): boolean {
	return (
		TYPE.test(warning.type) &&
		Number.isFinite(warning.timestamp) &&
		warning.timestamp > now - WARNING_WINDOW_MS
	);
}

function detailsOf(text: string): Record<string, unknown> | null {
	try {
		const value: unknown = JSON.parse(text);
		return typeof value === "object" && value !== null && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

/** Whether its details are kept beside its count: an object, of no more than `WARNING_DETAILS`. */
const keepable = (warning: IngestionWarning) =>
	warning.details.length <= WARNING_DETAILS && detailsOf(warning.details) !== null;

/**
 * Keeps these warnings, and forgets what has passed the window or a type's 50
 * newest. How many were counted: one of a type past `WARNING_TYPES`, or past
 * the window already, is not. Run it in one transaction.
 */
export function recordWarnings(
	sql: WarningSql,
	warnings: readonly IngestionWarning[],
	now: number,
): number {
	tables(sql);
	const types = new Set(
		sql
			.exec<{ type: string }>("SELECT DISTINCT type FROM ingestion_warning_hours")
			.toArray()
			.map((row) => row.type),
	);
	let counted = 0;
	for (const warning of warnings) {
		if (!admissible(warning, now)) continue;
		if (!types.has(warning.type) && types.size >= WARNING_TYPES) continue;
		types.add(warning.type);
		sql.exec(
			`INSERT INTO ingestion_warning_hours (type, hour, n) VALUES (?, ?, 1)
			 ON CONFLICT (type, hour) DO UPDATE SET n = n + 1`,
			warning.type,
			hourOf(warning.timestamp),
		);
		counted++;
		if (!keepable(warning)) continue;
		sql.exec(
			"INSERT INTO ingestion_warnings (type, source, details, timestamp) VALUES (?, ?, ?, ?)",
			warning.type,
			warning.source,
			warning.details,
			warning.timestamp,
		);
		sql.exec(
			`DELETE FROM ingestion_warnings WHERE type = ? AND seq NOT IN (
				SELECT seq FROM ingestion_warnings WHERE type = ?
				ORDER BY timestamp DESC, seq DESC LIMIT ?
			)`,
			warning.type,
			warning.type,
			WARNING_EXAMPLES,
		);
	}
	sql.exec("DELETE FROM ingestion_warnings WHERE timestamp <= ?", now - WARNING_WINDOW_MS);
	sql.exec("DELETE FROM ingestion_warning_hours WHERE hour < ?", hourOf(now - WARNING_WINDOW_MS));
	return counted;
}

/** PostHog's list over what the object keeps: `q`, blank for none, as PostHog's search. */
export function listWarnings(
	sql: WarningSql,
	q: string | null,
	now: number,
): IngestionWarningSummary[] {
	tables(sql);
	const since = now - WARNING_WINDOW_MS;
	return summarize(
		{
			rows: sql
				.exec<{ type: string; details: string; timestamp: number }>(
					"SELECT type, details, timestamp FROM ingestion_warnings WHERE timestamp > ?",
					since,
				)
				.toArray(),
			hours: sql
				.exec<{ type: string; hour: number; n: number }>(
					"SELECT type, hour, n FROM ingestion_warning_hours WHERE hour >= ?",
					hourOf(since),
				)
				.toArray(),
		},
		q,
		now,
	);
}

const iso = (ms: number) => new Date(ms).toISOString();
const dayOf = (ms: number) => iso(ms).slice(0, 10);

/**
 * PostHog's summaries (`_calculate_summaries`): each type with a warning in
 * the window — and, with `q`, a warning whose type or details hold it, as
 * its `positionUTF8` finds them, case and all — its count, its days, and its
 * 50 newest; the type last seen most recently first.
 */
export function summarize(
	kept: KeptWarnings,
	q: string | null,
	now: number,
): IngestionWarningSummary[] {
	const since = now - WARNING_WINDOW_MS;
	const search = q === "" ? null : q;
	const types = new Set<string>();
	for (const hour of kept.hours) if (hour.hour >= hourOf(since)) types.add(hour.type);
	for (const row of kept.rows) if (row.timestamp > since) types.add(row.type);

	const summaries: IngestionWarningSummary[] = [];
	for (const type of [...types].sort()) {
		// A search in the type's name takes all of it; one in details, the warnings holding it.
		const whole = search === null || type.includes(search);
		const examples = kept.rows
			.filter(
				(row) =>
					row.type === type &&
					row.timestamp > since &&
					(whole || row.details.includes(search as string)),
			)
			.sort((a, b) => b.timestamp - a.timestamp);
		const days = new Map<string, number>();
		let lastHour = Number.NEGATIVE_INFINITY;
		if (whole) {
			for (const hour of kept.hours) {
				if (hour.type !== type || hour.hour < hourOf(since)) continue;
				const day = dayOf(hour.hour);
				days.set(day, (days.get(day) ?? 0) + hour.n);
				lastHour = Math.max(lastHour, hour.hour);
			}
		} else {
			for (const row of examples) {
				const day = dayOf(row.timestamp);
				days.set(day, (days.get(day) ?? 0) + 1);
			}
		}
		const count = [...days.values()].reduce((sum, n) => sum + n, 0);
		if (count === 0) continue;
		summaries.push({
			type,
			lastSeen: iso(examples[0]?.timestamp ?? lastHour),
			sparkline: [...days]
				.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
				.map(([day, n]) => [n, day]),
			warnings: examples.slice(0, WARNING_EXAMPLES).map((row) => ({
				type,
				timestamp: iso(row.timestamp),
				details: detailsOf(row.details) ?? {},
			})),
			count,
		});
	}
	// Newest first; a tie by type, as PostHog leaves one to ClickHouse's order.
	return summaries.sort((a, b) => (a.lastSeen < b.lastSeen ? 1 : a.lastSeen > b.lastSeen ? -1 : 0));
}

/** The same, in memory: `MemoryFlagStore`'s. */
export class MemoryWarnings {
	private rows: Array<{ seq: number; type: string; details: string; timestamp: number }> = [];
	private hours = new Map<string, { type: string; hour: number; n: number }>();
	private seq = 0;

	record(warnings: readonly IngestionWarning[], now: number): number {
		let counted = 0;
		for (const warning of warnings) {
			if (!admissible(warning, now)) continue;
			const types = new Set([...this.hours.values()].map((hour) => hour.type));
			if (!types.has(warning.type) && types.size >= WARNING_TYPES) continue;
			const key = `${warning.type}\u0000${hourOf(warning.timestamp)}`;
			const hour = this.hours.get(key) ?? {
				type: warning.type,
				hour: hourOf(warning.timestamp),
				n: 0,
			};
			hour.n++;
			this.hours.set(key, hour);
			counted++;
			if (!keepable(warning)) continue;
			this.rows.push({ seq: ++this.seq, ...warning });
			const newest = this.rows
				.filter((row) => row.type === warning.type)
				.sort((a, b) => b.timestamp - a.timestamp || b.seq - a.seq)
				.slice(0, WARNING_EXAMPLES);
			this.rows = [...this.rows.filter((row) => row.type !== warning.type), ...newest];
		}
		this.rows = this.rows.filter((row) => row.timestamp > now - WARNING_WINDOW_MS);
		for (const [key, hour] of this.hours)
			if (hour.hour < hourOf(now - WARNING_WINDOW_MS)) this.hours.delete(key);
		return counted;
	}

	list(q: string | null, now: number): IngestionWarningSummary[] {
		return summarize({ rows: this.rows, hours: [...this.hours.values()] }, q, now);
	}
}
