/**
 * A tally's seed (FLAGS.md §5): what the events table holds of the events a
 * flag's behavioural condition counts, ingested before the tally's
 * incarnation, for each person as they are now. `@plovent/flags` keeps
 * the tallies and folds each person's rows into their object; this is the
 * SQL, read a page of people at a time.
 *
 * Events are the person's as every question reads them: through
 * `person_overrides`, by person id, since a person's object is named by it;
 * and only a person the persons table has ever held, since a visitor who
 * never became one has no object to fold into, and no cohort holds them.
 *
 * Counted as they are, not weighted (`weight` in `common.ts`): a seed is one
 * person's own events, and a person sampled past a budget is kept whole, so
 * what they did is what their object folds, as many times as they did it.
 */

import { DATED_AHEAD_MS } from "./catalog.ts";
import { projectWhere } from "./common.ts";
import type { CohortTables } from "./cohorts.ts";
import { literal, timestamp } from "./dialect.ts";
import { filterColumns, type FilterNode, filterSql, namedScan } from "./filters.ts";
import { type AheadEvent, PROMOTED_PROPERTIES, type TallyCounts } from "@plovent/schema";
import { readTime } from "./instant.ts";
import type { Scan } from "./types.ts";

/**
 * A tally, as a person's object keeps it: a trail — the latest event, with
 * the earliest ever and each day's count in a zone where asked — or a span,
 * the events between two fixed instants.
 */
export type TallySpec =
	| {
			kind: "trail";
			/** Null for an action's events: the action is among `filters`. */
			event: string | null;
			filters: FilterNode | null;
			/** Whether the earliest such event, ever, is kept. */
			first: boolean;
			/** The zone whose days are counted; null when days are not. */
			days: string | null;
	  }
	| {
			kind: "span";
			event: string | null;
			filters: FilterNode | null;
			/** Epoch ms: events from `from`, until `to` when there is one. */
			from: number;
			to: number | null;
	  };

/** What a tally's seed reads: its incarnation, and how far back its days go. */
export interface SeedWindow {
	/** Events ingested before this instant are the seed's. */
	before: number;
	/** The earliest event a trail keeps without `first`, and the earliest day it counts. */
	horizon: number;
}

/** A page of people, after the last one read. */
export interface SeedPage {
	after: string | null;
	limit: number;
}

/**
 * One page of a tally's seed: rows of `person`, and for a trail `day`
 * (`yyyymmdd` in its zone, null for events before the horizon), `n`,
 * `first` and `last`; for a span, `n`. An event dated from the cut on has a
 * row of its own, `at` its time, to wait ahead until then. Ordered by
 * person, so a page ends where the next begins.
 */
export function tallySeedSql(
	spec: TallySpec,
	window: SeedWindow,
	page: SeedPage,
	t: CohortTables,
): string {
	const person = "coalesce(ov.person_id, e.person_id)";
	const where = [
		projectWhere(t.project, "e."),
		...(spec.event === null ? [] : [`e.event = ${literal(spec.event)}`]),
		`e.ingested_at < ${timestamp(new Date(window.before))}`,
		`e.__ingest_ts < ${timestamp(new Date(window.before + t.lag))}`,
		`coalesce(ov.person_key, e.person_key) IN (SELECT p.key FROM ${t.catalog.persons} p WHERE ${projectWhere(t.project, "p.")})`,
	];
	if (page.after !== null) where.push(`${person} > ${literal(page.after)}`);
	if (spec.filters) where.push(filterSql(spec.filters, { dialect: t.dialect, events: "e." }));
	const from = scanFrom(spec, window);
	if (from !== null) {
		// An event dated after it arrived may have arrived before its window began.
		where.push(`e.__ingest_ts >= ${timestamp(new Date(from - t.lag - DATED_AHEAD_MS))}`);
		where.push(`e.timestamp >= ${timestamp(new Date(from))}`);
	}
	if (spec.kind === "span" && spec.to !== null) {
		where.push(`e.timestamp < ${timestamp(new Date(spec.to))}`);
	}
	const overrides = `(SELECT from_person_key, ${t.dialect.first("person_id", "version DESC")} AS person_id,
            ${t.dialect.first("person_key", "version DESC")} AS person_key
        FROM ${t.catalog.person_overrides}
        WHERE ${projectWhere(t.project)}
        GROUP BY from_person_key)`;
	const rows = `(SELECT ${person} AS person, e.timestamp AS ts
        FROM ${t.catalog.events} e
        LEFT JOIN ${overrides} ov ON e.person_key = ov.from_person_key
        WHERE ${where.join(" AND ")})`;
	// An event dated from the cut on waits ahead, by its time, until that comes.
	const at = `CASE WHEN r.ts >= ${timestamp(new Date(window.before))} THEN r.ts END`;
	if (spec.kind === "span") {
		return `SELECT g.person, g.at, g.n FROM (
        SELECT r.person, ${at} AS at, count(*) AS n
        FROM ${rows} r
        GROUP BY r.person, ${at}
    ) g
    ORDER BY g.person, g.at
    LIMIT ${Math.trunc(page.limit)}`;
	}
	const day = spec.days === null ? "CAST(NULL AS BIGINT)" : dayOf(spec.days, window, spec.first, t);
	return `SELECT g.person, g.day, g.at, g.n, g.first, g.last FROM (
        SELECT r.person, ${day} AS day, ${at} AS at, count(*) AS n, min(r.ts) AS first, max(r.ts) AS last
        FROM ${rows} r
        GROUP BY r.person, ${day}, ${at}
    ) g
    ORDER BY g.person, g.day, g.at
    LIMIT ${Math.trunc(page.limit)}`;
}

/** The earliest event a seed reads: all of history for a trail's first, and a span's start. */
function scanFrom(spec: TallySpec, window: SeedWindow): number | null {
	if (spec.kind === "span") return spec.from;
	return spec.first ? null : window.horizon;
}

/** A row's day in `zone`, as `yyyymmdd`; null before the horizon, when history is read. */
function dayOf(zone: string, window: SeedWindow, all: boolean, t: CohortTables): string {
	const local = t.dialect.local("r.ts", zone);
	const day = `CAST(date_part('year', ${local}) * 10000 + date_part('month', ${local}) * 100 + date_part('day', ${local}) AS BIGINT)`;
	return all ? `CASE WHEN r.ts >= ${timestamp(new Date(window.horizon))} THEN ${day} END` : day;
}

/** What a seed page reads, for the estimate. */
export function tallySeedScans(spec: TallySpec, window: SeedWindow, t: CohortTables): Scan[] {
	const from = scanFrom(spec, window);
	return [
		{ table: "persons", columns: ["project_id", "key"] },
		{
			table: "person_overrides",
			columns: ["project_id", "from_person_key", "person_id", "person_key", "version"],
		},
		{
			table: "events",
			columns: [
				"project_id",
				"__ingest_ts",
				"ingested_at",
				"timestamp",
				"event",
				"person_key",
				"person_id",
				// A filter reads its property from the JSON or its own column: any of them.
				...(spec.filters ? ["properties", ...new Set(Object.values(PROMOTED_PROPERTIES))] : []),
				// And an action, its chain of elements.
				...(spec.filters ? filterColumns(spec.filters, {}) : []),
			].filter((column, i, all) => all.indexOf(column) === i),
			...namedScan(spec.event, spec.filters ?? undefined),
			ingest: {
				from: new Date(from === null ? 0 : from - t.lag - DATED_AHEAD_MS),
				to: new Date(window.before + t.lag),
			},
		},
	];
}

/** One person's seed, as their object folds it. */
export interface SeededPerson {
	person: string;
	counts: TallyCounts;
}

/**
 * A page's rows, one entry a person, and where the next page starts. A full
 * page may end partway through a person's rows, so its last person is left
 * for the next page, unless they are its only one.
 */
export function readSeedPage(
	spec: TallySpec,
	rows: readonly Record<string, unknown>[],
	limit: number,
): { people: SeededPerson[]; after: string | null } {
	const people = new Map<string, SeededPerson>();
	for (const row of rows) {
		const person = String(row.person);
		const known = people.get(person) ?? { person, counts: {} };
		people.set(person, known);
		const n = Number(row.n);
		const at = readTime(row.at);
		if (at !== null) {
			// Dated after the cut: each such event waits for its time.
			const day =
				spec.kind === "trail" && spec.days !== null && row.day !== null && row.day !== undefined
					? { day: civilDay(Number(row.day)) }
					: {};
			const event: AheadEvent = spec.kind === "span" ? { at, n: 1 } : { at, ...day };
			known.counts.ahead = [
				...(known.counts.ahead ?? []),
				...Array.from({ length: n }, () => ({ ...event })),
			];
			continue;
		}
		if (spec.kind === "span") {
			known.counts.n = (known.counts.n ?? 0) + n;
			continue;
		}
		const first = readTime(row.first);
		const last = readTime(row.last);
		if (first !== null && spec.first) {
			known.counts.first = Math.min(known.counts.first ?? first, first);
		}
		if (last !== null) known.counts.last = Math.max(known.counts.last ?? last, last);
		if (spec.days !== null && row.day !== null && row.day !== undefined) {
			const days = (known.counts.days ??= {});
			const key = String(civilDay(Number(row.day)));
			days[key] = (days[key] ?? 0) + n;
		}
	}
	const list = [...people.values()];
	if (rows.length < limit) return { people: list, after: null };
	if (list.length > 1) list.pop();
	const last = list[list.length - 1];
	return { people: list, after: last ? last.person : null };
}

/** A `yyyymmdd` day as days since 1970-01-01 on its calendar. */
export function civilDay(yyyymmdd: number): number {
	const year = Math.floor(yyyymmdd / 10000);
	const month = Math.floor(yyyymmdd / 100) % 100;
	const day = yyyymmdd % 100;
	return Date.UTC(year, month - 1, day) / 86_400_000;
}
