/**
 * Error tracking over a weighted project and its people copied
 * (`weights.fixture.ts`): each issue's occurrences, sessions and users, its
 * volume, breakdowns and releases, and its sessions against events, the
 * same of both. Issues are what copies share, so each is one issue still.
 */

import { describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { comparable, hasDuckDb } from "./engines.fixture.ts";
import {
	type ErrorIssuesScope,
	errorIssueBreakdownsQuery,
	errorIssueCorrelationQuery,
	errorIssueReleasesQuery,
	errorIssuesQuery,
	errorIssueVolumeQuery,
} from "./issues.ts";
import {
	type Fixture,
	FIXTURE_FROM,
	FIXTURE_TO,
	type FixtureEvent,
	makeFixture,
} from "./questions.fixture.ts";
import type { QueryPlan } from "./types.ts";
import { weightedAndCloned } from "./weights.fixture.ts";

const ISSUES = ["issue-one", "issue-two", "issue-three"];

/**
 * The fixture with an exception at every fifth event, in its session and of
 * one of three issues, of releases and libraries of their own; and one in
 * eleven of them stored twice, as a retried batch stores one.
 */
function raised(fixture: Fixture): Fixture {
	const exceptions: FixtureEvent[] = [];
	fixture.events.forEach((anchor, i) => {
		if (i % 5 !== 0) return;
		const issue = ISSUES[i % 3] as string;
		const exception: FixtureEvent = {
			...anchor,
			event_id: `exception-${i}`,
			event: "$exception",
			timestamp: anchor.timestamp + 1000,
			properties: {
				$exception_issue_id: issue,
				$exception_fingerprint: `fp-${issue}`,
				$exception_types: ["TypeError"],
				$exception_functions: ["handle", i % 2 ? "onClick" : "onLoad"],
				$exception_sources: ["src/app.js"],
				$lib: i % 4 ? "web" : "posthog-node",
				$app_namespace: "com.example",
				$app_version: `2.${i % 3}.0`,
				$browser: anchor.browser,
			},
		};
		exceptions.push(exception);
		if (i % 11 === 0) exceptions.push({ ...exception });
	});
	return { ...fixture, events: [...fixture.events, ...exceptions] };
}

const GIVEN = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;
const SCOPE: ErrorIssuesScope = {
	window: { from: new Date(FIXTURE_FROM - 5 * 86_400_000), to: new Date(FIXTURE_TO) },
	moved: [],
};

const PLANS: Array<[string, QueryPlan]> = [
	["each issue", errorIssuesQuery(SCOPE, GIVEN)],
	[
		"a fingerprint moved into another issue, its first and last events",
		errorIssuesQuery(
			{
				...SCOPE,
				moved: [{ fingerprint: "fp-issue-three", issue_id: "issue-one" }],
				firstEvent: true,
				lastEvent: true,
			},
			GIVEN,
		),
	],
	["volume in seven bins", errorIssueVolumeQuery(SCOPE, 7, GIVEN)],
	[
		"one issue's breakdowns",
		errorIssueBreakdownsQuery(
			{ ...SCOPE, issue: "issue-two" },
			["$lib", "$browser", "$app_version"],
			3,
			GIVEN,
		),
	],
	[
		"one issue's releases by day",
		errorIssueReleasesQuery({ ...SCOPE, issue: "issue-one" }, { seconds: 86_400 }, GIVEN),
	],
	[
		"issues against sessions doing an event, or not",
		errorIssueCorrelationQuery(SCOPE, ["$pageview", "purchase"], GIVEN),
	],
];

/**
 * A row as each side tells it: the last event's id and distinct id are a
 * copy's own where its person was copied, as the latest of identical
 * events is the last copy; the rest is the same.
 */
const told = (rows: Array<Record<string, unknown>>) =>
	comparable(rows.map(({ last_uuid: _uuid, last_distinct_id: _id, ...rest }) => rest));

describe.skipIf(!hasDuckDb())(
	"error tracking over a weighted project and its people copied",
	() => {
		const { weighted: w, cloned: c } = weightedAndCloned(raised(makeFixture()));

		for (const [name, plan] of PLANS) {
			it(name, async () => {
				const copies = told((await c.run(plan)).rows);
				const weights = told((await w.run(plan)).rows);
				expect(weights.length, "rows").toBeGreaterThan(0);
				expect(weights).toEqual(copies);
			});
		}
	},
);
