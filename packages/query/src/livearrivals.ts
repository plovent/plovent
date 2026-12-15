/**
 * A live alert's events that arrived in an hour, as the events table holds
 * them (API.md §5.29, "Live alerts"): what the hourly drift check holds the
 * alert's own count of that hour to.
 *
 * - **By arrival**, `ingested_at`, the clock a live alert's minutes and
 *   hours are on; `__ingest_ts`, which trails it by up to five minutes,
 *   only prunes, as event counts' reconciliation reads it (`counts.ts`).
 * - **Its event and its filters**, as a question reads them, person
 *   properties as the event saw them: what a destination's filters see of a
 *   stored event. A cohort filter tests the person each event is now. A
 *   group's properties, which no live alert's match reads joined, are not
 *   counted here: such an alert is not held to the table.
 * - **Each event once, unweighted**, as an alert counts each stored event
 *   once by its uuid, whatever its visitor's sampling.
 */

import { ARRIVAL_SKEW_MS } from "./catalog.ts";
import {
	built,
	ONCE,
	overridesCte,
	overridesSince,
	PERSON,
	personJoins,
	projectWhere,
	sideScans,
	unique,
} from "./common.ts";
import { literal, timestamp } from "./dialect.ts";
import {
	filterColumns,
	type FilterNode,
	filterProperties,
	filterReadsPerson,
	filterScans,
	filterSql,
} from "./filters.ts";
import { groupTypesOf } from "./groups.ts";
import type { BuildOptions, QueryPlan, Scan } from "./types.ts";

const HOUR_MS = 3_600_000;

/** What a live alert's hour is counted for: its event, and its filters as a question reads them. */
export interface LiveArrivalTarget {
	event: string;
	filters?: FilterNode;
}

/** Thrown where a live alert's filters cannot be counted in the table: said as the reason. */
export class LiveArrivalsUncountable extends Error {}

/**
 * The events of `target` that arrived in the hour from `hour`, each once:
 * one row, `arrived`. Throws `LiveArrivalsUncountable` for filters on a
 * group's properties.
 */
export function liveArrivalsQuery(
	target: LiveArrivalTarget,
	hour: Date,
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const { filters } = target;
	if (groupTypesOf(filterProperties(filters)).length > 0) {
		throw new LiveArrivalsUncountable(
			"its filters read a group's properties, which the events table holds apart from its events",
		);
	}
	const to = new Date(hour.getTime() + HOUR_MS);
	const pruned = {
		from: new Date(hour.getTime() - ARRIVAL_SKEW_MS),
		to: new Date(to.getTime() + ARRIVAL_SKEW_MS),
	};
	const persons = filterReadsPerson(filters);
	const row = { dialect: b.dialect, events: "e.", person: PERSON, tables: b };
	const columns = new Set([
		"project_id",
		"__ingest_ts",
		"ingested_at",
		"event",
		"event_id",
		...filterColumns(filters, {}),
	]);
	if (persons) columns.add("person_key");
	const where = [
		projectWhere(b.project, "e."),
		`e.__ingest_ts >= ${timestamp(pruned.from)}`,
		`e.__ingest_ts < ${timestamp(pruned.to)}`,
		`e.ingested_at >= ${timestamp(hour)}`,
		`e.ingested_at < ${timestamp(to)}`,
		`e.event = ${literal(target.event)}`,
		...(filters ? [filterSql(filters, row)] : []),
	];
	const scan: Scan = {
		table: "events",
		columns: unique(columns),
		ingest: pruned,
		names: [target.event],
	};
	const since = persons ? overridesSince([scan]) : null;
	const read = `SELECT count(*) AS arrived
FROM (
    SELECT e.event_id
    FROM ${b.catalog.events} e${persons ? personJoins(b.catalog, false) : ""}
    WHERE ${where.join("\n      AND ")}
    ${ONCE}
) arrived`;
	const scans = [scan, ...filterScans(filters, b), ...(persons ? sideScans(1, 0, since) : [])];
	return {
		sql: persons ? `WITH ${overridesCte(b, since)}\n${read}` : read,
		reads: scan.columns,
		tables: unique(scans.filter((one) => !one.ingest).map((one) => one.table)),
		source: "raw",
		scans,
	};
}

/** The count `liveArrivalsQuery` answered: 0 for no row. */
export function readLiveArrivals(rows: ReadonlyArray<Record<string, unknown>>): number {
	const arrived = Number(rows[0]?.arrived ?? 0);
	return Number.isFinite(arrived) ? arrived : 0;
}
