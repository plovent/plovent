/**
 * Surveys over a weighted project and its people copied (`weights.fixture.ts`):
 * each kind of event counted, its people, the responses, each question's
 * answers and how many were sent, the same of both. A submission is one
 * person's, so a copy's is its own, as its events' ids are.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { DuckDbEngine } from "./duckdb.ts";
import { comparable, hasDuckDb } from "./engines.fixture.ts";
import {
	type Fixture,
	FIXTURE_FROM,
	FIXTURE_TO,
	type FixtureEvent,
	makeFixture,
	writeFixture,
} from "./questions.fixture.ts";
import {
	perQuestionQuery,
	responsesCountQuery,
	type SurveyQuestionRef,
	surveySentQuery,
	surveyStatsQuery,
} from "./surveys.ts";
import type { QueryPlan } from "./types.ts";
import { cloned, weighted } from "./weights.fixture.ts";

const SURVEY = "0190e0ad-0000-7000-8000-000000000001";
const OTHER = "0190e0ad-0000-7000-8000-000000000002";
const QUESTIONS: SurveyQuestionRef[] = [
	{ id: "q1", index: 0, type: "rating" },
	{ id: "q2", index: 1, type: "open" },
];
const MINUTE = 60_000;

/**
 * The fixture with a survey asked of people at every seventh event: shown,
 * then dismissed, answered in one submission of two events, or answered
 * whole and then closed partly answered; the other survey now and then.
 */
function surveyed(fixture: Fixture): Fixture {
	const asked: FixtureEvent[] = [];
	fixture.events.forEach((anchor, i) => {
		if (i % 7 !== 0) return;
		const survey = i % 5 === 0 ? OTHER : SURVEY;
		const said = (
			event: string,
			after: number,
			properties: Record<string, unknown>,
		): FixtureEvent => ({
			...anchor,
			event_id: `survey-${i}-${after}`,
			event,
			timestamp: anchor.timestamp + after * MINUTE,
			properties: { $survey_id: survey, ...properties },
		});
		asked.push(said("survey shown", 1, {}));
		const rating = String(1 + (i % 4));
		if (i % 3 === 0) asked.push(said("survey dismissed", 2, {}));
		else if (i % 3 === 1) {
			asked.push(
				said("survey sent", 2, { $survey_submission_id: `sub-${i}`, $survey_response_q1: rating }),
				said("survey sent", 3, {
					$survey_submission_id: `sub-${i}`,
					$survey_response_q2: i % 2 ? "great" : "ok",
				}),
			);
		} else {
			asked.push(
				said("survey sent", 2, { $survey_response_q1: rating, $survey_response_q2: "fine" }),
				said("survey dismissed", 4, {
					$survey_submission_id: `part-${i}`,
					$survey_partially_completed: true,
					$survey_response_q1: rating,
				}),
			);
		}
	});
	return { ...fixture, events: [...fixture.events, ...asked] };
}

/** The two engines, a copy's submission ids its own: `<id>~<copy>`, as its keys are. */
function engines(fixture: Fixture): { weighted: DuckDbEngine; cloned: DuckDbEngine } {
	const copies = cloned(fixture);
	const own = {
		...copies,
		events: copies.events.map((event) => {
			const copy = /~(\d+)$/.exec(event.person_key)?.[1];
			const id = event.properties.$survey_submission_id;
			return copy && typeof id === "string"
				? { ...event, properties: { ...event.properties, $survey_submission_id: `${id}~${copy}` } }
				: event;
		}),
	};
	const dir = (name: string) => mkdtempSync(join(tmpdir(), `weights-surveys-${name}-`));
	return {
		weighted: new DuckDbEngine({ tables: writeFixture(weighted(fixture), dir("w")) }),
		cloned: new DuckDbEngine({ tables: writeFixture(own, dir("c")) }),
	};
}

const GIVEN = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;
const NOW = new Date(FIXTURE_TO);
const WINDOW = { from: new Date(FIXTURE_FROM - 5 * 86_400_000), to: null };

const PLANS: Array<[string, QueryPlan]> = [
	["stats", surveyStatsQuery({ surveys: [SURVEY], window: WINDOW, excluded: [], now: NOW }, GIVEN)],
	[
		"stats of both surveys, in a closed window",
		surveyStatsQuery(
			{
				surveys: [SURVEY, OTHER],
				window: { from: new Date(FIXTURE_FROM), to: new Date(FIXTURE_FROM + 7 * 86_400_000) },
				excluded: [],
				now: NOW,
			},
			GIVEN,
		),
	],
	[
		"responses count",
		responsesCountQuery({ since: WINDOW.from, surveys: null, excluded: [], now: NOW }, GIVEN),
	],
	[
		"each question's answers",
		perQuestionQuery({ survey: SURVEY, questions: QUESTIONS, window: WINDOW, now: NOW }, GIVEN),
	],
	[
		"submissions sent",
		surveySentQuery(
			{ surveys: [SURVEY, OTHER], since: WINDOW.from, submissions: true, now: NOW },
			GIVEN,
		),
	],
	[
		"events sent",
		surveySentQuery({ surveys: [SURVEY], since: WINDOW.from, submissions: false, now: NOW }, GIVEN),
	],
];

describe.skipIf(!hasDuckDb())("surveys over a weighted project and its people copied", () => {
	const fixture = surveyed(makeFixture());
	const { weighted: w, cloned: c } = engines(fixture);

	for (const [name, plan] of PLANS) {
		it(name, async () => {
			const copies = comparable((await c.run(plan)).rows);
			const weights = comparable((await w.run(plan)).rows);
			expect(weights.length, "rows").toBeGreaterThan(0);
			expect(weights).toEqual(copies);
		});
	}

	it("counts more than the rows it keeps", async () => {
		const [, plan] = PLANS[0] as [string, QueryPlan];
		const shown = (rows: Array<Record<string, unknown>>) =>
			Number(rows.find((row) => row.event_name === "survey shown")?.total_count);
		const kept = fixture.events.filter(
			(e) => e.event === "survey shown" && e.properties.$survey_id === SURVEY,
		).length;
		expect(shown((await w.run(plan)).rows)).toBeGreaterThan(kept);
	});
});
