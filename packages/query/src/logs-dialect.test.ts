/**
 * The logs SQL as Basin SQL takes it, and run in DataFusion, its engine,
 * over PostHog's fixture, with the answers DuckDB gives. PostHog's own cases
 * are the API's (`logs.node.test.ts`).
 */

import { afterAll, describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { comparable, datafusionWith, hasDuckDb, hasUv } from "./engines.fixture.ts";
import type { PropertyFilter } from "./filters.ts";
import {
	hasLogsQuery,
	logAttributeKeysQuery,
	logAttributeValueMatchesQuery,
	logAttributeValuesQuery,
	logsCountQuery,
	logsCountRangesQuery,
	logsInterval,
	logsQuery,
	type LogsScope,
	logsSparklineQuery,
	readMicros,
	type SuggestionScope,
} from "./logs.ts";
import { logsEngine, logsFusionTables, micros, postHogLogs } from "./logs.fixture.ts";
import type { BuildOptions, QueryPlan } from "./types.ts";
import { unkept } from "./project.fixture.ts";

const DAY: LogsScope["window"] = {
	from: micros("2025-12-16 00:00:00"),
	to: micros("2025-12-17 00:00:00"),
};
const WEEK: LogsScope["window"] = {
	from: micros("2025-12-14 00:00:00"),
	to: micros("2025-12-19 00:00:00"),
};

const resource = (key: string, operator: PropertyFilter["operator"], value: string[]) =>
	({ type: "log_resource_attribute", key, operator, value }) as PropertyFilter;

function plans(given: BuildOptions): Array<[string, QueryPlan]> {
	const filtered: LogsScope = {
		window: DAY,
		filters: {
			all: [
				resource("k8s.pod.name", "icontains", ["efs-csi-node"]),
				{ type: "log_attribute", key: "logtag", operator: "exact", value: ["F"] },
				{ type: "log", key: "severity_text", operator: "exact", value: ["info"] },
			],
		},
	};
	const suggestions: SuggestionScope = {
		window: WEEK,
		services: ["argo-rollouts", "contour", "aws-efs-csi-driver"],
		resource: {
			positive: [resource("k8s.namespace.name", "exact", ["argocd", "kube-system"])],
			negative: [resource("k8s.container.name", "exact", ["envoy"])],
		},
	};
	return [
		["a page, filtered, newest first", logsQuery(filtered, { order: "latest", limit: 5 }, given)],
		[
			"the next page, oldest first, without the maps",
			logsQuery(
				{ window: WEEK, services: ["boundary-test-svc"] },
				{
					order: "earliest",
					limit: 3,
					after: { timestamp: micros("2025-12-16 00:00:00"), uuid: "0" },
					excludeAttributes: true,
				},
				given,
			),
		],
		[
			"a count, searched and by service",
			logsCountQuery(
				{ window: WEEK, search: "Connection", services: ["contour", "argo-rollouts"] },
				given,
			),
		],
		[
			"a numeric attribute, and a negative resource filter",
			logsCountQuery(
				{
					window: WEEK,
					filters: {
						all: [
							{
								type: "log_resource_attribute",
								key: "k8s.container.restart_count",
								operator: "gt",
								value: 0,
							},
							resource("k8s.namespace.name", "is_not", ["kube-system"]),
							{
								type: "log_attribute",
								key: "log.file.record_number",
								operator: "exact",
								value: ["1"],
								numeric: true,
							},
						],
					},
				},
				given,
			),
		],
		[
			"a sparkline by severity",
			logsSparklineQuery(
				{
					window: { from: micros("2025-12-16 09:00:00"), to: micros("2025-12-16 10:31:35.692143") },
				},
				{ interval: 120, breakdown: "severity", rankBy: "count" },
				given,
			),
		],
		[
			"a sparkline by service, ranked by bytes",
			logsSparklineQuery(
				{ window: WEEK },
				{ interval: logsInterval(WEEK, 50), breakdown: "service", rankBy: "bytes" },
				given,
			),
		],
		["count ranges", logsCountRangesQuery({ window: WEEK }, logsInterval(WEEK, 10), given)],
		["has logs", hasLogsQuery(given)],
		[
			"attribute keys, searched, a resource scoped",
			logAttributeKeysQuery(suggestions, { type: "log", search: "log" }, given),
		],
		[
			"resource keys, a few by name",
			logAttributeKeysQuery(
				{ window: WEEK },
				{ type: "resource", keys: ["k8s.pod.name", "service.name"] },
				given,
			),
		],
		[
			"keys by their values",
			logAttributeValueMatchesQuery({ window: WEEK }, { type: "resource", search: "argo" }, given),
		],
		[
			"a key's values, a severity filtered",
			logAttributeValuesQuery(
				{
					window: WEEK,
					columns: { type: "log", key: "severity_text", operator: "exact", value: ["info"] },
				},
				{ type: "log", key: "level", search: "o" },
				given,
			),
		],
	];
}

/** Times as microseconds: the engines write their fractions apart, DuckDB without trailing zeros. */
function timesRead(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
	return rows.map((row) =>
		Object.fromEntries(
			Object.entries(row).map(([key, value]) => [
				key,
				typeof value === "string" && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}/.test(value)
					? readMicros(value)
					: value,
			]),
		),
	);
}

describe("the logs SQL, as Basin SQL takes it", () => {
	for (const [name, plan] of plans({ project: "test", dialect: "r2sql" })) {
		it(name, () => {
			expect(checkDialect(plan.sql)).toEqual([]);
			// And keeps every read to its project, as the tables hold every project's.
			expect(unkept(plan)).toEqual([]);
		});
	}
});

describe.skipIf(!hasDuckDb() || !hasUv())("the logs SQL, in both engines", () => {
	const rows = postHogLogs();
	const { engine, done } = logsEngine(rows);
	afterAll(done);
	const local = { project: "test", catalog: LOCAL_CATALOG } as const;
	const duckPlans = plans({ ...local, dialect: "duckdb" });
	const fusionPlans = plans({ ...local, dialect: "r2sql" });
	const tables = logsFusionTables(rows);
	for (const [i, [name, plan]] of duckPlans.entries()) {
		it(name, async () => {
			const duck = comparable(timesRead((await engine.run(plan)).rows));
			const fusion = comparable(
				timesRead(datafusionWith((fusionPlans[i] as [string, QueryPlan])[1].sql, tables)),
			);
			expect(duck.length, "rows").toBeGreaterThan(0);
			expect(fusion).toEqual(duck);
		});
	}
});
