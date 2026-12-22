/**
 * Each kind of answer as a table to take away (`lib/table.ts`): a trend's
 * periods by its lines, a funnel's steps, retention's cohorts, paths' moves
 * and SQL's rows.
 */

import type { AnswerTo, Question, SqlAnswered } from "../../lib/api.ts";
import type { Cell, Table } from "../../lib/table.ts";
import { type FunnelLine, funnelLines, type StepAnswer } from "../funnels/steps.ts";
import { itemLabel } from "./paths.ts";
import { fromFirst, type RetentionQuestion } from "./retention.ts";
import { breakdownLabel, linesOf, type TrendQuestion } from "./trend.ts";

type Trend = AnswerTo<TrendQuestion>["results"];
type Retention = AnswerTo<RetentionQuestion>["results"];
type Paths = AnswerTo<Question<"paths">>["results"];

const NO_NAMES: readonly string[] = [];

/** A period a row, a line a column, the period before's beside it; without periods, a line a row. */
export function trendTable(results: Trend | undefined, names = NO_NAMES): Table | null {
	if (!results) return null;
	const lines = linesOf(results, names);
	const compared = lines.some((line) => line.previousTotal !== undefined);
	if (results.periods.length === 0) {
		return {
			columns: ["Series", "Total", ...(compared ? ["Before"] : [])],
			rows: lines.map((line) => [
				line.label,
				line.total,
				...(compared ? [line.previousTotal ?? null] : []),
			]),
		};
	}
	return {
		columns: [
			"Period",
			...lines.flatMap((line) => [
				line.label,
				...(line.previous ? [`${line.label} (before)`] : []),
			]),
		],
		rows: results.periods.map((period, i) => [
			period,
			...lines.flatMap((line) => [
				line.values[i] ?? null,
				...(line.previous ? [line.previous[i] ?? null] : []),
			]),
		]),
	};
}

/** A percent to two places, as a number. */
const percent = (n: number) => Math.round(n * 100) / 100;

/** A step a row, each breakdown value's in turn. */
export function funnelTable(steps: readonly StepAnswer[]): Table {
	const lines = funnelLines(steps);
	const broken = lines.some((line) => line.label !== null);
	return {
		columns: [
			...(broken ? ["Breakdown"] : []),
			"Step",
			"Event",
			"People",
			"% of the first",
			"% of the step before",
			"Dropped",
			"Median seconds",
		],
		rows: lines.flatMap((line: FunnelLine) =>
			line.figures.map((step): Cell[] => [
				...(broken ? [line.label] : []),
				step.step,
				step.label,
				step.persons,
				percent(step.ofFirst),
				percent(step.ofPrevious),
				step.dropped,
				step.medianSeconds,
			]),
		),
	};
}

/** A cohort a row, and how many of it were back in each period after: none for one not yet come. */
export function retentionTable(results: Retention | undefined): Table | null {
	if (!results) return null;
	const cohorts = fromFirst(results.cohorts);
	const broken = cohorts.some((cohort) => breakdownLabel(cohort) !== null);
	const longest = Math.max(0, ...cohorts.map((cohort) => cohort.retained.length));
	const periods = Array.from({ length: longest }, (_, k) => k);
	return {
		columns: [
			"Cohort",
			...(broken ? ["Breakdown"] : []),
			"People",
			...periods.map((k) => `Period ${k}`),
		],
		rows: cohorts.map((cohort) => [
			cohort.period,
			...(broken ? [breakdownLabel(cohort)] : []),
			cohort.persons,
			...periods.map((k) => cohort.retained[k] ?? null),
		]),
	};
}

/** A move a row: from which step, what was left for what, and by how many. */
export const pathsTable = (results: Paths | undefined): Table | null =>
	results
		? {
				columns: ["Step", "From", "To", "People"],
				rows: results.edges.map((edge) => [
					edge.step,
					itemLabel(edge.source),
					itemLabel(edge.target),
					edge.count,
				]),
			}
		: null;

/** The rows as answered: a list or an object as its JSON. */
export const sqlTable = (results: SqlAnswered["results"] | undefined): Table | null =>
	results
		? {
				columns: results.columns,
				rows: results.rows.map((row) =>
					row.map((value): Cell =>
						value !== null && typeof value === "object" ? JSON.stringify(value) : (value as Cell),
					),
				),
			}
		: null;

/** A saved insight's answer as a table, where its kind is one of these. */
export function tableOf(answer: { kind?: string }): Table | null {
	switch (answer.kind) {
		case "trend":
			return trendTable((answer as AnswerTo<TrendQuestion>).results);
		case "funnel": {
			const { results } = answer as AnswerTo<Question<"funnel">>;
			return results && "steps" in results ? funnelTable(results.steps) : null;
		}
		case "retention":
			return retentionTable((answer as AnswerTo<RetentionQuestion>).results);
		case "paths":
			return pathsTable((answer as AnswerTo<Question<"paths">>).results);
		case "sql":
			return sqlTable((answer as SqlAnswered).results);
		default:
			return null;
	}
}
