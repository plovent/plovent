/**
 * Surveys' SQL as Basin SQL takes it, and run in DataFusion, its engine,
 * over the rows DuckDB answers from, with the same answers: stats, response
 * counts, the responses list and each question's answers. PostHog's own
 * cases are the API's (`surveys.node.test.ts`).
 */

import { afterAll, describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { comparable, datafusionWith, hasDuckDb, hasUv } from "./engines.fixture.ts";
import { type Made, madeEngine, madeFusionTables } from "./made.fixture.ts";
import {
	perQuestionQuery,
	responsesCountQuery,
	type SurveyQuestionRef,
	surveyResponsesQuery,
	surveySentQuery,
	surveyStatsQuery,
} from "./surveys.ts";
import type { BuildOptions, QueryPlan } from "./types.ts";
import { unkept } from "./project.fixture.ts";

const SURVEY = "0190e0ad-0000-7000-8000-000000000001";
const OTHER = "0190e0ad-0000-7000-8000-000000000002";
const said = (
	person: string,
	event: string,
	at: string,
	properties: Record<string, unknown>,
	id?: string,
): Made => ({
	person,
	event,
	at,
	properties: { $survey_id: SURVEY, ...properties },
	...(id ? { id } : {}),
	session: `s-${person}`,
});

/** Submissions whole and in parts, partial closings, ties, booleans, numbers and lists. */
const EVENTS: Made[] = [
	said("u1", "survey shown", "2024-06-10 09:00:00", {}),
	said("u2", "survey shown", "2024-06-10 09:01:00", {}),
	said("u3", "survey shown", "2024-06-10 09:01:00", {}),
	said("u3", "survey dismissed", "2024-06-10 09:02:00", {}),
	said("u1", "survey sent", "2024-06-10 09:05:00", {
		$survey_response_q1: 9,
		$survey_response_q2: "ok",
	}),
	said("u1", "survey sent", "2024-06-10 09:10:00", {
		$survey_submission_id: "s1",
		$survey_response_q1: "3",
	}),
	said("u1", "survey sent", "2024-06-10 09:11:00", {
		$survey_submission_id: "s1",
		$survey_response_q2: "great",
	}),
	said("u2", "survey dismissed", "2024-06-10 09:15:00", {
		$survey_submission_id: "s2",
		$survey_partially_completed: true,
		$survey_response_q3: ["A", "B"],
	}),
	said("u4", "survey abandoned", "2024-06-10 09:16:00", { $survey_partially_completed: false }),
	said(
		"u4",
		"survey sent",
		"2024-06-10 09:20:00",
		{ $survey_response: "legacy", $survey_response_q2: "" },
		"a-archived",
	),
	said("u5", "survey sent", "2024-06-10 09:20:00", {
		$survey_response_q1: "10",
		$geoip_country_code: "US",
		$device_type: "Mobile",
	}),
	{ ...said("u6", "survey sent", "2024-06-10 09:30:00", {}), properties: { $survey_id: OTHER } },
];

const QUESTIONS: SurveyQuestionRef[] = [
	{ id: "q1", index: 0, type: "rating" },
	{ id: "q2", index: 1, type: "open" },
	{ id: "q3", index: 2, type: "multiple_choice" },
];

const NOW = new Date("2024-06-11T00:00:00Z");
const WINDOW = { from: new Date("2024-06-10T00:00:00Z"), to: null };

function plans(given: BuildOptions): Array<[string, QueryPlan]> {
	return [
		[
			"stats",
			surveyStatsQuery({ surveys: [SURVEY], window: WINDOW, excluded: [], now: NOW }, given),
		],
		[
			"stats, an archived response left out",
			surveyStatsQuery(
				{ surveys: [SURVEY, OTHER], window: WINDOW, excluded: ["a-archived"], now: NOW },
				given,
			),
		],
		[
			"responses count",
			responsesCountQuery({ since: WINDOW.from, surveys: null, excluded: [], now: NOW }, given),
		],
		[
			"responses count, some surveys",
			responsesCountQuery(
				{ since: WINDOW.from, surveys: [OTHER], excluded: ["a-archived"], now: NOW },
				given,
			),
		],
		[
			"responses, a page",
			surveyResponsesQuery(
				{
					survey: SURVEY,
					questions: QUESTIONS,
					window: { from: WINDOW.from, to: NOW },
					excluded: [],
					limit: 3,
					offset: 1,
					now: NOW,
				},
				given,
			),
		],
		[
			"responses, scored",
			surveyResponsesQuery(
				{
					survey: SURVEY,
					questions: QUESTIONS,
					window: { from: WINDOW.from, to: NOW },
					question: QUESTIONS[0] as SurveyQuestionRef,
					scoreLte: 9,
					excluded: ["a-archived"],
					limit: 10,
					offset: 0,
					now: NOW,
				},
				given,
			),
		],
		[
			"each question",
			perQuestionQuery({ survey: SURVEY, questions: QUESTIONS, window: WINDOW, now: NOW }, given),
		],
		[
			"submissions sent",
			surveySentQuery(
				{ surveys: [SURVEY, OTHER], since: WINDOW.from, submissions: true, now: NOW },
				given,
			),
		],
		[
			"events sent",
			surveySentQuery(
				{ surveys: [SURVEY], since: WINDOW.from, submissions: false, now: NOW },
				given,
			),
		],
	];
}

describe("surveys' SQL, as Basin SQL takes it", () => {
	for (const [name, plan] of plans({ project: "test", dialect: "r2sql" })) {
		it(name, () => {
			expect(checkDialect(plan.sql)).toEqual([]);
			// And keeps every read to its project, as the tables hold every project's.
			expect(unkept(plan)).toEqual([]);
		});
	}
});

describe.skipIf(!hasDuckDb() || !hasUv())("surveys' SQL, in both engines", () => {
	const { engine, done } = madeEngine(EVENTS);
	afterAll(done);
	const local = { project: "test", catalog: LOCAL_CATALOG } as const;
	const duckPlans = plans({ ...local, dialect: "duckdb" });
	const fusionPlans = plans({ ...local, dialect: "r2sql" });
	const tables = madeFusionTables(EVENTS);
	for (const [i, [name, plan]] of duckPlans.entries()) {
		it(name, async () => {
			const duck = comparable((await engine.run(plan)).rows);
			const fusion = comparable(
				datafusionWith((fusionPlans[i] as [string, QueryPlan])[1].sql, tables),
			);
			expect(duck.length, "rows").toBeGreaterThan(0);
			expect(fusion).toEqual(duck);
		});
	}
});
