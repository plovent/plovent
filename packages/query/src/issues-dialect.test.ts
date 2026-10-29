/**
 * The issue list's SQL as Basin SQL takes it, and run in DataFusion, its
 * engine, over the rows DuckDB answers from, with the same answers. PostHog's
 * own cases are the API's (`errorissues.node.test.ts`).
 */

import { afterAll, describe, expect, it } from "vitest";
import { inflated } from "./big.fixture.ts";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { comparable, datafusionWith, hasDuckDb, hasUv } from "./engines.fixture.ts";
import {
	errorIssueBreakdownsQuery,
	errorIssueCorrelationQuery,
	errorIssueReleasesQuery,
	type ErrorIssuesScope,
	errorIssuesQuery,
	errorIssueVolumeQuery,
	type OneIssueScope,
} from "./issues.ts";
import { type Made, madeEngine, madeFusionTables } from "./made.fixture.ts";
import type { BuildOptions, QueryPlan } from "./types.ts";
import { unkept } from "./project.fixture.ts";

const ONE = "01936e7f-d7ff-7314-b2d4-7627981e34f0";
const TWO = "01936e80-5e69-7e70-b837-871f5cdad28b";
const THREE = "01936e80-aa51-746f-aec4-cdf16a5c5332";

const raised = (
	person: string,
	at: string,
	issue: string,
	fingerprint: string,
	properties: Record<string, unknown> = {},
	session: string | null = null,
): Made => ({
	person,
	event: "$exception",
	at,
	session,
	properties: {
		$exception_issue_id: issue,
		$exception_fingerprint: fingerprint,
		$exception_types: ["TypeError"],
		$exception_values: ["Cannot read property 'foo' of undefined"],
		$exception_functions: ["handle", "onClick"],
		$exception_sources: ["src/app.js"],
		$lib: "web",
		...properties,
	},
	person_properties: person === "u2" ? { email: "email@posthog.com" } : {},
});

const EVENTS: Made[] = [
	raised("u1", "2020-01-10 09:11:00", ONE, "fp-one", {}, "s1"),
	raised("u2", "2020-01-10 09:11:00", ONE, "fp-one", {}, ""),
	raised(
		"u1",
		"2020-01-10 10:11:00",
		TWO,
		"fp-two",
		{ $exception_types: ["DatabaseNotFoundX"] },
		"s2",
	),
	raised("u2", "2020-01-10 11:11:00", THREE, "fp-three", { $lib: "posthog-node" }, "s3"),
	raised("u2", "2020-01-10 11:40:00", THREE, "fp-three", { $exception_functions: [] }, "s3"),
	raised("u1", "2020-01-10 12:05:00", THREE, "fp-three", {
		$app_namespace: "com.example.ios",
		$app_version: "2.9.0",
		$app_build: 1502,
		$browser: "",
	}),
	raised("u1", "2020-01-10 13:30:00", THREE, "fp-three", {
		$app_namespace: "com.example.ios",
		$app_version: "2.9.0",
		$app_build: "1502",
		$browser: null,
	}),
	// Stored twice, as a retried batch stores an event: counted once everywhere.
	...[1, 2].map((): Made => ({
		...raised("u2", "2020-01-10 13:31:00", THREE, "fp-three", {
			$app_namespace: "com.example.android",
			$app_version: "2.9.0",
			$browser: "Chrome",
		}),
		id: "e-twice",
	})),
	{
		person: "u1",
		event: "$pageview",
		at: "2020-01-10 11:00:00",
		properties: { $exception_issue_id: ONE },
	},
	{ person: "u2", event: "$pageview", at: "2020-01-10 11:20:00", session: "s3" },
	{ person: "u1", event: "purchase", at: "2020-01-10 09:00:00", session: "s1" },
	{ person: "u3", event: "$pageview", at: "2020-01-10 09:30:00", session: "s4" },
];

const WINDOW = { from: new Date("2020-01-10T00:00:00Z"), to: new Date("2020-01-11T00:00:00Z") };

function plans(given: BuildOptions): Array<[string, QueryPlan]> {
	const scope: ErrorIssuesScope = { window: WINDOW, moved: [] };
	return [
		["each issue", errorIssuesQuery(scope, given)],
		[
			"a fingerprint merged into another issue",
			errorIssuesQuery({ ...scope, moved: [{ fingerprint: "fp-three", issue_id: ONE }] }, given),
		],
		[
			"a search, and an issue's id",
			errorIssuesQuery({ ...scope, search: { tokens: ["databasenot"], issue: THREE } }, given),
		],
		[
			"a person's email",
			errorIssuesQuery({ ...scope, search: { tokens: ["EMAIL@posthog"] } }, given),
		],
		[
			"first and last events, one issue",
			errorIssuesQuery({ ...scope, issue: THREE, firstEvent: true, lastEvent: true }, given),
		],
		["volume in three bins", errorIssueVolumeQuery(scope, 3, given)],
		[
			"one issue's breakdowns, two values a property",
			errorIssueBreakdownsQuery(
				{ ...scope, issue: THREE },
				["$lib", "$browser", "$exception_handled", "$current_url"],
				2,
				given,
			),
		],
		[
			"issues against sessions doing an event, or not",
			errorIssueCorrelationQuery(scope, ["$pageview", "purchase"], given),
		],
		[
			"one issue's releases in hours",
			errorIssueReleasesQuery({ ...scope, issue: THREE }, { seconds: 3600 }, given),
		],
		[
			"a merged issue's releases in days",
			errorIssueReleasesQuery(
				{ ...scope, issue: ONE, moved: [{ fingerprint: "fp-three", issue_id: ONE }] },
				{ seconds: 86_400, releases: 2 },
				given,
			),
		],
	];
}

describe("the issue list's SQL, as Basin SQL takes it", () => {
	for (const [name, plan] of plans({ project: "test", dialect: "r2sql" })) {
		it(name, () => {
			expect(checkDialect(plan.sql)).toEqual([]);
			// And keeps every read to its project, as the tables hold every project's.
			expect(unkept(plan)).toEqual([]);
		});
	}
});

/** Each plan in both engines over `events`, with the same answers. */
function inBothEngines(events: Made[]): void {
	const { engine, done } = madeEngine(events);
	afterAll(done);
	const local = { project: "test", catalog: LOCAL_CATALOG } as const;
	const duckPlans = plans({ ...local, dialect: "duckdb" });
	const fusionPlans = plans({ ...local, dialect: "r2sql" });
	const tables = madeFusionTables(events);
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
}

describe.skipIf(!hasDuckDb())("an event stored twice", () => {
	const { engine, done } = madeEngine(EVENTS);
	afterAll(done);
	const given = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;
	const scope: OneIssueScope = { window: WINDOW, moved: [], issue: THREE };
	const total = (rows: Array<Record<string, unknown>>, column: string) =>
		rows.reduce((sum, row) => sum + Number(row[column]), 0);

	it("counts once in the list, each property's values and each release", async () => {
		const listed = (await engine.run(errorIssuesQuery(scope, given))).rows;
		expect(listed.map((row) => Number(row.occurrences))).toEqual([5]);
		const broken = (await engine.run(errorIssueBreakdownsQuery(scope, ["$browser"], 10, given)))
			.rows;
		expect(total(broken, "occurrences")).toBe(5);
		expect(broken.find((row) => row.value === "Chrome")?.occurrences).toBe(1);
		const released = (await engine.run(errorIssueReleasesQuery(scope, { seconds: 3600 }, given)))
			.rows;
		expect(total(released, "occurrences")).toBe(5);
	});
});

describe.skipIf(!hasDuckDb() || !hasUv())("the issue list's SQL, in both engines", () => {
	inBothEngines(EVENTS);
});

// Every exception is over Basin SQL's cap on JSON (`json.ts`): the same
// questions, each event's properties past it, both as ingest stored them
// before it put nested members last and as it stores them now.
for (const order of ["nested first", "stored"] as const) {
	describe.skipIf(!hasDuckDb() || !hasUv())(
		`the issue list's SQL, in both engines, every event past the cap, ${order}`,
		() => {
			inBothEngines(inflated(EVENTS, order));
		},
	);
}
