/**
 * What a bandit's contextual policy trains and is read on (API.md §5.59's
 * contextual; internal-plan E3): each one exposed in the lookback by
 * their first call of the flag, where that call logged the policy's
 * allocation, as `@plovent/flags`' `contextual.ts` makes it — their
 * allocation, their context's code, the arm they were shown and its
 * logged propensity — and whether they converted within the attribution
 * window after it, counted by allocation, context, arm and half.
 *
 * - **Their first call** is their first of the experiment since it started,
 *   so one shown the plain split before the policy scored them is none of
 *   it; and only one whose window has closed by now counts.
 * - **The sums** are what logistic regression and a doubly robust estimate
 *   need of a cell's units: their count and conversions, and both weighted
 *   by 1/propensity and its square, each unit weighted by the events it
 *   stands for.
 * - **The halves**, for cross-fitting, are each one's by the last digit of
 *   their first call's event id, a UUID's random tail.
 * - **Its size** is the busiest `most` cells: a context the rest share is
 *   read as nothing rather than mixed.
 *
 * Every JSON read keeps to Basin SQL's 2 KB cap (`dialect.ts`), so an
 * exposure past it is read as one within it.
 */

import {
	built,
	overridesCte,
	overridesSince,
	PERSON,
	projectArrivalWhere,
	someone,
	unique,
	weight,
} from "./common.ts";
import { literal, timestamp } from "./dialect.ts";
import { type EventSpec, Reading } from "./experiments.ts";
import type { FilterNode } from "./filters.ts";
import type { BuildOptions, QueryPlan, Scan, TimeWindow } from "./types.ts";

/** The allocations a policy's exposures log. */
export const POLICY_ALLOCATION_VALUES = ["plain", "holdout", "uniform", "policy"] as const;

/** The exposure's properties the policy logs (`@plovent/browser`'s report of a flag call). */
export const POLICY_PROPERTIES = {
	version: "$feature_flag_policy_version",
	allocation: "$feature_flag_allocation",
	propensity: "$feature_flag_propensity",
	context: "$feature_flag_context",
} as const;

/** What a training asks. */
export interface ContextualCellsQuery {
	flag: string;
	/** The experiment its rule carries: another's calls of the flag are none of it. */
	experiment_id: number;
	/** The arms, by key. */
	arms: readonly string[];
	/** The conversion: its funnel's one step. */
	goal: EventSpec;
	/** The attribution window, seconds. */
	window_s: number;
	/** When the experiment started: each one's first call is read from here. */
	started: Date;
	/** The lookback's start: a first call before it is none. */
	from: Date;
	now: Date;
	/** The project's test account filters, on exposures only. */
	tests?: FilterNode;
	/** The most cells it answers: the busiest. */
	most: number;
}

/** One row of the answer. */
export interface ContextualCellRow {
	allocation: string;
	context: string;
	variant: string;
	fold: number;
	n: number;
	y: number;
	sw: number;
	swy: number;
	sww: number;
	swwy: number;
}

const interval = (seconds: number) => `INTERVAL '${Math.round(seconds)} seconds'`;

/** Each allocation, context, arm and half's sums over the lookback's matured first calls. */
export function contextualCellsQuery(query: ContextualCellsQuery, given: BuildOptions): QueryPlan {
	if (query.arms.length === 0) throw new Error("A policy has arms");
	const b = built(given);
	const { dialect } = b;
	const matured = new Date(query.now.getTime() - query.window_s * 1000);
	const exposures = new Reading(b, [query.tests]);
	exposures.columns.add("properties");
	exposures.columns.add("event_id");
	exposures.columns.add("sample_interval");
	const prop = (key: string) => dialect.jsonText("e.properties", literal(key));
	const variant = `coalesce(nullif(${prop("$feature_flag_variant")}, ''), ${prop("$feature_flag_response")})`;
	const propensity = `try_cast(${prop(POLICY_PROPERTIES.propensity)} AS DOUBLE)`;
	const exposureWindow: TimeWindow = { from: query.started, to: new Date(query.now.getTime() + 1) };
	const exposureWhere = [
		...projectArrivalWhere(exposureWindow, b, "e."),
		`e.timestamp >= ${timestamp(query.started)}`,
		`e.timestamp <= ${timestamp(query.now)}`,
		`e.event = '$feature_flag_called'`,
		`${prop("$feature_flag")} = ${literal(query.flag)}`,
		`coalesce(${prop("$feature_flag_experiment_id")}, '') IN ('', ${literal(String(query.experiment_id))})`,
		someone("e"),
		`NOT (${exposures.bot()})`,
		...(query.tests ? [exposures.filter(query.tests)] : []),
	];
	const exposureFrom = exposures.from();
	const goals = new Reading(b, [query.goal.filters]);
	const goal = goals.counted(query.goal);
	const goalWindow: TimeWindow = {
		from: query.from,
		to: new Date(query.now.getTime() + 1),
	};
	const goalFrom = goals.from();
	const allocations = POLICY_ALLOCATION_VALUES.map(literal).join(", ");
	const ctes = [
		`cx AS (
    SELECT ${PERSON} AS person, e.timestamp AS ts, e.event_id AS id,
        ${prop(POLICY_PROPERTIES.allocation)} AS allocation, ${prop(POLICY_PROPERTIES.context)} AS context,
        ${variant} AS variant, ${propensity} AS propensity, ${weight("e")} AS w
    FROM ${exposureFrom}
    WHERE ${exposureWhere.join("\n      AND ")}
)`,
		// Each one's first call of the experiment, whatever it logged.
		`cf AS (
    SELECT person, min(ts) AS ts, ${dialect.first("allocation", "ts, id")} AS allocation,
        ${dialect.first("context", "ts, id")} AS context, ${dialect.first("variant", "ts, id")} AS variant,
        ${dialect.first("propensity", "ts, id")} AS propensity, ${dialect.first("id", "ts, id")} AS id,
        min(w) AS w
    FROM cx
    WHERE person IS NOT NULL
    GROUP BY person
)`,
		`cg AS (
    SELECT ${PERSON} AS person, e.timestamp AS ts
    FROM ${goalFrom}
    WHERE ${[...projectArrivalWhere(goalWindow, b, "e."), `e.timestamp >= ${timestamp(query.from)}`, `e.timestamp <= ${timestamp(query.now)}`, goal].join("\n      AND ")}
)`,
		// Those whose first call logged the policy's allocation, in the lookback, their window closed.
		`cc AS (
    SELECT f.person, min(f.allocation) AS allocation, min(f.context) AS context, min(f.variant) AS variant,
        min(f.propensity) AS propensity, min(f.w) AS w,
        CASE WHEN substr(lower(min(f.id)), 36, 1) IN ('0', '1', '2', '3', '4', '5', '6', '7') THEN 0 ELSE 1 END AS fold,
        max(CASE WHEN g.ts >= f.ts AND g.ts <= f.ts + ${interval(query.window_s)} THEN 1 ELSE 0 END) AS y
    FROM cf f
    LEFT JOIN cg g ON g.person = f.person
    WHERE f.allocation IN (${allocations})
      AND f.context IS NOT NULL
      AND f.variant IN (${query.arms.map(literal).join(", ")})
      AND f.ts >= ${timestamp(query.from)}
      AND f.ts <= ${timestamp(matured)}
    GROUP BY f.person
)`,
	];
	const inverse = "CASE WHEN propensity > 0 THEN 1.0 / propensity END";
	const select = `SELECT allocation, context, variant, fold,
    sum(w) AS n, sum(w * y) AS y,
    coalesce(sum(w * ${inverse}), 0) AS sw, coalesce(sum(w * y * ${inverse}), 0) AS swy,
    coalesce(sum(w * ${inverse} * ${inverse}), 0) AS sww, coalesce(sum(w * y * ${inverse} * ${inverse}), 0) AS swwy
FROM cc
GROUP BY allocation, context, variant, fold
ORDER BY n DESC, allocation, context, variant, fold
LIMIT ${Math.max(1, Math.floor(query.most))}`;
	const scans: Scan[] = [
		...exposures.scans(exposureWindow, ["$feature_flag_called"], [query.tests]),
		...goals.scans(goalWindow, query.goal.event === null ? null : [query.goal.event], [
			query.goal.filters,
		]),
	];
	const eventScans = scans.filter((scan) => scan.table === "events");
	const overrides = overridesCte(b, overridesSince(eventScans));
	return {
		sql: `WITH ${[overrides, ...ctes].join(",\n")}\n${select}`,
		reads: unique(eventScans.flatMap((scan) => scan.columns)),
		tables: unique(scans.map((scan) => scan.table)),
		source: "raw",
		scans,
	};
}

/** An answer's rows read as numbers: each cell, its sums. */
export function readContextualCells(
	rows: ReadonlyArray<Record<string, unknown>>,
): ContextualCellRow[] {
	const number = (value: unknown) => {
		const n = typeof value === "number" ? value : Number(value);
		return Number.isFinite(n) ? n : 0;
	};
	return rows.map((row) => ({
		allocation: String(row.allocation ?? ""),
		context: String(row.context ?? ""),
		variant: String(row.variant ?? ""),
		fold: number(row.fold) === 1 ? 1 : 0,
		n: number(row.n),
		y: number(row.y),
		sw: number(row.sw),
		swy: number(row.swy),
		sww: number(row.sww),
		swwy: number(row.swwy),
	}));
}
